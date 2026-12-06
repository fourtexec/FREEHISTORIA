import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';

test('in host billing a non-host chats with an AI nation at the host expense',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fh-chat-host-'));
  let child;
  const stop=async()=>{if(child&&child.exitCode===null&&!child.signalCode){const done=once(child,'exit');child.kill();await done;}};
  t.after(stop);
  child=spawn(process.execPath,['api/server.js'],{env:{...process.env,NODE_ENV:'test',API_PORT:'0',API_HOST:'127.0.0.1',DATA_DIR:dir,TURNSTILE_SITE_KEY:'',TURNSTILE_SECRET_KEY:''},stdio:['ignore','pipe','pipe']});
  const base=await new Promise((resolve,reject)=>{
    child.once('exit',code=>reject(Error('API exited '+code)));
    child.stderr.on('data',chunk=>{if(!chunk.toString().includes('ExperimentalWarning'))process.stderr.write(chunk);});
    child.stdout.on('data',chunk=>{const match=/listening on port (\d+)/.exec(chunk);if(match)resolve('http://127.0.0.1:'+match[1]);});
  });
  const port=new URL(base).port;
  const db=new DatabaseSync(join(dir,'campaigns.sqlite'));
  t.after(()=>db.close());
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  async function accountSession(name){
    const challenge=await (await fetch(base+'/v1/auth/challenge')).json();
    const answer='05732';
    db.prepare('UPDATE captcha SET digest=? WHERE id=?').run(createHash('sha256').update(challenge.id+answer).digest('hex'),challenge.id);
    const response=await fetch(base+'/v1/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:name,password:'integration-test-pass',captcha:{id:challenge.id,answer}})});
    const text=await response.text();
    assert.equal(response.status,200,text);
    return JSON.parse(text).token;
  }
  const host=await accountSession('Host'),guest=await accountSession('Guest');
  const call=(path,body,token)=>fetch(base+'/v1/'+path,{method:body?'POST':'GET',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined}).then(async response=>({status:response.status,data:await response.json()}));

  const created=await call('rooms',{year:2025,nation:'France',name:'Host',title:'Chat',billing:'host',aiLimit:5,visibility:'private',capacity:2,interval:'year'},host);
  assert.equal(created.status,200,JSON.stringify(created.data));
  let state=created.data;
  const joined=await call('rooms/join',{invite:state.invite,name:'Guest',nation:'Germany'},guest);
  assert.equal(joined.status,200,JSON.stringify(joined.data));
  state=joined.data;
  const started=await call('rooms/'+state.id+'/start',{revision:state.revision},host);
  assert.equal(started.status,200,JSON.stringify(started.data));
  state=started.data;
  assert.equal(state.phase,'playing');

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
        reject(Error('WebSocket-сообщение не получено.'));
      },timeout);
      waiter.resolve=message=>{clearTimeout(timer);resolve(message);};
      waiters.push(waiter);
    });
  }
  await new Promise((resolve,reject)=>{
    socket.addEventListener('open',()=>{
      socket.send(JSON.stringify({type:'subscribe',room:state.id,token:host,ready:true}));
      resolve();
    },{once:true});
    socket.addEventListener('error',()=>reject(Error('WebSocket хозяина не подключился.')),{once:true});
  });
  await waitMessage(message=>message.type==='state'&&message.state.hostOnline===true);

  // The non-host sends no provider and no key: the host browser must answer.
  const chatPath='rooms/'+state.id+'/chat?partner=Italy';
  const sent=await call(chatPath,{text:'Обсудим нейтралитет?'},guest);
  assert.equal(sent.status,200,JSON.stringify(sent.data));
  assert.equal(sent.data.length,1);
  assert.equal(sent.data[0].sender,'Germany');
  assert.equal(sent.data[0].text,'Обсудим нейтралитет?');

  const request=(await waitMessage(message=>message.type==='ai'&&message.request?.kind==='chat')).request;
  assert.equal(request.partner,'Italy');
  assert.equal(request.text,'Обсудим нейтралитет?');
  assert.equal(request.game.nation,'Germany');
  assert.ok(Array.isArray(request.transcript));
  assert.equal(JSON.stringify(request).includes('sk-'),false);

  // Only the host may submit the AI reply.
  assert.equal((await call('rooms/'+state.id+'/chat-ai',{request:request.id,reply:'Ответ'},guest)).status,403);

  const answered=await call('rooms/'+state.id+'/chat-ai',{request:request.id,reply:'Мы сохраним нейтралитет.'},host);
  assert.equal(answered.status,200,JSON.stringify(answered.data));
  const history=await call(chatPath,undefined,guest);
  assert.equal(history.status,200);
  assert.equal(history.data.length,2);
  assert.equal(history.data[1].sender,'Italy');
  assert.equal(history.data[1].text,'Мы сохраним нейтралитет.');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM room_ai WHERE room=? AND completed=1').get(state.id).n,1);

  // A repeated reply to the same request is rejected.
  assert.equal((await call('rooms/'+state.id+'/chat-ai',{request:request.id,reply:'Ещё раз'},host)).status,409);
});
