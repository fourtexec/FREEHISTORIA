import {createCipheriv,createECDH,hkdfSync,randomBytes} from 'node:crypto';
import {base64url,fromBase64url,isKey} from '../shared/content.js';

const salt=Buffer.from('freehistoria.room-key.salt.v1');
const info=Buffer.from('freehistoria.room-key.v1');
const aad=Buffer.from('freehistoria.room-key-wrap.v1');

export function isPublicKey(value){
  if(typeof value!=='string'||!value)return false;
  try{
    const bytes=fromBase64url(value);
    return bytes.length===65&&bytes[0]===4;
  }catch{return false;}
}

export function wrapRoomKey(roomKey,peerPublic){
  if(!isKey(roomKey))throw Error('Некорректный ключ комнаты.');
  if(!isPublicKey(peerPublic))throw Error('Некорректный ключ получателя.');
  const point=fromBase64url(peerPublic);
  const ecdh=createECDH('prime256v1');
  const ephemeral=ecdh.generateKeys();
  const secret=ecdh.computeSecret(point);
  const key=Buffer.from(hkdfSync('sha256',secret,salt,info,32));
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(aad);
  const data=Buffer.concat([cipher.update(roomKey,'utf8'),cipher.final(),cipher.getAuthTag()]);
  return base64url(ephemeral)+'.'+base64url(iv)+'.'+base64url(data);
}
