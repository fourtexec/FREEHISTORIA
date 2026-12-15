import test from 'node:test';
import assert from 'node:assert/strict';
import {generateContentKey,encryptText,decryptText,isEncrypted} from '../shared/content.js';
import {generateIdentity,unwrapRoomKey} from '../shared/room-keys.js';
import {encryptText as serverEncrypt,decryptText as serverDecrypt,encryptState,decryptState,isEncrypted as serverIsEncrypted} from '../api/content.js';
import {wrapRoomKey} from '../api/room-keys.js';

test('browser and server content encryption agree',async()=>{
  const key=generateContentKey();
  const sealed=await encryptText(key,'Приказ на торговлю');
  assert.ok(isEncrypted(sealed));
  assert.equal(await decryptText(key,sealed),'Приказ на торговлю');
  assert.equal(serverDecrypt(key,sealed),'Приказ на торговлю');
  assert.equal(await decryptText(key,serverEncrypt(key,'Ответ делегации')),'Ответ делегации');
  assert.throws(()=>serverDecrypt(generateContentKey(),sealed),/расшифровать/);
  assert.equal(await encryptText('', 'открытый текст'), 'открытый текст');
});

test('state encryption only hides orders and narratives',()=>{
  const key=generateContentKey();
  const state={title:'Комната',history:[{action:'trade',order:'Торговать',text:'Караван пришёл'}],news:[{text:'Новость'}],players:[{nation:'Russia'}]};
  const stored=encryptState(structuredClone(state),key);
  assert.ok(serverIsEncrypted(stored.history[0].order));
  assert.ok(serverIsEncrypted(stored.history[0].text));
  assert.ok(serverIsEncrypted(stored.news[0].text));
  assert.equal(stored.title,'Комната');
  assert.equal(stored.history[0].action,'trade');
  assert.deepEqual(decryptState(structuredClone(stored),key),state);
  assert.throws(()=>decryptState(stored,generateContentKey()),/расшифровать/);
});

test('room key wraps for a browser identity',async()=>{
  const identity=await generateIdentity();
  const roomKey=generateContentKey();
  const wrapped=wrapRoomKey(roomKey,identity.publicKey);
  assert.equal(await unwrapRoomKey(wrapped,identity),roomKey);
  const other=await generateIdentity();
  await assert.rejects(unwrapRoomKey(wrapped,other));
});
