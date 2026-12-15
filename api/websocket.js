import {createHash} from 'node:crypto';
import {isKey} from '../shared/content.js';

const GUID='258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE=64*1024;
const HEARTBEAT=30000;

function frame(opcode,payload=Buffer.alloc(0)){
  const data=Buffer.isBuffer(payload)?payload:Buffer.from(String(payload));
  const length=data.length;
  let header;
  if(length<126){
    header=Buffer.alloc(2);
    header[1]=length;
  }else if(length<65536){
    header=Buffer.alloc(4);
    header[1]=126;
    header.writeUInt16BE(length,2);
  }else{
    header=Buffer.alloc(10);
    header[1]=127;
    header.writeBigUInt64BE(BigInt(length),2);
  }
  header[0]=0x80|opcode;
  return Buffer.concat([header,data]);
}

function reject(socket,status,message,headers={}){
  const body=Buffer.from(String(message||''));
  const lines=[
    'HTTP/1.1 '+status+' '+({400:'Bad Request',403:'Forbidden',404:'Not Found',426:'Upgrade Required'}[status]||'Bad Request'),
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Length: '+body.length,
    ...Object.entries(headers).map(([key,value])=>key+': '+value)
  ];
  socket.write(lines.join('\r\n')+'\r\n\r\n');
  socket.end(body);
}

function originAllowed(req,origins){
  const origin=req.headers.origin;
  if(!origin)return true;
  const sameSite=process.env.FREEHISTORIA_WEB==='1' && ['http://','https://']
    .some(scheme=>origin===scheme+req.headers.host);
  return sameSite||origins.includes(origin);
}

