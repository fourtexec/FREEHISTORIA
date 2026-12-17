import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {generateContentKey} from '../shared/content.js';
import {ADVISOR_PARTNER} from '../shared/advisor.js';

function listen(server,t){
  server.listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections?.();server.close();});
  return once(server,'listening').then(()=>server.address().port);
}
async function startApi(t,dir,extraEnv={}){
  const env={...process.env,NODE_ENV:'test',API_PORT:'0',API_HOST:'127.0.0.1',DATA_DIR:dir,TURNSTILE_SITE_KEY:'',TURNSTILE_SECRET_KEY:'',...extraEnv};
  const child=spawn(process.execPath,['api/server.js'],{env,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null&&!child.signalCode){const done=once(child,'exit');child.kill();await done;}});
  const port=await new Promise((resolve,reject)=>{
    child.once('exit',code=>reject(Error('API exited '+code)));
    child.stdout.on('data',chunk=>{const match=/listening on port (\d+)/.exec(chunk);if(match)resolve(match[1]);});
  });
  const base='http://127.0.0.1:'+port;
  const db=new DatabaseSync(join(dir,'campaigns.sqlite'));
  t.after(()=>db.close());
  async function call(path,body,token,options={}){
    const headers={'Content-Type':'application/json'};
    if(token)headers.Authorization='Bearer '+token;
    if(options.key)headers['X-Content-Key']=options.key;
    const response=await fetch(base+'/v1/'+path,{
      method:options.method||(body?'POST':'GET'),headers,body:body?JSON.stringify(body):undefined
    });
    const text=await response.text();
    let data=text;
    try{data=JSON.parse(text);}catch{/* оставляем текст ошибки */}
    return {status:response.status,data};
  }
  async function account(username){
    const {data:challenge}=await call('auth/challenge');
    const answer='58302';
    db.prepare('UPDATE captcha SET digest=? WHERE id=?')
      .run(createHash('sha256').update(challenge.id+answer).digest('hex'),challenge.id);
    const result=await call('auth/register',{username,password:'integration-test-pass',captcha:{id:challenge.id,answer}});
    assert.equal(result.status,200,JSON.stringify(result.data));
    return result.data.token;
  }
  return {base,port,db,call,account};
}

