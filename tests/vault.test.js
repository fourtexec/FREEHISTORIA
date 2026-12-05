import test from 'node:test';
import assert from 'node:assert/strict';

test('vault encrypts the provider key in the browser and keeps the wrap stable', async t=>{
  const store=new Map();
  const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,writable:true,value:{
    getItem:key=>store.get(key)??null,
    setItem:(key,value)=>store.set(key,String(value)),
    removeItem:key=>store.delete(key)
  }});
  t.after(()=>{
    if(original)Object.defineProperty(globalThis,'sessionStorage',original);
    else delete globalThis.sessionStorage;
  });
  const vault=await import('../web/vault.js');
  const envelope=await vault.createEnvelope('account','test-only-password',{provider:{key:'sk-live-123'}});
  assert.equal(envelope.v,1);
  assert.ok(envelope.kdf.iterations>=310000);
  assert.ok(!JSON.stringify(envelope).includes('sk-live'));
  vault.lock();
  assert.equal(vault.unlocked(),null);
  await assert.rejects(vault.openEnvelope('account',envelope,'wrong-password'),/Неверный пароль/);
  assert.equal((await vault.openEnvelope('account',envelope,'test-only-password')).provider.key,'sk-live-123');
  const next=await vault.reseal({provider:{key:'sk-live-456'}});
  assert.equal(next.wrap.data,envelope.wrap.data);
  assert.notEqual(next.payload.data,envelope.payload.data);
  assert.equal((await vault.openEnvelope('account',next,'test-only-password')).provider.key,'sk-live-456');
  vault.restore('account');
  assert.equal(vault.unlocked().provider.key,'sk-live-456');
  vault.lock();
  assert.equal(store.size,0);
});
