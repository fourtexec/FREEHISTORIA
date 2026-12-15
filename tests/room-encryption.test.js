import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {generateContentKey} from '../shared/content.js';
import {generateIdentity,unwrapRoomKey} from '../shared/room-keys.js';

test('browser keys encrypt room and campaign text at rest',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fh-crypto-'));
  const env={...process.env,NODE_ENV:'test',API_PORT:'0',API_HOST:'127.0.0.1',DATA_DIR:dir,TURNSTILE_SITE_KEY:'',TURNSTILE_SECRET_KEY:''};
  delete env.OLLAMA_MODEL;
  const child=spawn(process.execPath,['api/server.js'],{env,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const stopped=once(child,'exit');child.kill();await stopped;}});
  const port=await new Promise((resolve,reject)=>{child.once('exit',()=>reject(Error('API did not start')));child.stdout.on('data',b=>{const m=/port (\d+)/.exec(b);if(m)resolve(m[1]);});});
  const db=new DatabaseSync(join(dir,'campaigns.sqlite'));t.after(()=>db.close());
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  async function call(path,body,token,options={}){
    const headers={'Content-Type':'application/json'};
    if(token)headers.Authorization='Bearer '+token;
    if(options.key)headers['X-Content-Key']=options.key;
    const r=await fetch('http://127.0.0.1:'+port+'/v1/'+path,{method:options.method||(body?'POST':'GET'),headers,body:body?JSON.stringify(body):undefined});
    return {status:r.status,data:await r.json()};
  }
  async function challenge(){
    const {data:c}=await call('auth/challenge');
    const answer='58302';
    db.prepare('UPDATE captcha SET digest=? WHERE id=?').run(createHash('sha256').update(c.id+answer).digest('hex'),c.id);
    return {id:c.id,answer};
  }
  async function auth(username){
    return call('auth/register',{username,password:'test-only-password',captcha:await challenge()});
  }
  const host=(await auth('Host')).data.token;
  const guest=(await auth('Guest')).data.token;
  const hostIdentity=await generateIdentity(),guestIdentity=await generateIdentity();
  assert.equal((await call('me/key',{publicKey:hostIdentity.publicKey},host)).status,200);
  assert.equal((await call('me/key',{publicKey:guestIdentity.publicKey},guest)).status,200);

  const roomKey=generateContentKey();
  const room=(await call('rooms',{year:2026,name:'Host',nation:'Germany',capacity:2},host,{key:roomKey})).data;
  const joined=(await call('rooms/join',{invite:room.invite,name:'Guest',nation:'Russia'},guest)).data;
  assert.equal(joined.joined,true);
  const wrongKey=generateContentKey();
  assert.equal((await call('rooms/'+room.id,undefined,guest,{key:wrongKey})).status,423);
  assert.equal((await call('rooms/'+room.id+'/keys',{},host,{key:wrongKey})).status,423);
  await call('rooms/'+room.id+'/keys',{},host,{key:roomKey});
  const grant=(await call('rooms/'+room.id+'/keys',undefined,guest)).data;
  assert.ok(grant.wrapped);
  assert.equal(await unwrapRoomKey(grant.wrapped,guestIdentity),roomKey);

  const state=(await call('rooms/'+room.id,undefined,host,{key:roomKey})).data;
  const started=await call('rooms/'+room.id+'/start',{revision:state.revision},host,{key:roomKey});
  assert.equal(started.status,200);
  const turn=await call('rooms/'+room.id+'/turns',{revision:started.data.revision,action:'trade'},host,{key:roomKey});
  assert.equal(turn.status,200);
  assert.equal(turn.data.history.length>0,true);
  const storedRoom=db.prepare('SELECT state FROM rooms WHERE id=?').get(room.id).state;
  assert.match(storedRoom,/fh1:/);
  assert.equal((await call('rooms/'+room.id,undefined,guest)).status,423);
  const visible=(await call('rooms/'+room.id,undefined,guest,{key:roomKey})).data;
  assert.equal(visible.history.length,turn.data.history.length);
  assert.equal(JSON.stringify(visible.history).includes('fh1:'),false);

  const chat=await call('rooms/'+room.id+'/chat?partner=Germany',{text:'Привет, хозяин'},guest,{key:roomKey});
  assert.equal(chat.status,200);
  assert.equal(chat.data.at(-1).text,'Привет, хозяин');
  const storedChat=db.prepare('SELECT text FROM messages WHERE scope=? AND game=?').all('room',room.id);
  assert.equal(storedChat.some(row=>row.text.startsWith('fh1:')),true);
  assert.equal((await call('rooms/'+room.id+'/chat?partner=Germany',undefined,guest)).status,423);

  const accountKey=generateContentKey();
  const solo=(await call('campaigns',{year:2026,nation:'Germany'},host,{key:accountKey})).data;
  const soloTurn=await call('campaigns/'+solo.id+'/turns',{expectedTurn:0,action:'trade'},host,{key:accountKey});
  assert.equal(soloTurn.status,200);
  const storedSolo=db.prepare('SELECT state FROM campaigns WHERE id=?').get(solo.id).state;
  assert.match(storedSolo,/fh1:/);
  assert.equal((await call('campaigns/'+solo.id,undefined,host)).status,423);
  const soloVisible=(await call('campaigns/'+solo.id,undefined,host,{key:accountKey})).data;
  assert.equal(JSON.stringify(soloVisible).includes('fh1:'),false);
  assert.equal(soloVisible.history.length>0,true);
});
