import {intervalOptions,planControls,bindPlan,setupBoardTools,showInvitation} from './strategy.js';
import {dateLabel} from './shared/calendar.js';
import {board,bindBoard} from './board.js';
import {actions, difficulties, objectives, nationName, yearName} from './shared/game.js';
import {worldAt,gameWorld} from './shared/world.js';
import {configure,apiUrl,freeOrders,roomRequest,requestId,account,saveSettings} from './store.js';
import {icon} from './icons.js';
import {roomSocket} from './room-socket.js';
import {provider,resolvePersonalOrder,resolvePersonalOrders,resolvePersonalChat} from './provider.js';
import {drawMap} from './map.js';
import {dossier} from './dossier.js';
import {newsPanel} from './news.js';
import {generateContentKey} from './shared/content.js';
import {ensureKeys,localRoomKey,rememberRoomKey} from './keys.js';
import {ensureRoomKey,adoptRoomKey} from './room-crypto.js';
import {unlocked} from './vault.js';

export function multiplayer({main,catalog,esc,settings,openAccount,notify,current}) {
  const $=id=>document.getElementById(id);
  const option=(value,label)=>'<option value="'+esc(value)+'">'+esc(label)+'</option>';
  const navigate=room=>{ location.hash='room/'+room.id; };
  function fillCountries(select,year,except=[],savedMap) {
    select.replaceChildren();
    const names=(savedMap?gameWorld(savedMap,catalog):worldAt(year,catalog)).nations.filter(n=>!except.includes(n)).sort((a,b)=>nationName(a).localeCompare(nationName(b),'ru'));
    for (const nation of names) select.add(new Option(nationName(nation),nation));
  }
  function onSubmit(id, task) {
    const form=$(id);
    if(!form)return;
    form.onsubmit=async e=>{
      e.preventDefault();
      const button=form.querySelector('button[type=submit]')||form.querySelector('button');
      const error=form.querySelector('.error');
      if(button)button.disabled=true;
      if(error)error.textContent='';
      try {await task(form.elements);}
      catch(err){
        if(error)error.textContent=err?.message||'Не удалось выполнить запрос.';
        else console.error(err);
      }
      finally{if(button)button.disabled=false;}
    };
  }
  function connectMessage(){
    main.innerHTML='<div class="heading"><h1>Мультиплеер</h1></div><section class="panel"><h2>Общий сервер</h2><p>Участники одной комнаты подключаются к одному API FreeHISTORIA.</p><button id="connect-room" class="primary">Подключить сервер</button></section>';
    $('connect-room').onclick=settings;
  }
  async function hub(invite='',suggested='',startYear){
    if (invite && suggested && suggested!==apiUrl()){
      main.innerHTML='<div class="heading"><h1>Приглашение в комнату</h1></div><form class="panel" id="invite-server"><label>Общий сервер<input name="address" readonly></label><p class="error"></p><button class="primary">Подключиться к серверу приглашения</button></form>';
      $('invite-server').elements.address.value=suggested;
      onSubmit('invite-server',async()=>{await configure(suggested);if(current())await hub(invite);});
      return;
    }
    if(!apiUrl()){connectMessage();return;}
    main.innerHTML=`<div class="heading"><h1>Мультиплеер</h1><p>Одна карта и общие новости. Время продвигается после хода каждой державы.</p></div>
      <div class="room-forms"><form id="host-form" class="panel"><h2>Новая комната</h2>
      <label>Название комнаты<input name="title" maxlength="100"></label><label>Ваше имя<input name="name" maxlength="40" required></label><label>Стартовый год<input name="year" type="number" min="-999999" max="999999" value="1453" required></label>
      <label>Держава<select name="nation" required></select></label>
      <details class="seats"><summary>Правила сценария</summary><label>Начальная ситуация<textarea name="briefing" maxlength="1500"></textarea></label><label>Сложность<select name="difficulty">${Object.entries(difficulties).map(([v,[n]])=>option(v,n)).join('')}</select></label><label>Цель каждой державы<select name="objective">${Object.entries(objectives).map(([v,n])=>option(v,n)).join('')}</select></label></details>
      <label>Длительность раунда<select name="interval">${intervalOptions}</select></label><label>Видимость<select name="visibility"><option value="private">По приглашению</option><option value="public">Открыта для подбора</option></select></label>
      <label>Места<input name="capacity" type="number" min="2" max="16" value="6" required></label>
      <label>ИИ в комнате<select name="billing"><option value="free">Каждый платит своим ключом</option><option value="host">Я оплачиваю ИИ всех игроков</option></select></label>
      <label id="ai-limit" hidden>Лимит ИИ-запросов хозяина<input name="aiLimit" type="number" min="1" max="1000" value="12"></label><p id="billing-info" class="hint"></p><p class="error" role="alert"></p><button type="submit" class="primary">Создать комнату</button></form>
      <form id="join-form" class="panel"><h2>По приглашению</h2><label>Код комнаты<input name="invite" maxlength="18" required></label>
      <div id="join-fields" hidden><label>Ваше имя<input name="name" maxlength="40"></label><label>Свободная держава<select name="nation"></select></label></div>
      <p class="hint" id="join-info"></p><p class="error" role="alert"></p><button type="submit" class="primary">Найти комнату</button></form></div>
      <section class="panel log"><h2>Открытые комнаты</h2><form id="match-form"><div class="match-fields">
      <label>С года<input type="number" name="minYear" placeholder="Любой"></label><label>По год<input type="number" name="maxYear" placeholder="Любой"></label>
      <label>ИИ в комнате<select name="billing"><option value="any">Любая</option><option value="free">Свой ключ у каждого</option><option value="host">Платит хозяин</option></select></label>
      <label>Свободных мест от<input type="number" name="seats" min="1" max="15" value="1" required></label></div>
      <div class="match-actions"><button type="submit" class="primary">Найти комнаты</button><button type="submit" value="random" class="primary">Случайная игра</button></div>
      <p class="error" role="alert"></p></form><div id="found-rooms" aria-live="polite"></div></section>
      <section class="panel log"><h2>Ваши комнаты</h2><div class="save-list" id="rooms-list">Загрузка…</div></section>`;
    const host=$('host-form').elements;
    host.difficulty.value='normal';
    if(account)host.name.value=account.username;
    const syncBilling=()=>{
      const paid=host.billing.value==='host';
      $('ai-limit').hidden=!paid;host.aiLimit.required=paid;
      $('billing-info').textContent=paid
        ? 'Ключ не хранится в комнате. ИИ-приказы выполняет браузер хозяина из своего vault, поэтому он должен быть в сети и с разблокированным ключом.'
        : 'ИИ-приказы каждый игрок оплачивает своим ключом. Сервер копий не хранит.';
    };
    host.billing.onchange=syncBilling;syncBilling();
    if(Number.isInteger(startYear) && startYear && Math.abs(startYear)<=999999)host.year.value=startYear;
    const setYear=()=>{try{fillCountries(host.nation,host.year.valueAsNumber);}catch{host.nation.replaceChildren();}};
    host.year.oninput=setYear; setYear();
    if(new URLSearchParams(location.hash.split('?')[1]).get('scenario')==='1'){
      try{
        const scenario=JSON.parse(sessionStorage.getItem('fh.next-room')||'null');
        if(scenario&&scenario.year===host.year.valueAsNumber){
          for(const key of ['title','briefing','difficulty','objective'])host[key].value=scenario[key];
          if([...host.nation.options].some(o=>o.value===scenario.nation))host.nation.value=scenario.nation;
        }
      }catch{sessionStorage.removeItem('fh.next-room');}
    }
    const creationId=requestId();
    onSubmit('host-form',async f=>{
      if(!account){openAccount();return;}
      const body={id:creationId,title:f.title.value,briefing:f.briefing.value,difficulty:f.difficulty.value,objective:f.objective.value,name:f.name.value,year:f.year.valueAsNumber,nation:f.nation.value,
        interval:f.interval.value,visibility:f.visibility.value,capacity:f.capacity.valueAsNumber,billing:f.billing.value};
      if(f.billing.value==='host')body.aiLimit=f.aiLimit.valueAsNumber;
      await ensureKeys().catch(()=>null);
      const roomKey=unlocked()?generateContentKey():'';
      const created=await roomRequest('',body,undefined,roomKey);
      if(roomKey)await rememberRoomKey(created.id,roomKey);
      navigate(created);
    });
    const join=$('join-form'), f=join.elements;
    if(account)f.name.value=account.username;
    const match=$('match-form'),mf=match.elements;
    for(const [key,val] of Object.entries(account?.settings.match||{}))mf.namedItem(key).value=val;
    let matchId=requestId();
    match.oninput=()=>{matchId=requestId();};
    match.onsubmit=async e=>{
      e.preventDefault();
      if(!account){openAccount();return;}
      const random=e.submitter?.value==='random',filters=Object.fromEntries(new FormData(match));
      filters.seats=Number(filters.seats);
      const error=match.querySelector('.error'),results=$('found-rooms');
      error.textContent='';results.replaceChildren();
      const buttons=[...match.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
      try{
        await saveSettings({match:filters});
        if(random){navigate(await roomRequest('/match',{requestId:matchId,filters}));return;}
        const rows=await roomRequest('/discover?'+new URLSearchParams(filters));
        if(!rows.length)results.textContent='По этим фильтрам пока нет комнат.';
        for(const row of rows){
          const b=document.createElement('button');b.type='button';
          b.textContent=(row.title?row.title+' · ':'')+row.host+' · '+yearName(row.year)+' · '+row.players+'/'+row.capacity+' · '+(row.billing==='host'?'ИИ оплачивает хозяин':'ИИ: свой ключ');
          b.onclick=()=>{resetJoin();f.invite.value=row.invite;join.requestSubmit();join.scrollIntoView({block:'center'});};results.append(b);
        }
      }catch(err){error.textContent=err.message;}finally{buttons.forEach(b=>b.disabled=false);}
    };
    function resetJoin(){
      $('join-fields').hidden=true;f.name.required=false;f.nation.required=false;
      join.querySelector('button').textContent='Найти комнату';$('join-info').textContent='';
    }
    f.invite.oninput=resetJoin;
    onSubmit('join-form',async f=>{
      const code=f.invite.value.trim();
      if(!$('join-fields').hidden){
        await ensureKeys().catch(()=>null);
        navigate(await roomRequest('/join',{invite:code,name:f.name.value,nation:f.nation.value}));return;
      }
      const target=await roomRequest('/preview',{invite:code});
      if(!current())return;
      if(target.requiresAccount && !account){openAccount();return;}
      if(target.joined){navigate(target);return;}
      if(target.phase!=='lobby')throw Error('Игра в этой комнате уже началась.');
      $('join-fields').hidden=false;f.name.required=true;f.nation.required=true;
      fillCountries(f.nation,target.startYear,target.nations,target);$('join-info').textContent='Старт · '+yearName(target.startYear);
      join.querySelector('button').textContent='Войти в комнату';
    });
    if(invite){f.invite.value=invite;join.requestSubmit();}
    const rooms=await roomRequest();
    if(!current())return;
    function paintRooms(){
      $('rooms-list').innerHTML=rooms.length?rooms.map(r=>{
        const title=r.title||nationName(r.nation);
        return '<div class="save-row"><a href="#room/'+encodeURIComponent(r.id)+'"><b>'+esc(title)+'</b><span>'+yearName(r.year)+' · '+r.count+' игр.</span><strong>'+(r.phase==='lobby'?'Лобби':'Идёт игра')+'</strong></a>'+
          (r.seat===0?'<button type="button" class="game-delete" data-room="'+esc(r.id)+'" aria-label="Удалить комнату '+esc(title)+'" title="Удалить комнату">'+icon('trash',16)+'</button>':'')+'</div>';
      }).join(''):'<p>Вы пока не состоите в комнатах.</p>';
      for(const button of $('rooms-list').querySelectorAll('.game-delete')){
        button.onclick=async()=>{
          const room=rooms.find(r=>r.id===button.dataset.room);
          if(!room||!confirm('Удалить комнату «'+(room.title||nationName(room.nation))+'»? Все игроки потеряют доступ, переписка и очередь приказов будут удалены.'))return;
          button.disabled=true;
          try{
            await roomRequest('/'+encodeURIComponent(room.id),undefined,'DELETE');
            if(!current())return;
            const index=rooms.indexOf(room);
            if(index>=0)rooms.splice(index,1);
            notify?.('Комната удалена.');
            paintRooms();
          }catch(e){button.disabled=false;notify?.(e.message);}
        };
      }
    }
    paintRooms();
  }
  async function room(id){
    if(!apiUrl()){connectMessage();return;}
    await ensureKeys().catch(()=>null);
    await ensureRoomKey(id);
    let state;
    try{state=await roomRequest('/'+id);}
    catch(err){
      if(err?.status===404){notify?.('Комната не найдена или удалена.');location.hash='multi';return;}
      if(err?.status!==423)throw err;
      let mine;
      try{mine=(await roomRequest()).find(row=>row.id===id);}catch{/* нет списка комнат */}
      if(mine?.seat===0&&unlocked()){
        // Хозяин мог потерять локальную копию ключа: пробуем создать её заново.
        try{await adoptRoomKey(id);state=await roomRequest('/'+id);}
        catch(inner){if(![423,404].includes(inner?.status))throw inner;}
      }
      if(!state){
        main.innerHTML='<div class="heading"><h1>Комната зашифрована</h1></div><section class="panel"><p class="hint">Этот браузер ещё не получил ключ комнаты. Откройте «ИИ-провайдер», разблокируйте хранилище паролем аккаунта и повторите. Если комната только что создана, подождите хозяина: ключ выдаётся, пока он в сети.</p><button class="primary" id="room-retry">Повторить</button></section>';
        $('room-retry').onclick=()=>window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
    }
    if(state.seat===0&&!localRoomKey(id)&&unlocked()){
      try{await adoptRoomKey(id);state=await roomRequest('/'+id);}catch{/* останемся на шифротексте, если сервер недоступен */}
    }
    let busy=false,openNews=false,socket=null;
    if(!current())return;
    function syncKey(){
      if(localRoomKey(id))return;
      ensureRoomKey(id).then(key=>{if(key&&current())socket?.refresh();}).catch(()=>{});
    }
    function adopt(next,{news=false}={}){
      if(!current()||!next?.players||next.revision<state.revision)return;
      const changed=JSON.stringify(next.news||[])!==JSON.stringify(state.news||[]);
      if(changed||(news&&next.round>state.round)||(state.skipping&&!next.skipping&&next.round>state.round))openNews=true;
      state=next;syncKey();paint();
    }
    async function send(op,body={},wantsNews=null){
      busy=true;
      try{
        const next=await roomRequest('/'+id+'/'+op,{...body,revision:state.revision});
        const wants=wantsNews??(op==='skip'||(state.billing!=='host'&&['skip','plan','order','annex'].includes(body.action)));
        if(current()&&next?.players&&next.revision>=state.revision)adopt(next,{news:wants});
      }finally{busy=false;}
    }
    let refreshChat;
    function cryptoNotice(){
      return localRoomKey(id)
        ? '<p class="hint">Шифрование включено: переписка, приказы и летопись комнаты хранятся на сервере только шифротекстом.</p>'
        : '<p class="hint">Шифрование не включено. Разблокируйте ключ в «ИИ-провайдер», чтобы сервер хранил переписку и приказы только шифротекстом.</p>';
    }
    function hostAiNotice(){
      if(state.billing!=='host')return '';
      const personal=state.seat===0&&Boolean(provider());
      const used=state.aiUsed??0,limit=state.aiLimit??12;
      const queued=(state.aiQueued?' · всего в очереди: '+state.aiQueued:'')+(state.aiMine?' · ваших: '+state.aiMine:'');
      if(state.skipping)return '';
      if(state.seat!==0){
        return '<p class="hint">'+(state.hostOnline?'ИИ хозяина доступен':'ИИ хозяина не в сети')+' · приказы можно писать сейчас: они сохранятся и будут выполнены, когда хозяин нажмёт «Пропустить время» · '+used+'/'+limit+' запросов'+queued+'.</p>';
      }
      const status=personal?'vault разблокирован: приказы выполнит ваш браузер':'vault закрыт: приказы сохранятся до разблокировки ключа';
      return '<p class="hint">ИИ хозяина: '+status+' · '+used+'/'+limit+' запросов'+queued+'.</p>';
    }
    function aiStatus(){
      if(state.billing!=='host'||!state.skipping)return '';
      const active=state.players[state.active];
      if(!active)return '';
      if(!state.hostOnline){
        return '<p class="ai-status waiting" role="status" aria-live="polite"><i aria-hidden="true"></i><span><b>ИИ ждёт хозяина</b> · накопленные приказы сохранятся до восстановления связи.</span></p>';
      }
      const used=state.aiUsed??0,limit=state.aiLimit??12,queued=state.aiQueued??0;
      return '<p class="ai-status" role="status" aria-live="polite"><i aria-hidden="true"></i><span><b>ИИ работает</b> · выполняет приказы: '+esc(active.name)+' · '+esc(nationName(active.nation))+
        (queued?' · осталось приказов: '+queued:'')+' · ИИ-запросов: '+used+'/'+limit+'</span></p>';
    }
    async function handleAiRequest(request){
      if(!current()||!request||state.seat!==0)return;
      if(request.kind==='chat'){
        try{
          const reply=await resolvePersonalChat(request.game,request.partner,request.text,request.transcript);
          await roomRequest('/'+id+'/chat-ai',{request:request.id,reply});
        }catch(err){
          const message=err.message||'Хозяин не смог ответить за ИИ-державу.';
          notify?.(message);
          try{await roomRequest('/'+id+'/chat-ai',{request:request.id,error:message});}catch{}
        }
        return;
      }
      if(request.round<state.round||request.revision<state.revision)return;
      try{
        if(!provider())throw Error('Хозяин не разблокировал ключ в «ИИ-провайдер».');
        const orders=Array.isArray(request.orders)?request.orders:[request.text];
        const action=await resolvePersonalOrders(request.game,orders,catalog);
        await roomRequest('/'+id+'/ai',{revision:request.revision,request:request.id,action});
      }catch(err){
        const message=err.message||'Хозяин не смог выполнить ИИ-приказ.';
        notify?.(message);
        try{await roomRequest('/'+id+'/ai',{revision:request.revision,request:request.id,error:message});}catch{}
      }
    }
    function paint(){
      const oldChat=main.querySelector('#diplomatic-form');
      const chat=oldChat && !oldChat.closest('section').hidden?{partner:oldChat.elements.partner.value,text:oldChat.elements.message.value}:null;
      const me=state.players[state.seat], active=state.players[state.active];
      const turn=state.phase==='playing' && state.active===state.seat;
      const seatNote=p=>p.left?' · вышел':p.pendingNation?' · выбирает державу':(state.phase==='playing'&&p===active?' · ходит':'');
      const activeName=active?esc(active.name):'ожидание выбора державы';
      main.innerHTML='<div class="heading"><h1>'+ (state.phase==='lobby'?'Лобби кампании':'Совместная кампания')+'</h1><p>'+yearName(state.year)+' · Вы играете за '+esc(nationName(me.nation))+'</p></div>'+
        '<section class="panel"><h2>Участники</h2><ul class="roster">'+state.players.map((p,i)=>'<li><b>'+esc(p.name)+'</b> · '+esc(nationName(p.nation))+(i===state.seat?' (вы)':'')+seatNote(p)+'</li>').join('')+'</ul><p id="room-status" role="status"></p></section>';
      const goal=state.objective&&state.objective!=='free'?'<p>Цель · '+esc(objectives[state.objective])+(me.achieved?' · выполнена':'')+'</p>':'';
      const policy=state.billing==='host'
        ? 'В этой комнате только ИИ-приказы. Игроки пишут сколько хотят; ничего не выполняется, пока хозяин не нажмёт «Пропустить время». Ключ в комнате не хранится.'
        : !state.billing&&freeOrders?'Приказы обрабатывает серверная модель Ollama.':'ИИ-приказы оплачивает каждый своим ключом. Обычные действия бесплатны.';
      if(state.phase==='lobby'){
        if(state.title)main.querySelector('h1').textContent=state.title;
        if(state.briefing||goal)$('room-status').insertAdjacentHTML('beforebegin','<p>'+esc(state.briefing)+'</p>'+goal);
        $('room-status').before(Object.assign(document.createElement('p'),{textContent:policy}));
        const keyNotice=hostAiNotice();
        if(keyNotice)$('room-status').insertAdjacentHTML('beforebegin',keyNotice);
        $('room-status').insertAdjacentHTML('beforebegin',cryptoNotice());
        const needPlayer=state.players.length<2;
        const startHint=needPlayer?'Для старта нужен второй игрок. Отправьте ссылку другу: он должен войти под своим аккаунтом. Если открыть ссылку в этом же браузере под вашим аккаунтом, вы попадёте в ту же комнату, а не займёте второе место.':state.billing==='host'?'Можно начинать. Игроки пишут приказы, а хозяин запускает «Пропустить время». Ключ в комнате не хранится.':'Второй игрок подключён — можно начинать.';
        main.insertAdjacentHTML('beforeend','<section class="panel log"><h2>Приглашение</h2><label>Код комнаты<input readonly value="'+esc(state.invite)+'"></label><label>Ссылка для игроков на этом сервере<input id="invite-link" readonly></label><small>Сервер: '+esc(apiUrl())+'</small><p class="hint">После старта состав участников фиксируется.</p>'+
          (state.seat===0?'<form id="start-form"><p class="hint">'+startHint+'</p><p class="error"></p><button type="submit" class="primary" '+(needPlayer?'disabled':'')+'>Начать игру</button></form>':'<p>Ожидаем старта игры.</p>')+'</section>');
        $('invite-link').value=location.href.split('#')[0]+'#join/'+state.invite+'?'+new URLSearchParams({server:apiUrl()});$('invite-link').onclick=e=>e.target.select();
        if(state.seat===0)onSubmit('start-form',()=>send('start'));
        return;
      }
      const world=worldAt(state.year,catalog);
      const playerNations=new Set(state.players.flatMap(p=>[p.nation,...(p.members||[])]));
      const aiPartners=gameWorld(state,catalog).nations.filter(n=>!playerNations.has(n));
      const stats=[['Казна',me.treasury],['Стабильность',me.stability],['Влияние',me.influence]].map(([k,v])=>'<div><small>'+k+'</small><strong>'+v+'</strong></div>').join('');
      const host=state.billing==='host';
      const personal=Boolean(provider());
      const hostOnline=Boolean(state.hostOnline);
      const used=state.aiUsed??0,limit=state.aiLimit??12;
      const hostCanOrder=host&&!state.skipping&&used<limit;
      const ai=host?hostCanOrder:(personal||(!state.billing&&freeOrders));
      const orderLabel=personal?'Свой приказ · ваш ключ':'Свой приказ · Ollama';
      const orderOption=!host&&ai?'<option value="order">'+orderLabel+'</option>':'';
      const orderHint=host?'':ai?'':'<p class="hint">Свободные приказы недоступны: нет готового ИИ. Обычные действия остаются.</p>';
      const news=newsPanel(state.news,esc,'После ИИ-приказа или пропуска времени здесь появятся новости.');
      const playable=[...Object.entries(actions).filter(([,a])=>!a.cheat),['annex',actions.annex]];
      let hostHint='';
      if(host&&!hostCanOrder&&!state.skipping){
        if(used>=limit)hostHint='Лимит ИИ хозяина исчерпан. Новые приказы недоступны.';
        else hostHint='Приём приказов приостановлен.';
      }
      const executor=state.seat===0
        ? (hostOnline?'Vault разблокирован: приказы выполнит ваш браузер.':'Vault закрыт: приказы сохранятся до разблокировки ключа.')
        : (hostOnline?'Хозяин в сети: приказы уйдут ему на выполнение.':'Хозяин не в сети: приказы сохранятся до его подключения.');
      const hostForm=host&&hostCanOrder?'<form id="room-turn"><label>ИИ-приказ<textarea name="text" maxlength="1000" placeholder="Опишите, что должна сделать страна..."></textarea></label><p class="hint">Приказы копятся: можно отправить сколько угодно. Ничего не выполняется, пока хозяин не нажмёт «Пропустить время».</p><p class="hint">'+executor+'</p><p class="error"></p><button type="submit" class="primary">Добавить приказ</button></form>':'';
      const hostSkip=host&&state.seat===0&&!state.skipping?'<form id="room-skip"><p class="hint">Когда все написали, запустите ИИ: он выполнит накопленные приказы и пропустит время.</p><p class="error"></p><button type="submit" class="primary" '+(!hostOnline||used>=limit?'disabled':'')+'>Пропустить время</button>'+
        (!hostOnline?'<p class="hint">Нет активного подключения хозяина по WebSocket. Пропуск станет доступен после восстановления связи.</p>':used>=limit?'<p class="hint">Лимит ИИ хозяина исчерпан.</p>':'')+'</form>':'';
      const normalForm='<form id="room-turn"><label>Решение<select name="action">'+playable.map(([v,a])=>option(v,a.title)).join('')+orderOption+'</select></label><label id="room-target">Держава<select name="target"></select></label><label id="room-region" hidden>Регион<select name="region"><option value="">Вся держава</option></select></label><label id="room-order">Приказ<textarea name="text" maxlength="1000"></textarea></label><p id="room-effect" class="hint"></p>'+planControls+'<p class="error"></p><button type="submit" class="primary">Передать ход</button></form>';
      const respawnForm=me.pendingNation
        ? '<form id="room-respawn"><h2>Выберите новую державу</h2><p class="hint">Вашу страну аннексировали. Возьмите свободную державу этого года или покиньте игру.</p>'+
          (aiPartners.length?'<label>Держава<select name="nation">'+aiPartners.map(n=>option(n,nationName(n))).join('')+'</select></label><p class="error"></p><button type="submit" class="primary">Играть за эту державу</button>':'<p class="hint">Свободных держав не осталось.</p>')+
          (state.seat===0?'<p class="hint">Создатель не может выйти: удалите комнату в списке «Ваши комнаты».</p>':'<button type="button" id="room-leave">Покинуть игру</button>')+
          '</form>'
        : '';
      const turnControls=me.left?'<p class="hint">Вы вышли из игры. Комната остаётся доступной для наблюдения.</p>'
        :me.pendingNation?respawnForm
        :host?((hostForm+hostSkip)||(hostHint?'<p class="hint">'+hostHint+'</p>':''))
        :(state.skipping?'':turn?normalForm:'<p>Очередь обновляется автоматически.</p>');
      const statusLine=me.left?'<p><b>Вы вышли из игры</b></p>'
        :me.pendingNation?'<p><b>Вашу державу аннексировали</b> · выберите новую страну или покиньте игру</p>'
        :host?'<p><b>'+(state.skipping?'Пропуск времени':turn?'Ваш ход':active?'Ход '+esc(active.name):'Ожидание выбора державы')+'</b>'+(state.skipping?'':' · приказы можно писать заранее')+'</p>'
        :'<p><b>'+(state.skipping?'Пропуск времени':turn?'Ваш ход':'Ожидание хода')+'</b>'+(state.skipping?'':' · '+activeName)+'</p>';
      const controls=goal+'<p>'+policy+'</p>'+cryptoNotice()+hostAiNotice()+aiStatus()+orderHint+statusLine+
        turnControls+
        '<details class="seats"><summary>Участники · '+state.players.length+'</summary><ul>'+state.players.map(p=>'<li>'+esc(p.name)+' · '+esc(nationName(p.nation))+seatNote(p)+'</li>').join('')+'</ul></details><p id="room-status" role="status"></p>';
      main.innerHTML=board({name:esc(nationName(me.nation)),date:dateLabel(state.date,state.year),summary:(state.title?esc(state.title)+' · ':'')+'Раунд '+(state.round+1),turn:controls,stats,news,room:true});
      const show=bindBoard(main);
      if(openNews&&!state.skipping){openNews=false;show('news');}
      const game={...me,seat:state.seat,year:state.year,mapYear:state.mapYear,mapSource:state.mapSource,players:state.players};
      dossier($('room-dossier'),world,me.nation);
      let focus;
      const inspect=target=>{dossier($('room-dossier'),world,target);show('country');};
      refreshChat=setupBoardTools(main,{game:{...game,id},catalog,room:true,nations:gameWorld(state,catalog).nations,provider:provider(),
        hostAnswers:state.billing==='host',
        partners:state.players.filter(p=>p!==me).map(p=>p.nation),aiPartners,onFind:n=>{focus?.(n);inspect(n);}});
      if(chat){
        const form=$('diplomatic-form');form.elements.partner.value=chat.partner;form.elements.message.value=chat.text;show('chat');refreshChat();
      }
      drawMap($('room-map'),game,inspect).then(fn=>{focus=fn;}).catch(()=>{if(current())$('room-status').textContent='Карту не удалось загрузить.';});
      const turnForm=$('room-turn');
      onSubmit('room-respawn',async f=>{
        try{await send('respawn',{nation:f.nation.value});}
        catch(err){notify?.(err.message);throw err;}
      });
      const leaveButton=$('room-leave');
      if(leaveButton)leaveButton.onclick=async()=>{
        if(!confirm('Покинуть игру? Вы сможете наблюдать за комнатой, но не ходить.'))return;
        try{await send('leave');}
        catch(err){notify?.(err.message);}
      };
      if(host){
        if(turnForm)onSubmit('room-turn',async f=>{
          const revision=state.revision;
          if(!current()||revision!==state.revision)throw Error('Очередь хода изменилась.');
          const text=f.text.value.trim();
          if(!text)throw Error('Введите ИИ-приказ.');
          await send('turns',{action:'order',text});
        });
        onSubmit('room-skip',async()=>{
          try{await send('skip');}
          catch(err){notify?.(err.message);throw err;}
        });
        return;
      }
      if(!turn)return;
      const f=turnForm.elements;
      function fillAnnexTargets(){
        const taken=new Set([me.nation,...state.players.flatMap(p=>p.members||[])]);
        const nations=(gameWorld(state,catalog).nations||[]).filter(n=>!taken.has(n)).sort((a,b)=>nationName(a).localeCompare(nationName(b),'ru'));
        f.target.replaceChildren();
        for(const nation of nations)f.target.add(new Option(nationName(nation),nation));
      }
      function fillRegions(nation){
        f.region.replaceChildren(new Option('Вся держава',''));
        const taken=new Set();
        for(const player of state.players)for(const entry of player.annexedRegions||[]){
          if(entry&&entry.from===nation&&typeof entry.region==='string')taken.add(entry.region.toLocaleLowerCase('ru'));
        }
        const names=new Set();
        for(const row of gameWorld(state,catalog).records||[]){
          if(row.nation!==nation)continue;
          for(const name of row.regions||[])if(name&&!taken.has(name.toLocaleLowerCase('ru')))names.add(name);
        }
        for(const name of [...names].sort((a,b)=>a.localeCompare(b,'ru')))f.region.add(new Option(name,name));
        f.region.disabled=!names.size;
      }
      const sync=()=>{
        if(!ai&&f.action.value==='order')f.action.value=playable[0][0];
        const action=f.action.value;
        if(!ai)f.text.value='';
        const needsTarget=['diplomacy','unite','annex'].includes(action);
        $('room-target').hidden=!needsTarget;f.target.required=needsTarget;
        $('room-region').hidden=action!=='annex';
        $('room-order').hidden=action!=='order';f.text.required=action==='order';
        if(action==='annex'){
          fillAnnexTargets();
          fillRegions(f.target.value);
        }else if(needsTarget){
          f.region.disabled=true;f.region.replaceChildren(new Option('Вся держава',''));
          const used=state.players.flatMap(p=>p.members);
          if(action==='unite')used.push(...state.players.map(p=>p.nation));
          fillCountries(f.target,state.startYear,[...used,me.nation],state);
        }else{
          f.target.replaceChildren();
          f.region.disabled=true;f.region.replaceChildren(new Option('Вся держава',''));
        }
        $('room-effect').textContent=actions[action]?.detail||(action==='order'?'ИИ предложит действие, которое проверит сервер.':'');
      };
      f.target.onchange=()=>{if(f.action.value==='annex')fillRegions(f.target.value);};
      f.action.onchange=sync;sync();
      showInvitation($('room-turn'),me,esc);
      const planner=bindPlan($('room-turn'),'fh.room.plan.'+id+'.'+state.revision,()=>({action:f.action.value,target:f.target.value,...(f.action.value==='annex'&&f.region.value?{region:f.region.value}:{}),text:f.action.value==='order'?f.text.value:''}));
      onSubmit('room-turn',async f=>{
        const revision=state.revision;
        let order=planner.order();
        const aiOrder=order.action==='order';
        if(!current()||revision!==state.revision)throw Error('Очередь хода изменилась.');
        if(order.action==='order'){
          if(provider())order=await resolvePersonalOrder(game,order,catalog);
          else if(!state.billing&&freeOrders){/* серверный Ollama истолкует приказ */}
          else throw Error('Подключите ИИ-провайдера или разблокируйте ключ.');
        }
        if(!current()||revision!==state.revision)throw Error('Очередь хода изменилась.');
        const wantsNews=aiOrder||order.action==='annex'||(order.action==='plan'&&(order.orders||[]).some(item=>item?.action==='annex'));
        await send('turns',order,wantsNews);planner.clear();
      });
    }
    paint();
    let socketUp=false;
    socket=roomSocket({
      room:id,
      active:current,
      ready:()=>state.seat===0&&Boolean(provider()),
      onState(next){
        if(!current()||!next?.players||next.revision<state.revision)return;
        syncKey();
        if(next.revision===state.revision&&next.hostOnline===state.hostOnline&&next.aiUsed===state.aiUsed&&next.aiSent===state.aiSent&&next.aiQueued===state.aiQueued&&next.skipping===state.skipping&&next.aiMine===state.aiMine)return;
        adopt(next);
      },
      onChat(){if(current())refreshChat?.();},
      onDeleted(){
        if(!current())return;
        notify?.('Комната удалена хозяином.');
        location.hash='multi';
      },
      onAI(request){handleAiRequest(request);},
      onStatus(status,detail){
        socketUp=status==='online';
        if(!current())return;
        const el=$('room-status');
        if(!el)return;
        if(status==='online'){
          if(el.dataset.offline){el.textContent='';delete el.dataset.offline;}
        }else if(status==='offline'){
          el.dataset.offline='1';el.textContent=detail||'WebSocket отключён. Включено резервное обновление.';
        }else if(status==='error'){
          el.textContent=detail||'Ошибка WebSocket.';
        }
      }
    });
    const stopSocket=()=>{
      socket.close();
    };
    addEventListener('hashchange',stopSocket,{once:true});
    addEventListener('beforeunload',stopSocket,{once:true});
    async function poll(){
      if(!current()){socket.close();return;}
      syncKey();
      try{
        if(!busy&&!socketUp){
          const next=await roomRequest('/'+id+'?since='+state.revision);
          if(!current())return;
          if(next.revision>state.revision && next.players)adopt(next);
          await refreshChat?.();
          if(!current())return;
          if($('room-status').dataset.offline){$('room-status').textContent='';delete $('room-status').dataset.offline;}
        }
      }catch(err){
        if(!current())return;
        if(err?.status===404){notify?.('Комната удалена.');location.hash='multi';return;}
        $('room-status').dataset.offline='1';$('room-status').textContent='Связь прервана. Повторное подключение…';
      }
      if(current())setTimeout(poll,1600);
    }
    setTimeout(poll,1600);
  }
  return {hub,room};
}
