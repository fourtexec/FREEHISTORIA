import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {base64url,fromBase64url,isKey} from '../shared/content.js';

const prefix='fh1:';
const aad=Buffer.from('freehistoria.content.v1');
const fail=(status,message)=>Object.assign(Error(message),{status});

export {isKey};

export function requestKey(req){
  const value=req.headers['x-content-key'];
  if(value===undefined)return '';
  if(typeof value!=='string'||!value||!isKey(value))throw fail(400,'Некорректный ключ шифрования.');
  return value;
}

export function isEncrypted(value){
  return typeof value==='string'&&value.startsWith(prefix)&&value.split(':').length===3;
}

function keyBytes(raw){
  if(!isKey(raw))throw fail(423,'Разблокируйте ключ шифрования, чтобы прочитать данные.');
  return fromBase64url(raw);
}

export function encryptText(raw,text){
  if(typeof text!=='string'||!text||isEncrypted(text))return text;
  if(!raw)return text;
  if(!isKey(raw))throw fail(423,'Разблокируйте ключ шифрования, чтобы сохранить данные.');
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',keyBytes(raw),iv);
  cipher.setAAD(aad);
  const data=Buffer.concat([cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()]);
  return prefix+base64url(iv)+':'+base64url(data);
}

export function decryptText(raw,text){
  if(!isEncrypted(text))return text;
  try{
    const [,iv,data]=text.split(':');
    const buffer=fromBase64url(data);
    const decipher=createDecipheriv('aes-256-gcm',keyBytes(raw),fromBase64url(iv));
    decipher.setAAD(aad);
    decipher.setAuthTag(buffer.subarray(buffer.length-16));
    return Buffer.concat([decipher.update(buffer.subarray(0,buffer.length-16)),decipher.final()]).toString('utf8');
  }catch(err){
    if(err.status)throw err;
    throw fail(423,'Не удалось расшифровать данные. Разблокируйте правильный ключ.');
  }
}

function eachText(state,fn){
  for(const entry of Array.isArray(state?.history)?state.history:[]){
    if(entry&&typeof entry==='object'){
      if(typeof entry.order==='string')entry.order=fn(entry.order);
      if(typeof entry.text==='string')entry.text=fn(entry.text);
    }
  }
  for(const entry of Array.isArray(state?.news)?state.news:[]){
    if(entry&&typeof entry==='object'&&typeof entry.text==='string')entry.text=fn(entry.text);
  }
  return state;
}

export function encryptState(state,key){
  return eachText(state,text=>encryptText(key,text));
}

export function decryptState(state,key){
  return eachText(state,text=>decryptText(key,text));
}

export function stateHasCiphertext(state){
  let found=false;
  eachText(state,text=>{if(isEncrypted(text))found=true;return text;});
  return found;
}