test('personal advisor relay, server Ollama fallback and encrypted solo transcript',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fh-advisor-api-'));
  const calls=[];
  let markSlowStarted;
  const slowStarted=new Promise(resolve=>{markSlowStarted=resolve;});
  let releaseSlow;
  const slowRelease=new Promise(resolve=>{releaseSlow=resolve;});
  let slowHeld=false;
  let slowRequest=null;
  const provider=createServer(async (req,res)=>{
    let raw='';
    for await (const chunk of req)raw+=chunk;
    let body=null;
    try{body=JSON.parse(raw);}catch{/* оставляем null */}
    calls.push({auth:req.headers.authorization,body});
    if(raw.includes('медленный вопрос')&&!slowHeld){
      slowHeld=true;
      slowRequest=calls.length;
      markSlowStarted();
      await slowRelease;
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'Совет: укрепите торговлю.'}}]}));
  });
  const providerPort=await listen(provider,t);
  const providerUrl='http://127.0.0.1:'+providerPort+'/chat';
  const ollamaCalls=[];
  const ollama=createServer(async (req,res)=>{
    let raw='';
    for await (const chunk of req)raw+=chunk;
    ollamaCalls.push({url:req.url,body:JSON.parse(raw)});
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({message:{content:'Совет от серверной Ollama.'}}));
  });
  const ollamaPort=await listen(ollama,t);
  const {db,call,account}=await startApi(t,dir,{
    FREEHISTORIA_TEST_PRIVATE_RELAY:'1',
    OLLAMA_MODEL:'advisor-test-model',
    OLLAMA_URL:'http://127.0.0.1:'+ollamaPort
  });
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const host=await account('AdvisorHost');
  const cfg={type:'chat',model:'example',key:'personal-advisor-key',url:providerUrl};

  assert.equal((await call('me/advisor',{game:{nation:'Germany'},question:'Что делать?'})).status,401);
  assert.equal((await call('me/advisor',{game:{nation:'Germany'},question:'   '},host)).status,400);
  assert.equal((await call('me/advisor',{game:{nation:'Germany'},question:'Что делать?',provider:{type:'nope'}},host)).status,400);

  const personal=await call('me/advisor',{
    game:{nation:'Germany',year:2026,relations:[],history:[]},
    question:'Что построить?',
    transcript:[{sender:'Germany',text:'Привет, советник'},{sender:ADVISOR_PARTNER,text:'Слушаю.'}],
    provider:cfg
  },host);
  assert.equal(personal.status,200,JSON.stringify(personal.data));
  assert.equal(personal.data.reply,'Совет: укрепите торговлю.');
  assert.equal(calls.at(-1).auth,'Bearer personal-advisor-key');
  assert.ok(JSON.stringify(calls.at(-1).body).includes('Что построить?'));
  assert.ok(JSON.stringify(calls.at(-1).body).includes('Привет, советник'));
  assert.equal(JSON.stringify(personal.data).includes('personal-advisor-key'),false);

  const fallback=await call('me/advisor',{
    game:{nation:'Germany',year:2026,relations:[],history:[]},
    question:'Как укрепить стабильность?'
  },host);
  assert.equal(fallback.status,200,JSON.stringify(fallback.data));
  assert.equal(fallback.data.reply,'Совет от серверной Ollama.');
  assert.equal(ollamaCalls.at(-1).url,'/api/chat');
  assert.equal(ollamaCalls.at(-1).body.model,'advisor-test-model');
  assert.ok(JSON.stringify(ollamaCalls.at(-1).body.messages).includes('Как укрепить стабильность?'));

  const soloKey=generateContentKey();
  const solo=(await call('campaigns',{year:2026,nation:'Germany'},host,{key:soloKey})).data;
  const advisorPath='campaigns/'+solo.id+'/advisor';
  const initialTurn=await call('campaigns/'+solo.id+'/turns',{expectedTurn:0,action:'wait'},host,{key:soloKey});
  assert.equal(initialTurn.status,200,JSON.stringify(initialTurn.data));
  assert.equal((await call(advisorPath,{text:'Вопрос без ключа'},host)).status,423);
  const soloAnswer=await call(advisorPath,{text:'Что построить в первую очередь?',provider:{...cfg,key:'solo-advisor-key'}},host,{key:soloKey});
  assert.equal(soloAnswer.status,200,JSON.stringify(soloAnswer.data));
  assert.equal(soloAnswer.data.length,2);
  assert.equal(soloAnswer.data[0].sender,'Germany');
  assert.equal(soloAnswer.data[0].text,'Что построить в первую очередь?');
  assert.equal(soloAnswer.data[1].sender,ADVISOR_PARTNER);
  assert.equal(soloAnswer.data[1].text,'Совет: укрепите торговлю.');
  assert.equal(calls.at(-1).auth,'Bearer solo-advisor-key');

  const readBack=await call(advisorPath,undefined,host,{key:soloKey});
  assert.equal(readBack.status,200,JSON.stringify(readBack.data));
  assert.deepEqual(readBack.data,soloAnswer.data);
  const storedMessages=db.prepare("SELECT text FROM messages WHERE scope='solo' AND game=?").all(solo.id);
  assert.equal(storedMessages.length,2);
  assert.ok(storedMessages.every(row=>row.text.startsWith('fh1:')));
  assert.equal(storedMessages.some(row=>row.text.includes('Что построить в первую очередь?')),false);
  assert.equal(db.prepare('SELECT state FROM campaigns WHERE id=?').get(solo.id).state.includes('solo-advisor-key'),false);
  assert.equal((await call(advisorPath,undefined,host)).status,423);

  const slowQuestion=call(advisorPath,{text:'медленный вопрос',provider:{...cfg,key:'solo-advisor-key'}},host,{key:soloKey});
  await slowStarted;
  const turn=await call('campaigns/'+solo.id+'/turns',{expectedTurn:1,action:'wait'},host,{key:soloKey});
  assert.equal(turn.status,200,JSON.stringify(turn.data));
  releaseSlow();
  const conflict=await slowQuestion;
  assert.equal(conflict.status,409,JSON.stringify(conflict.data));
  assert.ok(slowRequest);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE scope='solo' AND game=?").get(solo.id).n,2);
});

