import {generateContentKey,isKey} from './shared/content.js';
import {generateIdentity,isIdentity} from './shared/room-keys.js';
import {unlocked,reseal} from './vault.js';
import {writePublicKey,writeVault} from './store.js';

let published='';

export function contentKey(){return unlocked()?.content||'';}
export function identity(){return unlocked()?.identity||null;}
export function localRoomKey(id){return unlocked()?.rooms?.[id]||'';}

export async function ensureKeys(){
  const payload=unlocked();
  if(!payload)return null;
  let changed=false;
  if(!isKey(payload.content)){payload.content=generateContentKey();changed=true;}
  if(!isIdentity(payload.identity)){payload.identity=await generateIdentity();changed=true;}
  if(changed)await writeVault(await reseal(payload));
  if(payload.identity.publicKey!==published){
    try{
      await writePublicKey(payload.identity.publicKey);
      published=payload.identity.publicKey;
    }catch{/* сервер мог быть недоступен; опубликуем при следующем открытии */ }
  }
  return payload;
}

export async function rememberRoomKey(id,key){
  if(!isKey(key))return '';
  const payload=unlocked();
  if(!payload)return '';
  payload.rooms={...(payload.rooms||{}),[id]:key};
  await writeVault(await reseal(payload));
  return key;
}
