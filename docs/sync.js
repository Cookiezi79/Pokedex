'use strict';
(() => {
  const metaKey = key+'.sync', defaults = window.POKEDEX_CONFIG || {};
  let user = null, state = {}, snapshot = null, running = false, applying = false;
  let timer, pending = false, conflicts = new Map(), choices = new Map();
  const validURL = v => /^https:\/\/[a-z0-9]{6,50}\.supabase\.co$/.test(v);
  const validKey = v => /^sb_publishable_[a-zA-Z0-9_-]{10,250}$/.test(v);
  const canonical = x => JSON.stringify(x, (_,v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
  const equal = (a,b) => canonical(a) === canonical(b);
  const clean = collection => readBackup(JSON.stringify({owned:{},meta:{},collection}));
  const time = value => new Date(value).toLocaleString('de-DE');
  function show(label, note, color='') {
    $('syncLink').textContent = $('syncLabel').textContent = label;
    $('syncLink').dataset.state = color;
    $('syncNote').textContent = note;
    $('lastSync').textContent = state.at ? 'Letzter erfolgreicher Abgleich am '+time(state.at) : '';
  }
  function guard() {
    if (blocked) throw Error('Gerätespeicher nicht verfügbar. Sichere ein Backup.');
    if (localStorage.getItem(metaKey)!==snapshot || (localStorage.getItem(key)||'{}')!==lastGood)
      throw Error('Ein anderer Tab hat den Stand geändert. Schließe ihn und lade diese Seite neu.');
  }
  function keep(next) {
    guard();
    const text=JSON.stringify(next);
    try { localStorage.setItem(metaKey,text); }
    catch { throw Error('Kein Platz für den Abgleich. Bitte ein Backup sichern und Speicher freigeben.'); }
    snapshot=text;
    state=JSON.parse(text);
  }
  function resetChoices() {
    choices.clear(); conflicts.clear();
    $('conflicts').hidden=true;
    $('conflicts').replaceChildren();
  }
  function local() {
    $('syncForm').hidden=false;
    $('connected').hidden=true;
    show(state.owner?'Abgemeldet':'Nur lokal',state.owner
      ? 'Melde dich zum Abgleich erneut an. Lokale Änderungen bleiben vorgemerkt.'
      : 'Sammle lokal oder verbinde dein iPhone und deinen Laptop über dein privates Konto.');
  }
  function fail(e) {
    show('Prüfen',e instanceof TypeError || e.name==='AbortError'
      ? 'Keine Verbindung. Prüfe Internet und Projekt-URL. Deine lokalen Daten bleiben erhalten.'
      : e.message,'bad');
  }
  async function request(cfg, path, method='GET', data, access) {
    const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),16000);
    try {
      const headers={apikey:cfg.publicKey};
      if(access) headers.Authorization='Bearer '+access;
      if(data) headers['Content-Type']='application/json';
      if(path.startsWith('/rest/') && data) headers.Prefer='return=representation';
      const res=await fetch(cfg.url+path,{method,signal:controller.signal,headers,cache:'no-store',
        redirect:'error', credentials:'omit',body:data?JSON.stringify(data):undefined});
      if(!res.ok){
        const err=Error(res.status===429?'Zu viele Anfragen. Bitte etwas warten.':
          path.startsWith('/auth/')?'Anmeldung fehlgeschlagen. Prüfe Projekt, E-Mail und Passwort.':
          'Datenbank nicht erreichbar (HTTP '+res.status+'). Prüfe die SQL-Einrichtung und Berechtigungen.');
        err.status=res.status;throw err;
      }
      return res.status===204?null:await res.json();
    } finally {clearTimeout(timeout)}
  }
  function session(cfg, data) {
    const id=data?.user?.id;
    if(!/^[a-f0-9-]{36}$/i.test(id)||!data.access_token||!data.refresh_token)throw Error('Ungültige Anmeldung.');
    return {...cfg,id,token:data.access_token,refresh:data.refresh_token,
      expires:Date.now()+1000*(Number(data.expires_in)||3600)};
  }
  function disconnect() {
    user=null; clearTimeout(timer); pending=false; resetChoices(); local();
  }
  function schedule(ms=850) {
    if(!user)return;
    clearTimeout(timer);
    timer=setTimeout(run,ms);
  }
  window.pokedexChanged=()=>{
    if(applying)return;
    resetChoices();
    if(user) {show('Ausstehend','Lokal gespeichert. Abgleich folgt …','wait');schedule()}
    else if(state.owner)show('Ausstehend','Zum Übertragen der Änderungen wieder anmelden.','wait');
  };
  function describe(row) {
    if(!row)return 'Kein Eintrag';
    const lines=row.cards.map(c=>c.qty+' × '+[c.name,c.set,c.no,c.lang,c.variant,c.rarity,c.id].filter(Boolean).join(' · '));
    if(!lines.length)lines.push('Keine Karten');
    if(row.fav)lines.push('★ Favorit');
    if(row.note)lines.push('Notiz – '+row.note);
    return lines.join('\n');
  }
  function ask() {
    const box=$('conflicts'), [id,pair]=conflicts.entries().next().value;
    box.replaceChildren();box.hidden=false;
    show('Konflikt','Für '+conflicts.size+' Pokémon gibt es verschiedene Änderungen. Wähle jeweils den vollständigen Eintrag, den du behalten möchtest.','wait');
    const title=document.createElement('h3');
    title.textContent=num(+id)+' · '+nameOf(+id);box.append(title);
    for(const side of ['here','there']){
      const button=document.createElement('button');
      button.textContent=(side==='here'?'Dieses Gerät':'Cloud')+'\n'+describe(pair[side]);
      button.onclick=()=>{
        choices.set(id,{...pair,side});
        conflicts.delete(id);
        if(conflicts.size) ask();
        else {box.hidden=true;show('Abgleich …','Auswahl wird geprüft.','wait');schedule(10)}
      };
      box.append(button);
    }
    for(const side of ['here','there']){
      const saveCopy=document.createElement('button');
      saveCopy.textContent=side==='here'?'Geräte-Backup laden':'Cloud-Backup laden';
      saveCopy.onclick=()=>side==='here'?backup():download(JSON.stringify({version:3,owned:{},meta:{},collection:pair.remote}),'application/json','Pokédex-Cloud.json');
      box.append(saveCopy);
    }
  }
  function combine(base, here, there) {
    const result={};
    conflicts.clear();
    for(const id of new Set([...Object.keys(base),...Object.keys(here),...Object.keys(there)])){
      const a=here[id], b=there[id], original=base[id];
      let row;
      if(equal(a,b)||equal(b,original))row=a;
      else if(equal(a,original))row=b;
      else {
        const choice=choices.get(id);
        if(choice && equal(choice.here,a) && equal(choice.there,b))row=choice.side==='here'?a:b;
        else {conflicts.set(id,{here:a,there:b,remote:there});continue}
      }
      if(row) result[id]=row;
    }
    return result;
  }
  async function run() {
    if(!user)return;
    if(running){pending=true;return}
    if($('dialog').open){show('Pausiert','Nach dem Schließen der Kartendetails geht es weiter.','wait');return}
    running=true;
    const current=user;
    $('pull').disabled=true;
    try {
      guard();
      if(navigator.onLine===false)throw new TypeError();
      if(current.expires<Date.now()+90000) {
        try {
          const data=await request(current,'/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:current.refresh});
          if(current!==user)return;
          if(data.user?.id!==current.id)throw Error('Konto geändert. Bitte neu anmelden.');
          Object.assign(current,session(current,data));
        }catch(e){if(current===user && [400,401,403].includes(e.status))disconnect();throw e}
      }
      const path='/rest/v1/pokedex_sync', filter='?owner=eq.'+current.id;
      const call=(query,method,data)=>request(current,path+query,method,data,current.token);
      for(let attempt=0;attempt<4;attempt++){
        let rows=await call(filter+'&select=rev');
        if(user!==current)return;
        if(rows.length && rows[0].rev===state.rev && state.base) rows[0].collection=state.base;
        else if(rows.length) rows=await call(filter+'&select=rev,collection');
        if(user!==current)return;
        guard();
        if($('dialog').open){show('Pausiert','Schließe die Kartendetails zum Abgleichen.','wait');return}
        if(!Array.isArray(rows)||rows.length>1)throw Error('Unerwartete Antwort der Datenbank.');
        const rev=rows.length?rows[0].rev:0;
        if(!Number.isSafeInteger(rev)||rev<(state.rev||0))throw Error('Die Cloud-Version ist älter oder fehlt. Abgleich zum Schutz deiner Sammlung angehalten.');
        let remote;
        try{remote=rows.length?clean(rows[0].collection):{}}
        catch{throw Error('Cloud-Daten nicht lesbar. Kein Stand wurde ersetzt.')}

        const version=lastGood, merged=combine(state.base||{},clean(db),remote);
        if(conflicts.size){ask();return}
        let nextRev=rev;
        if(!equal(merged,remote)){
          if(!rev&&!rows.length&&state.rev)throw Error('Cloud-Eintrag fehlt.');
          show('Abgleich …','Änderungen werden übertragen.','wait');
          nextRev++;
          let written;
          try {
            written=await call(rev?filter+'&rev=eq.'+rev+'&select=rev':'?select=rev',
              rev?'PATCH':'POST',{...(!rev?{owner:current.id}:{}),collection:merged,rev:nextRev});
          } catch(e) {if(user!==current)return;if(e.status===409&&!rev)continue;throw e}
          if(user!==current)return;
          if(!written?.length)continue;
          if(written[0].rev!==nextRev)throw Error('Speicherung nicht bestätigt. Bitte erneut abgleichen.');
          guard();
          if(lastGood!==version || $('dialog').open){
            show('Ausstehend','Während des Abgleichs wurde weitergearbeitet. Prüfe erneut …','wait');
            schedule();return;
          }
        }
        if(!equal(db,merged)){
          applying=true;
          try {db=merged;if(!save())throw Error('Lokales Speichern fehlgeschlagen. Bitte Backup sichern.')}
          finally {applying=false}
        }
        if(state.rev!==nextRev||!state.at)keep({...state,rev:nextRev,base:merged,at:Date.now()});
        else state.at=Date.now();
        resetChoices();
        show('Aktuell','Geräteabgleich aktiv. Deine bestätigte Sammlung stimmt mit der Cloud überein.','good');
        return;
      }
      throw Error('Gleichzeitige Änderungen. Bitte erneut abgleichen.');
    }catch(e){
      if(user===current||!user){
        if(e.status===401 || !user){disconnect();show('Anmelden','Sitzung abgelaufen. Bitte erneut anmelden.','wait')}
        else fail(e);
      }
    }finally{
      running=false;$('pull').disabled=false;
      if(pending){pending=false;schedule()}
    }
  }
  $('syncForm').onsubmit=async e=>{
    e.preventDefault();
    if(running||user||$('connect').disabled)return;
    const cfg={url:$('server').value.trim().replace(/\/$/,''),publicKey:$('publicKey').value.trim()};
    if(!validURL(cfg.url)||!validKey(cfg.publicKey)){
      $('configBox').open=true;show('Einrichtung','Bitte Projekt-URL und Publishable key prüfen.','bad');return;
    }
    $('connect').disabled=true;
    try {
      guard();
      if(state.url && state.url!==cfg.url)throw Error('Diese lokale Sammlung gehört zu einem anderen Projekt. Verwende das ursprüngliche Projekt.');
      show('Anmeldung …','Verbindung wird hergestellt.','wait');
      const data=await request(cfg,'/auth/v1/token?grant_type=password','POST',
        {email:$('account').value.trim(),password:$('pass').value});
      const next=session(cfg,data);
      if(state.owner && state.owner!==next.id)throw Error('Dieser Browser gehört zu einer anderen Sammlung. Melde dich mit dem ursprünglichen Konto an.');
      keep({...state,...cfg,owner:next.id});
      user=next;
      $('syncForm').hidden=true;$('connected').hidden=false;
      await run();
    }catch(e){fail(e)}
    finally{$('pass').value='';$('connect').disabled=false}
  };
  $('pull').onclick=run;
  $('logout').onclick=()=>{
    const old=user;
    disconnect();
    if(old)request(old,'/auth/v1/logout?scope=local','POST',null,old.token).catch(()=>{});
  };
  try{
    snapshot=localStorage.getItem(metaKey);
    state=JSON.parse(snapshot||'{}');
    if(state.owner && (!validURL(state.url)||!validKey(state.publicKey)||!state.owner.match(/^[a-f0-9-]{36}$/i)))throw Error();
    if(state.rev)state.base=clean(state.base);
    guard();
    $('server').value=state.url||defaults.url||'';
    $('publicKey').value=state.publicKey||defaults.publishableKey||'';
    $('configBox').open=!validURL($('server').value)||!validKey($('publicKey').value);
    local();
  }catch{
    $('connect').disabled=true;
    show('Nur lokal','Lokaler Speicher nicht verfügbar oder beschädigt. Bitte sichere die Sammlung und prüfe den Speicher.','bad');
    return;
  }
  $('dialog').addEventListener('close',()=>schedule(400));
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)schedule(400)});
  window.addEventListener('online',()=>schedule(200));
  window.addEventListener('focus',()=>schedule(500));
  window.addEventListener('storage',e=>{
    if(e.key===metaKey||e.key===key||e.key===null){
      disconnect();$('connect').disabled=true;
      show('Neu laden','Ein anderer Tab hat den Stand geändert. Bitte diese Seite neu laden.','wait');
    }
  });
  setInterval(()=>{if(user&&!document.hidden&&!running&&!conflicts.size)run()},15000);
})();
