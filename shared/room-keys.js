import {base64url,fromBase64url,isKey} from './content.js';

const encoder=new TextEncoder(),decoder=new TextDecoder();
const salt=encoder.encode('freehistoria.room-key.salt.v1');
const info=encoder.encode('freehistoria.room-key.v1');
const aad=encoder.encode('freehistoria.room-key-wrap.v1');

export function isPublicKey(value){
  if(typeof value!=='string'||!value)return false;
  try{
    const bytes=fromBase64url(value);
    return bytes.length===65&&bytes[0]===4;
  }catch{return false;}
}

export function isIdentity(value){
  return Boolean(value)&&isPublicKey(value.publicKey)&&isKey(value.privateKey);
}

export async function generateIdentity(){
  const pair=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
  const publicKey=base64url(await crypto.subtle.exportKey('raw',pair.publicKey));
  const jwk=await crypto.subtle.exportKey('jwk',pair.privateKey);
  return {publicKey,privateKey:jwk.d};
}

async function importPublic(publicKey){
  return crypto.subtle.importKey('raw',fromBase64url(publicKey),{name:'ECDH',namedCurve:'P-256'},false,[]);
}

async function importPrivate(identity){
  const point=fromBase64url(identity.publicKey);
  return crypto.subtle.importKey('jwk',{kty:'EC',crv:'P-256',
    x:base64url(point.subarray(1,33)),y:base64url(point.subarray(33,65)),d:identity.privateKey,
    key_ops:['deriveBits']},{name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
}

async function sharedKey(publicKey,privateKey){
  const bits=await crypto.subtle.deriveBits({name:'ECDH',public:publicKey},privateKey,256);
  const material=await crypto.subtle.importKey('raw',new Uint8Array(bits),'HKDF',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt,info},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}

export async function unwrapRoomKey(wrapped,identity){
  if(typeof wrapped!=='string'||!isIdentity(identity))throw Error('Ключ комнаты недоступен.');
  const parts=wrapped.split('.');
  if(parts.length!==3)throw Error('Повреждённый ключ комнаты.');
  try{
    const key=await sharedKey(await importPublic(parts[0]),await importPrivate(identity));
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64url(parts[1]),additionalData:aad},key,fromBase64url(parts[2]));
    const value=decoder.decode(plain);
    if(!isKey(value))throw Error();
    return value;
  }catch{
    throw Error('Не удалось открыть ключ комнаты. Проверьте, что вход выполнен под нужным аккаунтом.');
  }
}
