const encoder=new TextEncoder(),decoder=new TextDecoder();
const PREFIX='fh1:';
const aad=encoder.encode('freehistoria.content.v1');
const cache=new Map();

const bytes=value=>value instanceof Uint8Array?value:new Uint8Array(value);

export function base64url(value){
  const view=bytes(value);
  if(typeof Buffer!=='undefined')return Buffer.from(view).toString('base64url');
  let text='';
  for(let i=0;i<view.length;i+=0x8000)text+=String.fromCharCode(...view.subarray(i,i+0x8000));
  return btoa(text).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

export function fromBase64url(value){
  if(typeof Buffer!=='undefined')return new Uint8Array(Buffer.from(String(value),'base64url'));
  const text=String(value).replace(/-/g,'+').replace(/_/g,'/');
  const padded=text+'='.repeat((4-text.length%4)%4);
  return Uint8Array.from(atob(padded),char=>char.charCodeAt(0));
}

export function isKey(value){
  if(typeof value!=='string'||!value)return false;
  if(!/^[A-Za-z0-9_-]+={0,2}$/.test(value))return false;
  try{return fromBase64url(value).length===32;}
  catch{return false;}
}

export function generateContentKey(){
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function isEncrypted(value){
  return typeof value==='string'&&value.startsWith(PREFIX)&&value.split(':').length===3;
}

async function contentKey(raw){
  if(!isKey(raw))throw Error('Ключ шифрования недоступен.');
  let key=cache.get(raw);
  if(!key){
    key=await crypto.subtle.importKey('raw',fromBase64url(raw),{name:'AES-GCM'},false,['encrypt','decrypt']);
    cache.set(raw,key);
  }
  return key;
}

export async function encryptText(raw,text){
  if(typeof text!=='string'||!text||isEncrypted(text))return text;
  if(!raw)return text;
  const key=await contentKey(raw);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,encoder.encode(text));
  return PREFIX+base64url(iv)+':'+base64url(data);
}

export async function decryptText(raw,text){
  if(!isEncrypted(text))return text;
  if(!isKey(raw))throw Error('Разблокируйте ключ шифрования, чтобы прочитать данные.');
  try{
    const [,iv,data]=text.split(':');
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:fromBase64url(iv),additionalData:aad},await contentKey(raw),fromBase64url(data));
    return decoder.decode(plain);
  }catch{
    throw Error('Не удалось расшифровать данные. Разблокируйте правильный ключ.');
  }
}