export function roomSocketServer({server,rooms,accounts,origins=[]}){
  const clients=new Set();
  const byRoom=new Map();
  let closed=false;

  const detach=(client)=>{
    const room=client.room,owner=client.owner,ready=client.ready;
    if(!room)return;
    const set=byRoom.get(room);
    set?.delete(client);
    if(set&&!set.size)byRoom.delete(room);
    client.room=null;
    client.owner=null;
    client.ready=false;
    client.contentKey=null;
    if(owner)rooms.presence?.(room,owner,false,ready);
  };

  const cleanup=(client)=>{
    if(client.closed)return;
    client.closed=true;
    clients.delete(client);
    detach(client);
  };

  const sendRaw=(client,data)=>{
    if(client.closed||client.socket.destroyed||!client.socket.writable)return;
    try{client.socket.write(data);}
    catch{try{client.socket.destroy();}catch{/* уже закрыт */}cleanup(client);}
  };

  const sendJSON=(client,value)=>sendRaw(client,frame(1,JSON.stringify(value)));

  const closeClient=(client,code=1000,reason='')=>{
    if(client.closed)return;
    const text=Buffer.from(String(reason)).subarray(0,123);
    const payload=Buffer.alloc(2+text.length);
    payload.writeUInt16BE(code,0);
    text.copy(payload,2);
    try{client.socket.end(frame(8,payload));}catch{/* уже закрыт */}
    cleanup(client);
  };

  const broadcast=(room,type)=>{
    const set=byRoom.get(room);
    if(!set)return;
    const holder=[...set].find(client=>client.contentKey);
    if(holder){
      try{rooms.grantKey?.(room,holder.contentKey);}
      catch(err){console.error('Не удалось обновить ключи комнаты:',err.message);}
    }
    for(const client of [...set]){
      try{
        const owner=accounts.owner(client.token);
        if(type==='chat'){
          sendJSON(client,{type:'chat',room});
          continue;
        }
        // Клиент без ключа не должен получать расшифрованное состояние,
        // даже если ключ комнаты уже лежит в памяти сервера.
        if(rooms.keyed?.(room)&&!client.contentKey)continue;
        const state=rooms.snapshot(room,owner);
        sendJSON(client,{type:'state',state});
      }catch(err){
        if([401,403,404].includes(err?.status)){
          sendJSON(client,{type:'error',error:err.message||'Комната недоступна.',fatal:true});
          closeClient(client,1008,err.message||'Комната недоступна.');
        }else{
          sendJSON(client,{type:'error',error:'Не удалось обновить комнату.'});
        }
      }
    }
  };

  const onRoom=room=>queueMicrotask(()=>{if(!closed)broadcast(room,'state');});
  const onChat=room=>queueMicrotask(()=>{if(!closed)broadcast(room,'chat');});
  const onDeleted=room=>queueMicrotask(()=>{
    if(closed)return;
    const set=byRoom.get(room);
    if(!set)return;
    for(const client of [...set]){
      sendJSON(client,{type:'deleted',room});
      closeClient(client,1000,'Комната удалена.');
    }
  });
  const onAi=payload=>queueMicrotask(()=>{
    if(closed)return;
    const set=byRoom.get(payload.room);
    if(!set)return;
    for(const client of [...set]){
      try{
        const owner=accounts.owner(client.token);
        if(!client.ready)continue;
        const state=rooms.snapshot(payload.room,owner);
        if(state.seat===0)sendJSON(client,{type:'ai',request:payload.request});
      }catch(err){
        if([401,403,404].includes(err?.status)){
          sendJSON(client,{type:'error',error:err.message||'Комната недоступна.',fatal:true});
          closeClient(client,1008,err.message||'Комната недоступна.');
        }else{
          sendJSON(client,{type:'error',error:'Не удалось получить ИИ-запрос.'});
        }
      }
    }
  });
  const events=rooms.events;
  events?.on('room',onRoom);
  events?.on('chat',onChat);
  events?.on('deleted',onDeleted);
  events?.on('ai',onAi);

  const handleMessage=(client,text)=>{
    client.alive=true;
    let message;
    try{message=JSON.parse(text);}
    catch{return closeClient(client,1007,'Некорректный JSON.');}
    if(!message||typeof message!=='object')return closeClient(client,1007,'Некорректное сообщение.');
    if(message.type==='ping'){
      sendJSON(client,{type:'pong'});
      return;
    }
    if(message.type==='leave'){
      detach(client);
      return;
    }
    if(message.type!=='subscribe'){
      sendJSON(client,{type:'error',error:'Неизвестный тип сообщения.'});
      return;
    }
    if(typeof message.room!=='string'||!message.room||message.room.length>100||typeof message.token!=='string'||!message.token)
      return closeClient(client,1008,'Нужны комната и ключ игрока.');
    let contentKey=null;
    if(message.contentKey!==undefined){
      if(typeof message.contentKey!=='string'||!isKey(message.contentKey))
        return closeClient(client,1008,'Некорректный ключ шифрования комнаты.');
      contentKey=message.contentKey;
    }
    let owner,state;
    try{
      owner=accounts.owner(message.token);
      if(contentKey&&!rooms.grantKey?.(message.room,contentKey,owner))
        throw Object.assign(Error('Ключ комнаты не подходит. Разблокируйте сейф под этим аккаунтом.'),{status:423});
      if(!contentKey&&rooms.keyed?.(message.room))
        throw Object.assign(Error('Разблокируйте ключ комнаты, чтобы получать обновления.'),{status:423});
      state=rooms.snapshot(message.room,owner);
    }catch(err){
      const fatal=[401,403,404].includes(err?.status);
      sendJSON(client,{type:'error',error:err.message||'Не удалось войти в комнату.',fatal});
      if(fatal)closeClient(client,1008,err.message||'Нет доступа.');
      return;
    }
    detach(client);
    client.owner=owner;
    client.token=message.token;
    client.room=message.room;
    client.ready=message.ready===true;
    client.contentKey=contentKey;
    clients.add(client);
    let set=byRoom.get(client.room);
    if(!set)byRoom.set(client.room,set=new Set());
    set.add(client);
    sendJSON(client,{type:'state',state});
    if(!client.closed)rooms.presence?.(client.room,owner,true,client.ready);
  };

  const handleFrame=(client,fin,opcode,payload)=>{
    if(client.closed)return;
    client.alive=true;
    if(opcode===0x8){
      const code=payload.length>=2?payload.readUInt16BE(0):1000;
      const reason=payload.length>2?payload.subarray(2).toString():'';
      closeClient(client,code||1000,reason);
      return;
    }
    if(opcode===0x9){
      sendRaw(client,frame(0xA,payload));
      return;
    }
    if(opcode===0xA)return;
    if(opcode===0x2)return closeClient(client,1003,'Поддерживаются только текстовые сообщения.');
    if(opcode!==0x1&&opcode!==0x0)return closeClient(client,1002,'Неизвестный тип кадра.');
    if(opcode===0x0&&!client.fragments)return closeClient(client,1002,'Некорректное продолжение.');
    if(opcode===0x1&&client.fragments)return closeClient(client,1002,'Некорректная фрагментация.');
    if(opcode===0x1){
      if(fin)return handleMessage(client,payload.toString());
      client.fragments=[payload];
      return;
    }
    client.fragments.push(payload);
    const total=client.fragments.reduce((sum,part)=>sum+part.length,0);
    if(total>MAX_MESSAGE)return closeClient(client,1009,'Сообщение слишком велико.');
    if(fin){
      const whole=Buffer.concat(client.fragments);
      client.fragments=null;
      handleMessage(client,whole.toString());
    }
  };

  const consume=(client,chunk)=>{
    client.buffer=client.buffer.length?Buffer.concat([client.buffer,chunk]):chunk;
    while(!client.closed){
      const buffer=client.buffer;
      if(buffer.length<2)return;
      const fin=Boolean(buffer[0]&0x80);
      const opcode=buffer[0]&0x0f;
      if(buffer[0]&0x70)return closeClient(client,1002,'RSV-биты не поддерживаются.');
      const masked=Boolean(buffer[1]&0x80);
      let length=buffer[1]&0x7f;
      let offset=2;
      if(length===126){
        if(buffer.length<4)return;
        length=buffer.readUInt16BE(2);
        offset=4;
      }else if(length===127){
        if(buffer.length<10)return;
        const large=buffer.readBigUInt64BE(2);
        if(large>BigInt(MAX_MESSAGE))return closeClient(client,1009,'Сообщение слишком велико.');
        length=Number(large);
        offset=10;
      }
      if(length>MAX_MESSAGE)return closeClient(client,1009,'Сообщение слишком велико.');
      if(!masked)return closeClient(client,1002,'Клиентские кадры должны быть замаскированы.');
      if(opcode>=0x8&&(!fin||length>125))return closeClient(client,1002,'Некорректный управляющий кадр.');
      if(buffer.length<offset+4+length)return;
      const mask=buffer.subarray(offset,offset+4);
      offset+=4;
      const payload=Buffer.from(buffer.subarray(offset,offset+length));
      for(let i=0;i<payload.length;i++)payload[i]^=mask[i&3];
      client.buffer=buffer.subarray(offset+length);
      handleFrame(client,fin,opcode,payload);
    }
  };

  const heartbeat=setInterval(()=>{
    for(const client of [...clients]){
      if(!client.alive){
        closeClient(client,1001,'Нет ответа на ping.');
        continue;
      }
      client.alive=false;
      sendRaw(client,frame(0x9));
    }
  },HEARTBEAT);
  heartbeat.unref?.();

  const upgrade=(req,socket,head)=>{
    if(closed)return socket.destroy();
    let path;
    try{path=new URL(req.url,'http://localhost').pathname;}
    catch{return reject(socket,400,'Некорректный адрес.');}
    if(path!=='/v1/ws')return reject(socket,404,'WebSocket доступен по /v1/ws.');
    if(req.method!=='GET')return reject(socket,400,'Нужен GET.');
    if(String(req.headers.upgrade||'').toLowerCase()!=='websocket')return reject(socket,400,'Нужен WebSocket.');
    if(req.headers['sec-websocket-version']!=='13')return reject(socket,426,'Нужна версия WebSocket 13.',{'Sec-WebSocket-Version':'13'});
    if(!originAllowed(req,origins))return reject(socket,403,'Адрес панели отсутствует в ALLOWED_ORIGINS.');
    const key=req.headers['sec-websocket-key'];
    if(typeof key!=='string'||Buffer.from(key,'base64').length!==16)return reject(socket,400,'Некорректный ключ WebSocket.');
    const accept=createHash('sha1').update(key+GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.setNoDelay(true);
    socket.setKeepAlive(true);
    const client={socket,buffer:Buffer.alloc(0),fragments:null,owner:null,token:null,room:null,ready:false,alive:true,closed:false};
    clients.add(client);
    socket.on('data',chunk=>consume(client,chunk));
    socket.on('error',()=>cleanup(client));
    socket.on('close',()=>cleanup(client));
    if(head?.length)consume(client,head);
  };

  server.on('upgrade',upgrade);

  const close=()=>{
    if(closed)return;
    closed=true;
    clearInterval(heartbeat);
    events?.off('room',onRoom);
    events?.off('chat',onChat);
    events?.off('deleted',onDeleted);
    events?.off('ai',onAi);
    server.off('upgrade',upgrade);
    for(const client of [...clients]){
      try{client.socket.destroy();}catch{/* уже закрыт */}
    }
    clients.clear();
    byRoom.clear();
  };
  server.once('close',close);
  return {close};
}
