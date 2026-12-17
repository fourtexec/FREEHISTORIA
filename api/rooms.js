import {messageText} from '../shared/diplomacy.js';
import {intervals,advanceDate} from '../shared/calendar.js';
import { gameWorld } from '../shared/world.js';
import { providerConfig } from '../shared/provider.js';
import { randomBytes, randomUUID, randomInt } from 'node:crypto';
import { newGame, playTurn, normalizeAction, annexTarget, nationName } from '../shared/game.js';
import { gameDateYear } from '../shared/vendor/gameDates.js';
import {matchFilter} from './accounts.js';
import { envoyReply, interpretOrder, advisorReply } from './advisor.js';
import { ADVISOR_PARTNER } from '../shared/advisor.js';
import {wrapRoomKey} from './room-keys.js';
import {decryptState,decryptText,encryptState,encryptText,isKey,stateHasCiphertext} from './content.js';

const fail = (code, message) => Object.assign(new Error(message), {status: code});
const requireName = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) throw fail(400,'Введите имя игрока длиной до 40 символов.');
  return value.trim();
};

export function roomService(db, catalog, accounts,messages,events=null) {
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, invite TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS room_players (
      room TEXT NOT NULL, owner TEXT NOT NULL, seat INTEGER NOT NULL,
      PRIMARY KEY(room,owner), UNIQUE(room,seat));
    CREATE TABLE IF NOT EXISTS match_requests(owner TEXT, request TEXT, room TEXT, PRIMARY KEY(owner,request));
    CREATE TABLE IF NOT EXISTS room_ai(room TEXT, revision INTEGER, created INTEGER, completed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(room,revision));
    CREATE TABLE IF NOT EXISTS room_orders(
      id TEXT PRIMARY KEY, room TEXT NOT NULL, round INTEGER NOT NULL, seat INTEGER NOT NULL,
      text TEXT NOT NULL, created INTEGER NOT NULL, batch TEXT);
    CREATE TABLE IF NOT EXISTS room_keys(
      room TEXT NOT NULL, account TEXT NOT NULL, wrapped TEXT NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(room,account));
    CREATE INDEX IF NOT EXISTS my_rooms ON room_players(owner);`);
  let orderColumns=db.prepare('PRAGMA table_info(room_orders)').all().map(column=>column.name);
  if(orderColumns.length&&!orderColumns.includes('round')){
    db.exec(`ALTER TABLE room_orders RENAME TO room_orders_old;
      CREATE TABLE room_orders(
        id TEXT PRIMARY KEY, room TEXT NOT NULL, round INTEGER NOT NULL, seat INTEGER NOT NULL,
        text TEXT NOT NULL, created INTEGER NOT NULL, batch TEXT);
      INSERT OR IGNORE INTO room_orders(id,room,round,seat,text,created)
        SELECT o.id,o.room,COALESCE(json_extract(r.state,'$.round'),0),o.seat,o.text,o.created
        FROM room_orders_old o JOIN rooms r ON r.id=o.room AND r.revision=o.revision;
      DROP TABLE room_orders_old;`);
    orderColumns=db.prepare('PRAGMA table_info(room_orders)').all().map(column=>column.name);
  }
  if(orderColumns.length&&!orderColumns.includes('batch'))db.exec('ALTER TABLE room_orders ADD COLUMN batch TEXT');
  const orderSql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_orders'").get()?.sql||'';
  if(/UNIQUE\s*\(\s*room\s*,\s*round\s*,\s*seat\s*\)/i.test(orderSql)){
    db.exec(`ALTER TABLE room_orders RENAME TO room_orders_old;
      CREATE TABLE room_orders(
        id TEXT PRIMARY KEY, room TEXT NOT NULL, round INTEGER NOT NULL, seat INTEGER NOT NULL,
        text TEXT NOT NULL, created INTEGER NOT NULL, batch TEXT);
      INSERT INTO room_orders(id,room,round,seat,text,created,batch)
        SELECT id,room,round,seat,text,created,batch FROM room_orders_old;
      DROP TABLE room_orders_old;`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS room_orders_pending ON room_orders(room,round,seat,created)');
  const roomAiColumns=db.prepare('PRAGMA table_info(room_ai)').all().map(column=>column.name);
  if(!roomAiColumns.includes('completed'))db.exec('ALTER TABLE room_ai ADD COLUMN completed INTEGER NOT NULL DEFAULT 0');
  if(roomAiColumns.some(name=>!['room','revision','created','completed'].includes(name))){
    db.exec(`ALTER TABLE room_ai RENAME TO room_ai_old;
      CREATE TABLE room_ai(room TEXT, revision INTEGER, created INTEGER, completed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(room,revision));
      INSERT OR IGNORE INTO room_ai(room,revision,created,completed)
        SELECT room,revision,created,completed FROM room_ai_old;
      DROP TABLE room_ai_old;`);
  }
  // В комнатах не должно оставаться старых полей с ключом провайдера.
  for(const row of db.prepare('SELECT id,state FROM rooms').all()){
    try{
      const state=JSON.parse(row.state);
      if(!('provider' in state)&&!('providerVersion' in state)&&!('sponsor' in state)&&!('sponsorReady' in state))continue;
      delete state.provider;
      delete state.providerVersion;
      delete state.sponsor;
      delete state.sponsorReady;
      db.prepare('UPDATE rooms SET state=? WHERE id=?').run(JSON.stringify(state),row.id);
    }catch{/* повреждённое состояние обработает обычное чтение комнаты */}
  }
  // После перезапуска незавершённых запросов нет: снимаем старые блокировки хода.
  db.prepare('DELETE FROM room_ai WHERE completed=0').run();
  // Ключ хозяина не хранится в комнате: запрос выполняет его браузер.
  const presence=new Map();
  const pendingBatches=new Map();
  const pendingChats=new Map();
  const pendingAdvisors=new Map();
  // Ключ комнаты живёт только в памяти процесса. В SQLite попадают лишь
  // копии, завёрнутые в ECDH-ключи участников, и шифротекст.
  const roomKeys=new Map();
  const granted=new Map();
  const keyFor=room=>roomKeys.get(room)||'';
  const keyedRoom=room=>Boolean(db.prepare('SELECT 1 FROM room_keys WHERE room=? LIMIT 1').get(room));
  function rememberKey(room,key){
    if(isKey(key))roomKeys.set(room,key);
  }
  function grantKey(room,key){
    if(!isKey(key))return;
    const members=db.prepare(`SELECT p.owner,k.public,k.updated FROM room_players p
      LEFT JOIN account_keys k ON k.account=p.owner WHERE p.room=?`).all(room);
    const signature=key+'|'+members.map(m=>m.owner+':'+(m.public||'')+':'+(m.updated||0)).join(',');
    if(granted.get(room)===signature)return;
    for(const member of members){
      if(!member.public)continue;
      try{
        const wrapped=wrapRoomKey(key,member.public);
        db.prepare(`INSERT INTO room_keys VALUES(?,?,?,?) ON CONFLICT(room,account)
          DO UPDATE SET wrapped=excluded.wrapped,updated=excluded.updated`)
          .run(room,member.owner,wrapped,Date.now());
      }catch(err){console.error('Не удалось выдать ключ комнаты:',err.message);}
    }
    granted.set(room,signature);
  }
  // Проверяем, что присланный ключ действительно открывает уже сохранённый
  // шифротекст. Иначе любой участник мог бы прислать случайный ключ и
  // заставить сервер расшифровывать данные чужим ключом.
  function keyWorks(room,key){
    const row=byId(room);
    if(row){
      let state;
      try{state=JSON.parse(row.state);}catch{state=null;}
      if(state&&stateHasCiphertext(state)){
        try{decryptState(state,key);return true;}catch{return false;}
      }
    }
    const sample=db.prepare(`SELECT text FROM messages WHERE scope='room' AND game=? AND text LIKE 'fh1:%' LIMIT 1`).get(room)?.text
      ||db.prepare(`SELECT text FROM room_orders WHERE room=? AND text LIKE 'fh1:%' LIMIT 1`).get(room)?.text;
    if(!sample)return true;
    try{decryptText(key,sample);return true;}catch{return false;}
  }
  function applyKey(room,key,owner){
    if(!isKey(key))return false;
    if(owner!==undefined&&seatOf(room,owner)===undefined)return false;
    const known=keyFor(room);
    if(known&&known!==key)return false;
    // Новый ключ для ещё не зашифрованной комнаты вправе ввести только хозяин.
    if(!known&&!keyedRoom(room)&&owner!==undefined&&seatOf(room,owner)!==0)return false;
    if(!keyWorks(room,key))return false;
    rememberKey(room,key);
    grantKey(room,key);
    return true;
  }
  function readState(row){
    const state=JSON.parse(row.state);
    return decryptState(state,keyFor(row.id));
  }
  // Переносит накопленный открытый текст комнаты под её ключ: состояние,
  // переписку и очередь приказов. Вызывается, когда хозяин впервые включает
  // шифрование в уже существующей комнате со старыми записями.
  function sealRoom(room,key){
    const row=byId(room);
    // Без хотя бы одной завёрнутой копии ключ после перезапуска не восстановить,
    // поэтому не шифруем данные, пока ключ некуда сохранить.
    if(!row||!keyedRoom(room))return;
    const stored=encryptState(structuredClone(readState(row)),key);
    db.prepare('UPDATE rooms SET state=?, revision=revision+1 WHERE id=? AND revision=?')
      .run(JSON.stringify(stored),room,row.revision);
    for(const item of db.prepare(`SELECT id,text FROM messages WHERE scope='room' AND game=?`).all(room))
      db.prepare('UPDATE messages SET text=? WHERE id=?').run(encryptText(key,item.text),item.id);
    for(const item of db.prepare('SELECT id,text FROM room_orders WHERE room=?').all(room))
      db.prepare('UPDATE room_orders SET text=? WHERE id=?').run(encryptText(key,item.text),item.id);
  }
  function cleanChats(room){
    const cutoff=Date.now()-130000;
    for(const [id,entry] of pendingChats)if(entry.room===room&&entry.at<cutoff)pendingChats.delete(id);
  }
  function emitChat(entry,force=false){
    if(!force&&entry.last&&Date.now()-entry.last<5000)return;
    entry.last=Date.now();
    events?.emit('ai',{room:entry.room,request:entry.request});
  }
  function cleanAdvisors(room){
    const cutoff=Date.now()-130000;
    for(const [id,entry] of pendingAdvisors)if(entry.room===room&&entry.at<cutoff)pendingAdvisors.delete(id);
  }
  function emitAdvisor(entry,force=false){
    if(!force&&entry.last&&Date.now()-entry.last<5000)return;
    entry.last=Date.now();
    events?.emit('ai',{room:entry.room,request:entry.request});
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const byId = id => db.prepare('SELECT * FROM rooms WHERE id=?').get(id);
  const seatOf = (id, owner) => db.prepare('SELECT seat FROM room_players WHERE room=? AND owner=?').get(id,owner)?.seat;
  const ownerOf = (id, seat) => db.prepare('SELECT owner FROM room_players WHERE room=? AND seat=?').get(id,seat)?.owner;
  function hostOnline(id){
    const owner=ownerOf(id,0);
    return Boolean(owner&&presence.get(id)?.get(owner)?.ready);
  }
  function setPresence(room,owner,online,ready=false){
    const seat=seatOf(room,owner);
    if(seat===undefined)return;
    const wasHostOnline=hostOnline(room);
    let owners=presence.get(room);
    if(!owners)presence.set(room,owners=new Map());
    const entry=owners.get(owner)||{count:0,ready:0};
    if(online){
      entry.count++;
      if(ready)entry.ready++;
    }else{
      entry.count=Math.max(0,entry.count-1);
      if(ready)entry.ready=Math.max(0,entry.ready-1);
    }
    if(entry.count||entry.ready)owners.set(owner,entry);
    else owners.delete(owner);
    if(!owners.size)presence.delete(room);
    if(seat===0){
      events?.emit('room',room);
      if(hostOnline(room)){
        // При переподключении хозяина повторяем запрос, который мог потеряться.
        if(!wasHostOnline)for(const [batch,entry] of pendingBatches)if(entry.room===room)pendingBatches.delete(batch);
        processBatch(room);
        cleanChats(room);
        for(const entry of pendingChats.values())if(entry.room===room)emitChat(entry);
        cleanAdvisors(room);
        for(const entry of pendingAdvisors.values())if(entry.room===room)emitAdvisor(entry);
      }else for(const [batch,entry] of pendingBatches)if(entry.room===room)pendingBatches.delete(batch);
    }
  }
  function cleanAiCalls(room){
    db.prepare('DELETE FROM room_ai WHERE room=? AND completed=0 AND created<?').run(room,Date.now()-120000);
  }
  function aiStats(room,state,seat){
    cleanAiCalls(room);
    const round=state.round??0;
    return {
      used:db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(room).n,
      sent:Boolean(db.prepare('SELECT 1 FROM room_orders WHERE room=? AND round=? AND seat=?').get(room,round,seat)),
      mine:db.prepare('SELECT COUNT(*) AS n FROM room_orders WHERE room=? AND round=? AND seat=?').get(room,round,seat).n,
      queued:db.prepare('SELECT COUNT(*) AS n FROM room_orders WHERE room=? AND round=?').get(room,round).n
    };
  }
  function view(row, seat) {
    const state=readState(row);
    delete state.providerVersion;
    delete state.provider;
    delete state.sponsor;
    delete state.sponsorReady;
    const skipping=Boolean(state.batch);
    delete state.batch;
    const stats=state.billing==='host'?aiStats(row.id,state,seat):{used:0,sent:false,mine:0,queued:0};
    return {...state, aiUsed:stats.used, aiSent:stats.sent, aiMine:stats.mine, aiQueued:stats.queued,
      skipping, hostOnline:state.billing==='host'&&hostOnline(row.id),
      id: row.id, revision: row.revision, seat, invite: row.invite};
  }
  function update(row, state, seat, {raw=false}={}) {
    delete state.providerVersion;
    delete state.provider;
    delete state.sponsor;
    delete state.sponsorReady;
    const key=keyFor(row.id);
    if(!key&&keyedRoom(row.id)&&!raw)throw fail(423,'Разблокируйте ключ комнаты, чтобы сохранить ход.');
    const seal=Boolean(key)&&keyedRoom(row.id);
    const stored=seal?encryptState(structuredClone(state),key):state;
    const changes = db.prepare('UPDATE rooms SET state=?, revision=revision+1 WHERE id=? AND revision=?')
      .run(JSON.stringify(stored), row.id, row.revision).changes;
    if (!changes) throw fail(409,'Комната уже обновлена. Проверьте очередь хода.');
    const round=Number.isInteger(state.round)?state.round:0;
    // Keep orders of the current round: they may still be waiting for the
    // host's AI reply. Only older rounds are stale.
    db.prepare('DELETE FROM room_orders WHERE room=? AND round<?').run(row.id,round);
    // raw: у вызывающего ещё нет ключа, поэтому состояние не расшифровываем,
    // а лишь добавляем участника к уже зашифрованным полям.
    const next=raw?{id:row.id,seat,revision:row.revision+1,joined:true}:view(byId(row.id), seat);
    events?.emit('room', row.id);
    return next;
  }
  function addPlayer(state, body) {
    const name = requireName(body.name);
    const game = newGame({year:state.startYear,nation:body.nation,difficulty:state.difficulty},catalog);
    if (!gameWorld(state,catalog).nations.includes(game.nation)) throw fail(400,'Выберите державу стартового года.');
    if (state.players.some(p=>p.nation===game.nation)) throw fail(409,'Эта держава уже занята.');
    state.players.push({name,nation:game.nation,treasury:game.treasury,stability:game.stability,
      influence:game.influence,relations:[],members:[],annexedRegions:[]});
  }
  function activePlayer(state,index){
    const player=state.players[index];
    return Boolean(player&&!player.left&&!player.pendingNation);
  }
  function advanceActive(state,from){
    const count=state.players.length;
    let wrapped=false;
    for(let step=1;step<=count;step++){
      if(from+step>=count)wrapped=true;
      const seat=(from+step)%count;
      if(activePlayer(state,seat))return {seat,wrapped};
    }
    return {seat:-1,wrapped:true};
  }
  function pendingOrders(room,round){
    return db.prepare('SELECT COUNT(*) AS n FROM room_orders WHERE room=? AND round=?').get(room,round).n;
  }
  function pendingSeat(state,room,from){
    const count=state.players.length;
    for(let step=1;step<=count;step++){
      const seat=(from+step)%count;
      if(!activePlayer(state,seat))continue;
      const n=db.prepare('SELECT COUNT(*) AS n FROM room_orders WHERE room=? AND round=? AND seat=?').get(room,state.round,seat).n;
      if(n)return seat;
    }
    return -1;
  }
  function skipRound(state,next){
    state.year=next.year;state.date=next.date;state.round++;delete state.batch;
  }
  function advanceClock(state){
    state.date=advanceDate(state.date,state.interval);
    state.year=gameDateYear(state.date);
    state.round++;delete state.batch;
  }
  function requireAccount(owner){
    if(!owner.startsWith('account:'))throw fail(401,'Для новой сетевой игры войдите в аккаунт.');
  }
  function positionFor(row,state,seat){
    const player=state.players[seat];
    return {...player,id:row.id,objective:state.objective,date:state.date,year:state.year,mapYear:state.mapYear,mapSource:state.mapSource,turn:state.round,history:[]};
  }
  function chatGame(state,seat){
    const player=state.players[seat];
    return {nation:player.nation,date:state.date,year:state.year,briefing:state.briefing||'',
      relations:player.relations||[],members:player.members||[],history:(state.history||[]).slice(-4)};
  }
  function advisorGame(state,seat){
    const player=state.players[seat];
    return {nation:player.nation,date:state.date,year:state.year,briefing:state.briefing||'',objective:state.objective,
      treasury:player.treasury,stability:player.stability,influence:player.influence,
      relations:player.relations||[],members:player.members||[],annexedRegions:player.annexedRegions||[],
      roads:player.roads||0,academies:player.academies||0,
      history:(state.history||[]).filter(entry=>entry.nation===player.nation).slice(-5),
      news:(state.news||[]).filter(item=>item.nation===player.nation).slice(-5)};
  }
  function applyOrder(row,state,seat,text,ai,body=null){
    const player=state.players[seat];
    const position=positionFor(row,state,seat);
    const order=ai||body;
    const orders=order.action==='plan'?order.orders:[order];
    if(!Array.isArray(orders)||orders.length>6||orders.some(item=>!item||typeof item!=='object'))throw fail(400,'Некорректный план хода.');
    for(const item of orders){
      const action=normalizeAction(item.action);
      const target=typeof item.target==='string'?item.target.trim():'';
      const region=typeof item.region==='string'?item.region.trim():'';
      if(action==='skip')throw fail(400,'Пропуск времени оформляется ИИ-приказом.');
      if(action==='annex'){
        // Resolve through the same code the game uses: the raw string may be a
        // trimmed name, a region or a nation resolved from a region name.
        let found;
        try{found=annexTarget(position,target,region,catalog);}
        catch(err){throw fail(400,err.message);}
        if(state.players.some(p=>p!==player&&(p.members||[]).includes(found.source)))
          throw fail(409,'Эта держава уже аннексирована.');
      }else{
        const occupied=state.players.some(p=>(p.members||[]).includes(target));
        if(['unite','diplomacy'].includes(action)&&occupied)throw fail(409,'Эта территория уже входит в союз.');
        if(action==='unite'&&state.players.some(p=>p.nation===target))throw fail(400,'Державы игроков сохраняют независимость.');
      }
    }
    const excluded=state.players.flatMap(p=>[p.nation,...p.members]);
    const clean=orders.map(({action,target,text,region})=>({action:normalizeAction(action),target,text,region}));
    const beforeMembers=new Set(player.members||[]);
    const next=playTurn(position,{action:order.action,target:order.target,region:order.region,text,orders:clean,news:order.news,narrative:order.narrative,interval:state.interval,expectedTurn:state.round},catalog,excluded);
    for(const field of ['treasury','influence','stability','relations','members','annexedRegions','roads','academies','invitation','achieved'])player[field]=next[field];
    for(const nation of next.members||[]){
      if(beforeMembers.has(nation))continue;
      const victim=state.players.find(p=>p!==player&&p.nation===nation&&!p.left&&!p.pendingNation);
      if(!victim)continue;
      // The player's country is gone: the seat waits for a new nation or leaves.
      victim.pendingNation=true;
      victim.relations=[];victim.members=[];victim.annexedRegions=[];
      db.prepare('DELETE FROM room_orders WHERE room=? AND seat=?').run(row.id,state.players.indexOf(victim));
      state.news=[...(state.news||[]),{turn:state.round,date:state.date,nation:victim.nation,
        text:'Держава «'+nationName(victim.nation)+'» перешла под чужую власть. Игрок выбирает свободную страну или покидает игру.'}];
    }
    for(const item of orders)if(normalizeAction(item.action)==='diplomacy'){
      const target=typeof item.target==='string'?item.target.trim():'';
      const partner=state.players.find(p=>p.nation===target);
      if(partner){
        const value=next.relations.find(r=>r.nation===partner.nation)?.value;
        if(value!==undefined)partner.relations=partner.relations.filter(r=>r.nation!==player.nation).concat({nation:player.nation,value});
      }
    }
    const turn=advanceActive(state,seat);
    // The round date must not move while somebody still has an unexecuted
    // order: keep the clock and the round until the queue is empty.
    const pending=pendingOrders(row.id,state.round);
    const completesRound=turn.wrapped&&pending===0;
    const eventDate=completesRound?next.date:state.date;
    const eventYear=completesRound?next.year:state.year;
    const event=next.history[0];
    if(ai)event.text=(ai.narrative?ai.narrative+' ':'')+event.text;
    state.history.push(...next.history.map(e=>({...e,nation:player.nation,date:eventDate,year:eventYear})));
    state.news=[...(state.news||[]),...next.news.map(item=>({...item,date:eventDate}))].slice(-60);
    if(turn.wrapped&&pending>0){
      const nextSeat=pendingSeat(state,row.id,seat);
      state.active=nextSeat>=0?nextSeat:turn.seat;
    }else{
      state.active=turn.seat;
      if(turn.wrapped)skipRound(state,next);
    }
    return update(row,state,seat);
  }
  function processBatch(room){
    const row=byId(room);
    if(!row)return;
    let state;
    try{state=readState(row);}
    catch{return;}
    if(state.billing!=='host'||state.phase!=='playing'||!state.batch||!hostOnline(room))return;
    if(state.active<0||!activePlayer(state,state.active))return;
    if(state.batch.round!==state.round){
      state.batch=null;
      try{update(row,state,0);}catch{events?.emit('room',room);}
      return;
    }
    const orders=db.prepare('SELECT * FROM room_orders WHERE room=? AND round=? AND seat=? ORDER BY created,rowid')
      .all(room,state.round,state.active);
    if(!orders.length){
      applyOrder(row,state,state.active,'',null,{action:'wait'});
      processBatch(room);
      return;
    }
    const batchId=orders.find(order=>order.batch)?.batch||randomUUID();
    if(orders.some(order=>!order.batch))db.prepare('UPDATE room_orders SET batch=? WHERE room=? AND round=? AND seat=?')
      .run(batchId,room,state.round,state.active);
    const pending=pendingBatches.get(batchId);
    if(pending&&Date.now()-pending.at<130000)return;
    let texts;
    try{texts=orders.map(order=>decryptText(keyFor(room),order.text));}
    catch{return;}
    pendingBatches.set(batchId,{room,at:Date.now()});
    events?.emit('ai',{room,request:{id:batchId,round:state.round,revision:row.revision,seat:state.active,
      orders:texts,game:{...positionFor(row,state,state.active),history:[]}}});
  }
  function abortBatch(room,batchId){
    pendingBatches.delete(batchId);
    db.prepare('UPDATE room_orders SET batch=NULL WHERE room=? AND batch=?').run(room,batchId);
    const fresh=byId(room);
    if(!fresh){events?.emit('room',room);return;}
    try{
      const state=readState(fresh);
      state.batch=null;
      update(fresh,state,0);
    }catch{events?.emit('room',room);}
  }
  function available(owner,input,random=false){
    requireAccount(owner);
    const f=matchFilter(input);
    return db.prepare(`SELECT r.id,r.invite,json_extract(state,'$.startYear') AS year,json_extract(state,'$.title') AS title,
        json_extract(state,'$.billing') AS billing,json_extract(state,'$.capacity') AS capacity,
        json_array_length(state,'$.players') AS players,json_extract(state,'$.players[0].name') AS host
      FROM rooms r WHERE json_extract(state,'$.visibility')='public' AND json_extract(state,'$.phase')='lobby'
      AND NOT EXISTS(SELECT 1 FROM room_players p WHERE p.room=r.id AND p.owner=?)
      AND year BETWEEN ? AND ? AND (?='any' OR billing=?) AND capacity-players>=?
      ORDER BY ${random?'random()':'r.rowid DESC'} LIMIT ${random?1:60}`).all(owner,f.minYear||-999999,f.maxYear||999999,f.billing,f.billing,f.seats);
  }
  function join(row,state,owner,body,key){
    if(state.requiresAccount||state.visibility==='public'||state.billing==='host')requireAccount(owner);
    const existing=seatOf(row.id,owner);
    if(existing!==undefined)return view(row,existing);
    if(state.phase!=='lobby'||state.players.length>=(state.capacity??Infinity))throw fail(409,'Подбор завершён или места заняты.');
    const keyed=keyedRoom(row.id);
    // Гость может войти и без ключа: сервер выдаст ему завёрнутую копию, а
    // состояние комнаты он получит уже после разблокировки сейфа.
    if(keyed&&key&&!applyKey(row.id,key))
      throw fail(423,'Ключ комнаты не подходит. Разблокируйте сейф под этим аккаунтом.');
    const seat=state.players.length;
    addPlayer(state,body);
    db.prepare('INSERT INTO room_players VALUES (?,?,?)').run(row.id,owner,seat);
    if(key)applyKey(row.id,key,owner);
    return update(row,state,seat,{raw:keyed&&!key});
  }
  async function rooms({id, operation, method, owner, body, since, params, key}) {
    if(key&&!isKey(key))throw fail(400,'Некорректный ключ комнаты.');
    if(id==='discover' && !operation && method==='GET')return available(owner,Object.fromEntries(params));
    if(id==='match' && !operation && method==='POST')return transaction(()=>{
      requireAccount(owner);
      if(typeof body.requestId!=='string'||!/^[a-f0-9-]{36}$/.test(body.requestId))throw fail(400,'Некорректный идентификатор поиска.');
      const prev=db.prepare('SELECT room FROM match_requests WHERE owner=? AND request=?').get(owner,body.requestId);
      if(prev)return view(byId(prev.room),seatOf(prev.room,owner));
      const [target]=available(owner,body.filters,true);
      if(!target)throw fail(404,'Пока нет свободных комнат по этим фильтрам.');
      const row=byId(target.id),state=JSON.parse(row.state);
      const nations=gameWorld(state,catalog).nations.filter(n=>!state.players.some(p=>p.nation===n));
      if(!nations.length)throw fail(409,'Свободных держав нет.');
      const result=join(row,state,owner,{name:accounts.profile(owner).username,nation:nations[randomInt(nations.length)]},key);
      db.prepare('INSERT INTO match_requests VALUES(?,?,?)').run(owner,body.requestId,row.id);
      return result;
    });
    if (!id && method === 'GET') {
      return db.prepare(`SELECT r.id,r.state,p.seat FROM rooms r JOIN room_players p ON p.room=r.id
        WHERE p.owner=? ORDER BY r.rowid DESC`).all(owner).map(row=>{
        const s=JSON.parse(row.state);
        return {id:row.id,title:s.title,year:s.year,phase:s.phase,nation:s.players[row.seat].nation,count:s.players.length,seat:row.seat};
      });
    }
    if (!id && method === 'POST') return transaction(()=>{
      if(body.id!==undefined && (typeof body.id!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id))) throw fail(400,'Некорректный идентификатор.');
      const id=body.id || randomUUID();
      const existing=byId(id);
      if(existing){
        if(seatOf(id,owner)!==0)throw fail(409,'Идентификатор занят.');
        if(key&&!applyKey(id,key,owner))
          throw fail(423,'Ключ комнаты не подходит. Разблокируйте сейф под этим аккаунтом.');
        return view(existing,0);
      }
      const game = newGame(body,catalog);
      const visibility=body.visibility??'private',billing=body.billing??'free',capacity=body.capacity??6;
      if(!['private','public'].includes(visibility)||!['host','free'].includes(billing)||!Number.isInteger(capacity)||capacity<2||capacity>16)throw fail(400,'Проверьте параметры комнаты.');
      requireAccount(owner);
      if(gameWorld(game,catalog).nations.length<2)throw fail(400,'В этом году недостаточно держав для комнаты.');
      const aiLimit=billing==='host'?body.aiLimit:0;
      if(billing==='host'&&(!Number.isInteger(aiLimit)||aiLimit<1||aiLimit>1000))throw fail(400,'Задайте лимит ИИ хозяина от 1 до 1000 запросов.');
      const interval=body.interval??'year';
      if(!Object.hasOwn(intervals,interval))throw fail(400,'Выберите длительность раунда.');
      const state = {title:game.title,briefing:game.briefing,difficulty:game.difficulty,objective:game.objective,interval,date:game.date,requiresAccount:true,visibility,billing,capacity:Math.min(capacity,gameWorld(game,catalog).nations.length),aiLimit,year:game.year,startYear:game.year,mapYear:game.mapYear,mapSource:game.mapSource,
        phase:'lobby',round:0,active:0,players:[],history:[]};
      addPlayer(state, body);
      const invite=randomBytes(9).toString('hex');
      db.prepare('INSERT INTO rooms VALUES (?,?,0,?)').run(id,invite,JSON.stringify(state));
      db.prepare('INSERT INTO room_players VALUES (?,?,0)').run(id,owner);
      applyKey(id,key);
      if(key)sealRoom(id,key);
      return view(byId(id),0);
    });
    if (['join','preview'].includes(id) && method==='POST' && !operation) return transaction(()=>{
      if (typeof body.invite!=='string') throw fail(400,'Введите код комнаты.');
      const row=db.prepare('SELECT * FROM rooms WHERE invite=?').get(body.invite.trim().toLowerCase());
      if (!row) throw fail(404,'Приглашение не найдено.');
      const state=JSON.parse(row.state), existing=seatOf(row.id,owner);
      if (id==='preview') return {requiresAccount:state.requiresAccount,id:row.id,phase:state.phase,startYear:state.startYear,mapYear:state.mapYear,mapSource:state.mapSource,
        nations:state.players.map(p=>p.nation),joined:existing!==undefined};
      return join(row,state,owner,body,key);
    });
    if (!operation && method==='DELETE') {
      const row=byId(id);
      if(!row)return {ok:true,id};
      if(seatOf(id,owner)!==0)throw fail(403,'Удалить комнату может только её создатель.');
      transaction(()=>{
        db.prepare('DELETE FROM rooms WHERE id=?').run(id);
        db.prepare('DELETE FROM room_players WHERE room=?').run(id);
        db.prepare('DELETE FROM match_requests WHERE room=?').run(id);
        db.prepare('DELETE FROM room_ai WHERE room=?').run(id);
        db.prepare('DELETE FROM room_orders WHERE room=?').run(id);
        db.prepare('DELETE FROM room_keys WHERE room=?').run(id);
        messages.remove('room',id);
      });
      presence.delete(id);
      roomKeys.delete(id);
      granted.delete(id);
      for(const [batch,entry] of pendingBatches)if(entry.room===id)pendingBatches.delete(batch);
      for(const [chat,entry] of pendingChats)if(entry.room===id)pendingChats.delete(chat);
      for(const [advisor,entry] of pendingAdvisors)if(entry.room===id)pendingAdvisors.delete(advisor);
      events?.emit('deleted',id);
      return {ok:true,id};
    }
    const seat=seatOf(id,owner);
    if (seat===undefined) throw fail(404,'Комната не найдена.');
    const row=byId(id);
    if(key&&!applyKey(id,key,owner))
      throw fail(423,'Ключ комнаты не подходит. Разблокируйте сейф под этим аккаунтом.');
    if(!key&&operation!=='keys'&&keyedRoom(id))
      throw fail(423,'Разблокируйте ключ комнаты, чтобы читать переписку и ходы.');
    if(operation==='keys'){
      if(method==='GET'){
        const grant=db.prepare('SELECT wrapped FROM room_keys WHERE room=? AND account=?').get(id,owner);
        if(!grant&&keyedRoom(id))events?.emit('room',id);
        return {wrapped:grant?.wrapped||null,enabled:keyedRoom(id)};
      }
      if(method==='POST'){
        if(seat!==0)throw fail(403,'Ключ комнаты может обновить только хозяин.');
        if(!key)throw fail(423,'Разблокируйте ключ комнаты, чтобы включить шифрование.');
        applyKey(id,key,owner);
        sealRoom(id,key);
        events?.emit('room',id);
        return {ok:true};
      }
      throw fail(405,'Метод не поддерживается.');
    }
    if (method==='GET' && !operation) return String(row.revision)===since ? {revision:row.revision} : view(row,seat);
    if(operation==='chat' && ['GET','POST'].includes(method)){
      const state=readState(row),sender=state.players[seat].nation,partner=params.get('partner');
      const chatKey=keyFor(id)||'';
      if(keyedRoom(id)&&!chatKey)throw fail(423,'Разблокируйте ключ комнаты, чтобы прочитать переписку.');
      const list=()=>messages.list('room',id,sender,partner)
        .map(entry=>({...entry,text:decryptText(chatKey,entry.text)}));
      const seal=text=>encryptText(chatKey,text);
      const playerPartner=state.players.some(p=>p.nation===partner);
      const occupied=state.players.some(p=>p.nation===partner||(p.members||[]).includes(partner));
      const aiPartner=!occupied&&gameWorld(state,catalog).nations.includes(partner);
      if(sender===partner||(!playerPartner&&!aiPartner))throw fail(400,'Выберите участника комнаты или независимую ИИ-державу.');
      if(method==='POST'){
        const text=messageText(body.text);
        if(playerPartner){
          messages.append('room',id,sender,partner,seal(text));
        }else if(state.billing==='host'&&seat!==0){
          // Host billing: the host's browser answers with its own key, so the
          // non-host player chats at the host's expense without seeing the key.
          const limit=state.aiLimit??12;
          const used=db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(id).n;
          if(used>=limit)throw fail(409,'Лимит ИИ хозяина исчерпан.');
          cleanChats(id);
          if([...pendingChats.values()].filter(entry=>entry.room===id).length>=8)
            throw fail(429,'Хозяин ещё не ответил на предыдущие сообщения.');
          messages.append('room',id,sender,partner,seal(text));
          const request={id:randomUUID(),kind:'chat',revision:row.revision,sender,partner,text,
            transcript:list().map(entry=>({sender:entry.sender,text:entry.text})),
            game:chatGame(state,seat)};
          const entry={room:id,request,at:Date.now(),last:0};
          pendingChats.set(request.id,entry);
          emitChat(entry,true);
        }else{
          let cfg=null;
          if(body.provider!==undefined)cfg=providerConfig(body.provider);
          const reply=await envoyReply(chatGame(state,seat),partner,text,list(),cfg);
          messages.append('room',id,sender,partner,seal(text),seal(reply));
        }
        events?.emit('chat', id);
      }
      return list();
    }
    if(operation==='advisor' && ['GET','POST'].includes(method)){
      const state=readState(row),sender=state.players[seat].nation;
      const chatKey=keyFor(id)||'';
      if(keyedRoom(id)&&!chatKey)throw fail(423,'Разблокируйте ключ комнаты, чтобы прочитать переписку.');
      const list=()=>messages.list('room',id,sender,ADVISOR_PARTNER)
        .map(entry=>({...entry,text:decryptText(chatKey,entry.text)}));
      const seal=text=>encryptText(chatKey,text);
      if(method==='POST'){
        const text=messageText(body.text);
        if(state.billing==='host'&&seat!==0){
          const limit=state.aiLimit??12;
          const used=db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(id).n;
          if(used>=limit)throw fail(409,'Лимит ИИ хозяина исчерпан.');
          cleanAdvisors(id);
          if([...pendingAdvisors.values()].filter(entry=>entry.room===id).length>=8)
            throw fail(429,'Хозяин ещё не ответил на предыдущие вопросы.');
          messages.append('room',id,sender,ADVISOR_PARTNER,seal(text));
          const request={id:randomUUID(),kind:'advisor',revision:row.revision,sender,text,
            transcript:list().map(entry=>({sender:entry.sender,text:entry.text})),
            game:advisorGame(state,seat)};
          const entry={room:id,request,at:Date.now(),last:0};
          pendingAdvisors.set(request.id,entry);
          emitAdvisor(entry,true);
        }else{
          let cfg=null;
          if(body.provider!==undefined)cfg=providerConfig(body.provider);
          const reply=await advisorReply(advisorGame(state,seat),text,list(),cfg);
          messages.append('room',id,sender,ADVISOR_PARTNER,seal(text),seal(reply));
        }
        events?.emit('chat', id);
      }
      return list();
    }
    if(operation==='ai'){
      if(method!=='POST')throw fail(405,'Метод не поддерживается.');
      if(seat!==0)throw fail(403,'ИИ-ответ может отправить только хозяин комнаты.');
      if(typeof body.request!=='string')throw fail(400,'Не указан ИИ-запрос.');
      const batchId=body.request;
      let singleId=null;
      let batchOrders=db.prepare('SELECT * FROM room_orders WHERE room=? AND batch=? ORDER BY created,rowid').all(id,batchId);
      if(!batchOrders.length){
        const single=db.prepare('SELECT * FROM room_orders WHERE id=? AND room=?').get(batchId,id);
        if(!single)throw fail(409,'ИИ-запрос уже неактуален.');
        batchOrders=[single];
        singleId=single.id;
      }
      const order=batchOrders[0];
      if(batchOrders.some(item=>item.round!==order.round||item.seat!==order.seat)){
        abortBatch(id,batchId);
        throw fail(409,'ИИ-запрос относится к разным ходам.');
      }
      if(body.revision!==row.revision){
        abortBatch(id,batchId);
        throw fail(409,'Очередь хода изменилась. ИИ-ответ отклонён.');
      }
      const state=readState(row);
      if(state.phase!=='playing'||state.round!==order.round||state.active!==order.seat){
        abortBatch(id,batchId);
        throw fail(409,'Ход уже изменился. ИИ-ответ отклонён.');
      }
      if(body.error){
        abortBatch(id,batchId);
        throw fail(409,(typeof body.error==='string'?body.error:'Хозяин не смог выполнить ИИ-запрос.').slice(0,300));
      }
      const limit=state.aiLimit??12;
      const used=db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(id).n;
      if(used>=limit){
        abortBatch(id,batchId);
        throw fail(409,'Лимит ИИ хозяина исчерпан.');
      }
      try{
        transaction(()=>{
          const usedNow=db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(id).n;
          if(usedNow>=limit)throw fail(409,'Лимит ИИ хозяина исчерпан.');
          db.prepare('INSERT OR REPLACE INTO room_ai(room,revision,created,completed) VALUES(?,?,?,1)').run(id,row.revision,order.created);
          // Delete the batch before applying it so the round-completion check
          // sees only orders that are still waiting. A throw rolls the
          // transaction back and keeps the order queued.
          if(singleId)db.prepare('DELETE FROM room_orders WHERE id=?').run(singleId);
          else db.prepare('DELETE FROM room_orders WHERE room=? AND batch=?').run(id,batchId);
          applyOrder(row,state,order.seat,batchOrders.map(item=>decryptText(keyFor(id),item.text)).join('\n'),body.action);
        });
      }catch(err){
        abortBatch(id,batchId);
        throw err;
      }
      pendingBatches.delete(batchId);
      processBatch(id);
      return {ok:true};
    }
    if (method!=='POST') throw fail(405,'Метод не поддерживается.');
    if (operation!=='chat-ai' && operation!=='advisor-ai' && row.revision!==body.revision) throw fail(409,'Комната уже обновлена. Проверьте очередь хода.');
    const state=readState(row);
    if (operation==='start') {
      if (seat!==0) throw fail(403,'Игру начинает создатель комнаты.');
      if (state.phase!=='lobby' || state.players.length<2) throw fail(409,'Для старта нужны два игрока в лобби.');
      state.phase='playing';
      return update(row,state,seat);
    }
    if (operation==='respawn') {
      const player=state.players[seat];
      if(!player.pendingNation)throw fail(409,'Сейчас не нужно выбирать державу.');
      const nation=typeof body.nation==='string'?body.nation.trim():'';
      const used=state.players.filter(p=>p!==player).flatMap(p=>[p.nation,...(p.members||[])]);
      if(!nation||used.includes(nation)||!gameWorld(state,catalog).nations.includes(nation))
        throw fail(400,'Выберите свободную державу этого года.');
      const fresh=newGame({year:state.startYear,nation,difficulty:state.difficulty},catalog);
      player.nation=nation;
      player.treasury=fresh.treasury;player.stability=fresh.stability;player.influence=fresh.influence;
      player.relations=[];player.members=[];player.annexedRegions=[];
      player.pendingNation=false;
      delete player.roads;delete player.academies;delete player.invitation;delete player.achieved;
      db.prepare('DELETE FROM room_orders WHERE room=? AND seat=?').run(id,seat);
      if(state.active<0)state.active=seat;
      state.news=[...(state.news||[]),{turn:state.round,date:state.date,nation,
        text:'Игрок '+player.name+' продолжает игру за державу «'+nationName(nation)+'».'}];
      const result=update(row,state,seat);
      if(state.batch)processBatch(id);
      return result;
    }
    if (operation==='leave') {
      const player=state.players[seat];
      if(player.left)return view(row,seat);
      if(seat===0)throw fail(403,'Создатель комнаты может удалить её вместо выхода.');
      player.left=true;player.pendingNation=false;
      db.prepare('DELETE FROM room_orders WHERE room=? AND seat=?').run(id,seat);
      state.news=[...(state.news||[]),{turn:state.round,date:state.date,nation:player.nation,
        text:'Игрок '+player.name+' покинул игру.'}];
      if(state.active===seat){
        const turn=advanceActive(state,seat);
        state.active=turn.seat;
        if(turn.wrapped)advanceClock(state);
      }
      const result=update(row,state,seat);
      if(state.batch)processBatch(id);
      return result;
    }
    if (operation==='skip') {
      if (seat!==0) throw fail(403,'Пропуск времени запускает хозяин комнаты.');
      if (state.phase!=='playing') throw fail(409,'Игра ещё не началась.');
      if (state.billing!=='host') throw fail(400,'Пропуск времени хозяином доступен только в host-комнате.');
      if (state.players[0].pendingNation||state.players[0].left) throw fail(409,'Сначала выберите новую державу.');
      if (state.batch) throw fail(409,'Пропуск времени уже идёт.');
      if (!hostOnline(id)) throw fail(409,'Хозяин должен быть в сети с разблокированным ключом.');
      state.batch={round:state.round,started:Date.now()};
      update(row,state,seat);
      processBatch(id);
      return view(byId(id),seat);
    }
    if (operation==='chat-ai') {
      if (method!=='POST') throw fail(405,'Метод не поддерживается.');
      if (seat!==0) throw fail(403,'Ответ за ИИ-державу отправляет хозяин комнаты.');
      cleanChats(id);
      const request=typeof body.request==='string'?body.request:'';
      const entry=pendingChats.get(request);
      if(!entry||entry.room!==id)throw fail(409,'Этот запрос уже обработан или устарел.');
      pendingChats.delete(request);
      if(typeof body.error==='string'&&body.error.trim()){
        events?.emit('chat',id);
        return {ok:true};
      }
      const reply=typeof body.reply==='string'?body.reply.trim().slice(0,2000):'';
      if(!reply)throw fail(400,'Пустой ответ ИИ.');
      messages.append('room',id,entry.request.partner,entry.request.sender,encryptText(keyFor(id),reply));
      db.prepare('INSERT OR REPLACE INTO room_ai(room,revision,created,completed) VALUES(?,?,?,1)')
        .run(id,-Date.now()*1000-randomInt(0,1000),Date.now());
      events?.emit('chat',id);
      return {ok:true};
    }
    if (operation==='advisor-ai') {
      if (method!=='POST') throw fail(405,'Метод не поддерживается.');
      if (seat!==0) throw fail(403,'Ответ ИИ-советника отправляет хозяин комнаты.');
      cleanAdvisors(id);
      const request=typeof body.request==='string'?body.request:'';
      const entry=pendingAdvisors.get(request);
      if(!entry||entry.room!==id)throw fail(409,'Этот запрос уже обработан или устарел.');
      pendingAdvisors.delete(request);
      if(typeof body.error==='string'&&body.error.trim()){
        events?.emit('chat',id);
        return {ok:true};
      }
      const reply=typeof body.reply==='string'?body.reply.trim().slice(0,2000):'';
      if(!reply)throw fail(400,'Пустой ответ ИИ.');
      messages.append('room',id,ADVISOR_PARTNER,entry.request.sender,encryptText(keyFor(id),reply));
      db.prepare('INSERT OR REPLACE INTO room_ai(room,revision,created,completed) VALUES(?,?,?,1)')
        .run(id,-Date.now()*1000-randomInt(0,1000),Date.now());
      events?.emit('chat',id);
      return {ok:true};
    }
    if (operation!=='turns') throw fail(404,'Маршрут не найден.');
    if (state.phase!=='playing') throw fail(409,'Игра ещё не началась.');
    const player=state.players[seat];
    if(player.left)throw fail(403,'Вы вышли из игры.');
    if(player.pendingNation)throw fail(409,'Сначала выберите новую державу.');
    if(state.billing==='host'){
      if(!['order','skip','annex'].includes(body.action))throw fail(400,'В комнате с ИИ хозяина доступны ИИ-приказы, пропуск времени и аннексия.');
      let text;
      if(body.action==='order'){
        if(typeof body.text!=='string'||!body.text.trim()||body.text.length>1000)throw fail(400,'Введите приказ до 1000 символов.');
        text=body.text.trim();
      }else if(body.action==='skip'){
        const interval=typeof body.interval==='string'?body.interval:state.interval;
        if(!Object.hasOwn(intervals,interval))throw fail(400,'Выберите интервал пропуска времени.');
        text='Пропустить время ('+interval+').';
      }else{
        const target=typeof body.target==='string'?body.target.trim():'';
        const region=typeof body.region==='string'?body.region.trim():'';
        if(!target&&!region)throw fail(400,'Укажите державу или регион для аннексии.');
        text='Аннексировать '+(region?'регион «'+region+'»':'державу «'+target+'»')+(region&&target?' державы «'+target+'»':'')+'.';
      }
      if(state.batch)throw fail(409,'Идёт пропуск времени. Новые приказы пока не принимаются.');
      if(keyedRoom(id)&&!keyFor(id))throw fail(423,'Разблокируйте ключ комнаты, чтобы сохранить приказ.');
      const limit=state.aiLimit??12;
      transaction(()=>{
        cleanAiCalls(id);
        const used=db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(id).n;
        if(used>=limit)throw fail(409,'Лимит ИИ хозяина исчерпан.');
        db.prepare('INSERT INTO room_orders(id,room,round,seat,text,created) VALUES(?,?,?,?,?,?)')
          .run(randomUUID(),id,state.round,seat,encryptText(keyFor(id),text),Date.now());
      });
      events?.emit('room',id);
      return {...view(byId(id),seat),queued:true};
    }
    if (state.active!==seat) throw fail(409,'Сейчас ход другого игрока.');
    const position={...player,id:row.id,objective:state.objective,date:state.date,year:state.year,mapYear:state.mapYear,mapSource:state.mapSource,turn:state.round,history:[]};
    let ai=null;
    if(body.action==='order'){
      if(state.billing==='free')throw fail(400,'Истолкуйте приказ своим ключом до отправки хода.');
      ai=await interpretOrder({...position,history:state.history},body,catalog);
    }
    return applyOrder(row,state,seat,body.text,ai,body);
  }
  rooms.events=events;
  rooms.presence=setPresence;
  rooms.grantKey=applyKey;
  rooms.keyed=keyedRoom;
  rooms.snapshot=(id,owner)=>{
    const seat=seatOf(id,owner),row=byId(id);
    if(seat===undefined||!row)throw fail(404,'Комната не найдена.');
    return view(row,seat);
  };
  return rooms;
}
