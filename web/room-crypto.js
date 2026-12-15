import {generateContentKey,isKey} from './shared/content.js';
import {unwrapRoomKey,isIdentity} from './shared/room-keys.js';
import {unlocked} from './vault.js';
import {roomRequest} from './store.js';
import {localRoomKey,rememberRoomKey} from './keys.js';

const attempts=new Map();

export {localRoomKey};

export async function ensureRoomKey(id,{force=false}={}){
  const saved=localRoomKey(id);
  if(saved)return saved;
  const payload=unlocked();
  if(!payload||!isIdentity(payload.identity))return '';
  const now=Date.now();
  if(!force&&now-(attempts.get(id)||0)<3000)return '';
  attempts.set(id,now);
  try{
    const {wrapped}=await roomRequest('/'+encodeURIComponent(id)+'/keys');
    if(!wrapped)return '';
    const key=await unwrapRoomKey(wrapped,payload.identity);
    if(!isKey(key))return '';
    await rememberRoomKey(id,key);
    return key;
  }catch{return '';}
}

export async function adoptRoomKey(id){
  const payload=unlocked();
  if(!payload||!isIdentity(payload.identity))return '';
  const key=generateContentKey();
  await roomRequest('/'+encodeURIComponent(id)+'/keys',{},'POST',key);
  await rememberRoomKey(id,key);
  return key;
}