test('host-paid room advisor queue, encryption, limits and free room advisor',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fh-advisor-rooms-'));
  const providerCalls=[];
  const provider=createServer(async (req,res)=>{
    let raw='';
    for await (const chunk of req)raw+=chunk;
    providerCalls.push({auth:req.headers.authorization,body:JSON.parse(raw)});
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'Совет: укрепите торговлю.'}}]}));
  });
  const providerPort=await listen(provider,t);
  const providerUrl='http://127.0.0.1:'+providerPort+'/chat';
  const {db,port,call,account}=await startApi(t,dir,{
    FREEHISTORIA_TEST_PRIVATE_RELAY:'1',OLLAMA_MODEL:'',OLLAMA_URL:''
  });
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const host=await account('RoomHost');
  const guest=await account('RoomGuest');

  const roomKey=generateContentKey();
  const created=await call('rooms',{
    year:2025,nation:'France',name:'Host',title:'Advisor',billing:'host',aiLimit:1,
    visibility:'private',capacity:2,interval:'year'
  },host,{key:roomKey});
  assert.equal(created.status,200,JSON.stringify(created.data));
  let state=created.data;
  const joined=await call('rooms/join',{invite:state.invite,name:'Guest',nation:'Germany'},guest);
  assert.equal(joined.status,200,JSON.stringify(joined.data));
  state=joined.data;
  const started=await call('rooms/'+state.id+'/start',{revision:state.revision},host,{key:roomKey});
  assert.equal(started.status,200,JSON.stringify(started.data));
  state=started.data;

  const inbox=[],waiters=[];
  const socket=new WebSocket('ws://127.0.0.1:'+port+'/v1/ws');
  t.after(()=>{try{socket.close();}catch{/* уже закрыт */}});
  socket.addEventListener('message',event=>{
    let message;
    try{message=JSON.parse(event.data);}catch{return;}
    inbox.push(message);
    for(const waiter of [...waiters])if(waiter.test(message)){
      waiters.splice(waiters.indexOf(waiter),1);
      waiter.resolve(message);
    }
  });
  function waitMessage(test,timeout=5000){
    const found=inbox.find(test);
    if(found)return Promise.resolve(found);
    return new Promise((resolve,reject)=>{
      const waiter={test,resolve};
      const timer=setTimeout(()=>{
        waiters.splice(waiters.indexOf(waiter),1);
        reject(Error('WebSocket-сообщение не пришло.'));
      },timeout);
      waiter.resolve=message=>{clearTimeout(timer);resolve(message);};
      waiters.push(waiter);
    });
  }
  await new Promise((resolve,reject)=>{
    socket.addEventListener('open',()=>{
      socket.send(JSON.stringify({type:'subscribe',room:state.id,token:host,ready:true,contentKey:roomKey}));
      resolve();
    },{once:true});
    socket.addEventListener('error',()=>reject(Error('WebSocket комната не подключилась.')),{once:true});
  });
  await waitMessage(message=>message.type==='state'&&message.state.hostOnline===true);
  inbox.length=0;

  const question='Как укрепить границы?';
  const queued=await call('rooms/'+state.id+'/advisor',{text:question},guest,{key:roomKey});
  assert.equal(queued.status,200,JSON.stringify(queued.data));
  assert.equal(queued.data.length,1);
  assert.equal(queued.data[0].sender,'Germany');
  assert.equal(queued.data[0].text,question);

  const aiMessage=await waitMessage(message=>message.type==='ai'&&message.request?.kind==='advisor');
  const request=aiMessage.request;
  assert.equal(request.text,question);
  assert.equal(request.sender,'Germany');
  assert.equal(request.game.nation,'Germany');
  assert.ok(Array.isArray(request.transcript));
  assert.equal(request.transcript.at(-1).text,question);
  assert.equal(JSON.stringify(request).includes('host-advisor-key'),false);

  const storedPath="SELECT sender,recipient,text FROM messages WHERE scope='room' AND game=?";
  let stored=db.prepare(storedPath).all(state.id);
  assert.equal(stored.length,1);
  assert.ok(stored[0].text.startsWith('fh1:'));
  assert.equal(stored[0].text.includes(question),false);

  assert.equal((await call('rooms/'+state.id+'/advisor-ai',{request:request.id,reply:'Ответ'},guest,{key:roomKey})).status,403);
  const reply='Соберите армию и укрепите границы.';
  const answered=await call('rooms/'+state.id+'/advisor-ai',{request:request.id,reply},host,{key:roomKey});
  assert.equal(answered.status,200,JSON.stringify(answered.data));
  const history=await call('rooms/'+state.id+'/advisor',undefined,guest,{key:roomKey});
  assert.equal(history.status,200,JSON.stringify(history.data));
  assert.equal(history.data.length,2);
  assert.equal(history.data[0].sender,'Germany');
  assert.equal(history.data[0].text,question);
  assert.equal(history.data[1].sender,ADVISOR_PARTNER);
  assert.equal(history.data[1].text,reply);
  assert.deepEqual((await call('rooms/'+state.id+'/advisor',undefined,host,{key:roomKey})).data,[]);
  stored=db.prepare(storedPath).all(state.id);
  assert.equal(stored.length,2);
  assert.ok(stored.every(row=>row.text.startsWith('fh1:')));
  assert.equal(stored.some(row=>row.text.includes(question)||row.text.includes(reply)),false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(state.id).n,1);
  const afterAnswer=(await call('rooms/'+state.id,undefined,host,{key:roomKey})).data;
  assert.equal(afterAnswer.aiUsed,1);

  assert.equal((await call('rooms/'+state.id+'/advisor-ai',{request:request.id,reply:'Повтор'},host,{key:roomKey})).status,409);
  const overLimit=await call('rooms/'+state.id+'/advisor',{text:'Ещё вопрос'},guest,{key:roomKey});
  assert.equal(overLimit.status,409,JSON.stringify(overLimit.data));
  assert.match(overLimit.data.error,/Лимит ИИ хозяина/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE scope='room' AND game=?").get(state.id).n,2);

  const hostAsk=await call('rooms/'+state.id+'/advisor',{
    text:'Вопрос хозяина',
    provider:{type:'chat',model:'example',key:'host-advisor-key',url:providerUrl}
  },host,{key:roomKey});
  assert.equal(hostAsk.status,200,JSON.stringify(hostAsk.data));
  assert.equal(hostAsk.data.length,2);
  assert.equal(hostAsk.data[0].sender,'France');
  assert.equal(hostAsk.data[0].text,'Вопрос хозяина');
  assert.equal(hostAsk.data[1].sender,ADVISOR_PARTNER);
  assert.equal(hostAsk.data[1].text,'Совет: укрепите торговлю.');
  assert.equal(providerCalls.at(-1).auth,'Bearer host-advisor-key');
  assert.equal(JSON.stringify(hostAsk.data).includes('host-advisor-key'),false);
  assert.equal(db.prepare('SELECT state FROM rooms WHERE id=?').get(state.id).state.includes('host-advisor-key'),false);

  const free=(await call('rooms',{
    year:2025,nation:'France',name:'FreeHost',title:'Free advisor',billing:'free',
    visibility:'private',capacity:2,interval:'year'
  },host)).data;
  const freeJoined=await call('rooms/join',{invite:free.invite,name:'FreeGuest',nation:'Germany'},guest);
  assert.equal(freeJoined.status,200,JSON.stringify(freeJoined.data));
  const freeStarted=await call('rooms/'+free.id+'/start',{revision:freeJoined.data.revision},host);
  assert.equal(freeStarted.status,200,JSON.stringify(freeStarted.data));

  const noModel=await call('rooms/'+free.id+'/advisor',{text:'Вопрос без модели'},guest);
  assert.equal(noModel.status,422,JSON.stringify(noModel.data));
  const freeAsk=await call('rooms/'+free.id+'/advisor',{
    text:'Вопрос в свободной комнате',
    provider:{type:'chat',model:'example',key:'free-advisor-key',url:providerUrl}
  },guest);
  assert.equal(freeAsk.status,200,JSON.stringify(freeAsk.data));
  assert.equal(freeAsk.data.length,2);
  assert.equal(freeAsk.data[0].sender,'Germany');
  assert.equal(freeAsk.data[0].text,'Вопрос в свободной комнате');
  assert.equal(freeAsk.data[1].sender,ADVISOR_PARTNER);
  assert.equal(freeAsk.data[1].text,'Совет: укрепите торговлю.');
  assert.equal(providerCalls.at(-1).auth,'Bearer free-advisor-key');
  assert.equal(db.prepare('SELECT state FROM rooms WHERE id=?').get(free.id).state.includes('free-advisor-key'),false);
});
