import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import catalog from '../shared/catalog.json' with {type:'json'};
import {worldAt} from '../shared/world.js';

test('players may annex each other: the victim picks a new nation or leaves',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fh-annex-'));
  let child;
  const stop=async()=>{if(child && child.exitCode===null && !child.signalCode){const done=once(child,'exit');child.kill();await done;}};
  t.after(stop);
  child=spawn(process.execPath,['api/server.js'],{env:{...process.env,NODE_ENV:'test',API_PORT:'0',API_HOST:'127.0.0.1',DATA_DIR:dir,TURNSTILE_SITE_KEY:'',TURNSTILE_SECRET_KEY:''},stdio:['ignore','pipe','pipe']});
  const base=await new Promise((resolve,reject)=>{
    child.once('exit',code=>reject(Error('API exited '+code)));
    child.stderr.on('data',chunk=>{if(!chunk.toString().includes('ExperimentalWarning'))process.stderr.write(chunk);});
    child.stdout.on('data',chunk=>{const match=/listening on port (\d+)/.exec(chunk);if(match)resolve('http://127.0.0.1:'+match[1]);});
  });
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

  const created=await call('rooms',{year:2025,nation:'France',name:'Host',title:'Annex',billing:'free',visibility:'private',capacity:4,interval:'year'},host);
  assert.equal(created.status,200,JSON.stringify(created.data));
  let state=created.data;
  const joined=await call('rooms/join',{invite:state.invite,name:'Guest',nation:'Germany'},guest);
  assert.equal(joined.status,200,JSON.stringify(joined.data));
  state=joined.data;
  const started=await call('rooms/'+state.id+'/start',{revision:state.revision},host);
  assert.equal(started.status,200,JSON.stringify(started.data));
  state=started.data;
  assert.equal(state.phase,'playing');
  assert.equal(state.active,0);

  const regions=[...new Set(worldAt(2025,catalog).records.filter(record=>record.nation==='Germany').flatMap(record=>record.regions||[]).filter(Boolean))];
  assert.ok(regions.length, 'Germany has regions on the 2025 map');

  // A region can be annexed from a player without removing the seat.
  const partial=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'annex',target:'Germany',region:regions[0]},host);
  assert.equal(partial.status,200,JSON.stringify(partial.data));
  state=partial.data;
  assert.equal(Boolean(state.players[1].pendingNation),false);
  assert.equal(state.players[0].annexedRegions.length,1);
  assert.equal(state.active,1);

  // The other player takes a turn so the annexer can act again.
  const waited=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'wait'},guest);
  assert.equal(waited.status,200,JSON.stringify(waited.data));
  state=waited.data;
  assert.equal(state.active,0);

  // A trailing space must not bypass the player check: the seat becomes pending.
  const full=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'annex',target:'Germany '},host);
  assert.equal(full.status,200,JSON.stringify(full.data));
  state=full.data;
  assert.equal(state.players[1].pendingNation,true);
  assert.deepEqual(state.players[0].members,['Germany']);
  assert.ok(state.news.some(item=>/перешла под чужую власть/.test(item.text)));

  const blocked=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'wait'},guest);
  assert.equal(blocked.status,409);
  assert.match(blocked.data.error,/выберите новую державу/i);

  // The victim takes a free nation of the starting year.
  const respawned=await call('rooms/'+state.id+'/respawn',{revision:state.revision,nation:'Italy'},guest);
  assert.equal(respawned.status,200,JSON.stringify(respawned.data));
  state=respawned.data;
  assert.equal(state.players[1].nation,'Italy');
  assert.equal(Boolean(state.players[1].pendingNation),false);

  // The annexer can take the new country too; this time the victim leaves.
  const again=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'annex',target:'Italy '},host);
  assert.equal(again.status,200,JSON.stringify(again.data));
  state=again.data;
  assert.equal(state.players[1].pendingNation,true);
  const left=await call('rooms/'+state.id+'/leave',{revision:state.revision},guest);
  assert.equal(left.status,200,JSON.stringify(left.data));
  state=left.data;
  assert.equal(state.players[1].left,true);
  assert.equal(Boolean(state.players[1].pendingNation),false);

  // A left seat is skipped and does not block the round from advancing.
  const after=await call('rooms/'+state.id+'/turns',{revision:state.revision,action:'wait'},host);
  assert.equal(after.status,200,JSON.stringify(after.data));
  state=after.data;
  assert.equal(state.active,0);
  assert.ok(state.round>2);
  assert.ok(state.players[0].annexedRegions.some(entry=>entry.from==='Germany'&&entry.region===regions[0]));
});
