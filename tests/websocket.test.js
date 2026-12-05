import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter,once} from 'node:events';
import {roomSocketServer} from '../api/websocket.js';

function inbox(socket){
  const queue=[],waiters=[];
  socket.addEventListener('message',event=>{
    const message=JSON.parse(event.data);
    const waiter=waiters.shift();
    if(waiter)waiter(message);else queue.push(message);
  });
  return {
    next(){
      if(queue.length)return Promise.resolve(queue.shift());
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('WebSocket message timeout')),1500);
        waiters.push(message=>{clearTimeout(timer);resolve(message);});
      });
    }
  };
}

async function open(url){
  const socket=new WebSocket(url);
  await new Promise((resolve,reject)=>{
    socket.addEventListener('open',resolve,{once:true});
    socket.addEventListener('error',reject,{once:true});
  });
  return socket;
}

test('room websocket authenticates, pushes state and chat, and rejects a bad token',async t=>{
  if(typeof WebSocket==='undefined')return t.skip('WebSocket client недоступен.');
  const events=new EventEmitter();
  const rooms={
    events,
    snapshot(room,owner){
      assert.equal(owner,'account:test');
      return {id:room,revision:1,seat:0,players:[{name:'Анна'}]};
    }
  };
  const accounts={
    owner(token){
      if(token!=='token')throw Object.assign(Error('Нет доступа.'),{status:401});
      return 'account:test';
    }
  };
  const server=http.createServer((req,res)=>res.end('ok'));
  const ws=roomSocketServer({server,rooms,accounts,origins:[]});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    ws.close();
    await new Promise(resolve=>server.close(resolve));
  });
  const url='ws://127.0.0.1:'+server.address().port+'/v1/ws';

  const client=await open(url);
  t.after(()=>client.close());
  const messages=inbox(client);
  client.send(JSON.stringify({type:'subscribe',room:'room:1',token:'token'}));
  assert.deepEqual(await messages.next(),{type:'state',state:{id:'room:1',revision:1,seat:0,players:[{name:'Анна'}]}});

  events.emit('room','room:1');
  assert.deepEqual(await messages.next(),{type:'state',state:{id:'room:1',revision:1,seat:0,players:[{name:'Анна'}]}});

  events.emit('chat','room:1');
  assert.deepEqual(await messages.next(),{type:'chat',room:'room:1'});

  client.send(JSON.stringify({type:'ping'}));
  assert.deepEqual(await messages.next(),{type:'pong'});

  events.emit('deleted','room:1');
  assert.deepEqual(await messages.next(),{type:'deleted',room:'room:1'});
  await new Promise(resolve=>{
    if(client.readyState===3)return resolve();
    client.addEventListener('close',resolve,{once:true});
  });

  const denied=await open(url);
  t.after(()=>denied.close());
  const deniedMessages=inbox(denied);
  denied.send(JSON.stringify({type:'subscribe',room:'room:1',token:'bad'}));
  assert.equal((await deniedMessages.next()).type,'error');
  await new Promise(resolve=>denied.addEventListener('close',resolve,{once:true}));
});
