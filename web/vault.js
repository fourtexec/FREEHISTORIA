const prefix='freehistoria.vault.unlock.v1.';
const encoder=new TextEncoder(),decoder=new TextDecoder();
const aad=encoder.encode('freehistoria.vault.v1');
const iterations=310000;
let current=null;

const bytes=value=>value instanceof Uint8Array?value:new Uint8Array(value);
function base64(value){
  const view=bytes(value);
  let text='';
  for(let i=0;i<view.length;i+=0x8000)text+=String.fromCharCode(...view.subarray(i,i+0x8000));
  return btoa(text);
}
const unbase64=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));

function available(){
  if(!globalThis.crypto?.subtle)throw Error('Для шифрования ключа нужен HTTPS или localhost. Откройте панель по защищённому адресу.');
}

export const unlocked=()=>current?.payload||null;

export function restore(account){
  current=null;
  try{
    const saved=JSON.parse(sessionStorage.getItem(prefix+account)||'null');
    if(saved?.envelope&&saved.raw&&saved.payload)current={account,envelope:saved.envelope,raw:saved.raw,payload:saved.payload,key:null};
  }catch{}
  return unlocked();
}

export function lock(){
  if(current)sessionStorage.removeItem(prefix+current.account);
  current=null;
}

function remember(){
  if(!current)return;
  sessionStorage.setItem(prefix+current.account,JSON.stringify({envelope:current.envelope,raw:current.raw,payload:current.payload}));
}

async function derive(password,salt,count){
  const material=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:count,hash:'SHA-256'},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}

async function seal(key,text){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,encoder.encode(text));
  return {iv:base64(iv),data:base64(data)};
}

async function open(key,box){
  return decoder.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:unbase64(box.iv),additionalData:aad},key,unbase64(box.data)));
}

function valid(envelope){
  const text=value=>typeof value==='string'&&value.length<=16384&&/^[A-Za-z0-9+/]+={0,2}$/.test(value);
  const count=envelope?.kdf?.iterations;
  return envelope?.v===1&&Number.isInteger(count)&&count>=100000&&count<=1000000&&
    text(envelope.kdf.salt)&&text(envelope.wrap?.iv)&&text(envelope.wrap?.data)&&
    text(envelope.payload?.iv)&&text(envelope.payload?.data);
}

export async function createEnvelope(account,password,payload){
  available();
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt','decrypt']);
  const raw=base64(await crypto.subtle.exportKey('raw',key));
  const wrap=await seal(await derive(password,salt,iterations),raw);
  const envelope={v:1,kdf:{salt:base64(salt),iterations},wrap,payload:await seal(key,JSON.stringify(payload))};
  current={account,envelope,raw,key,payload};
  remember();
  return envelope;
}

export async function openEnvelope(account,envelope,password){
  available();
  if(!valid(envelope))throw Error('Хранилище ключа повреждено.');
  let key;
  try{
    const raw=await open(await derive(password,unbase64(envelope.kdf.salt),envelope.kdf.iterations),envelope.wrap);
    key=await crypto.subtle.importKey('raw',unbase64(raw),'AES-GCM',true,['encrypt','decrypt']);
  }catch{throw Error('Неверный пароль или повреждённое хранилище.');}
  let payload;
  try{payload=JSON.parse(await open(key,envelope.payload));}
  catch{throw Error('Неверный пароль или повреждённое хранилище.');}
  current={account,envelope,raw:base64(await crypto.subtle.exportKey('raw',key)),key,payload};
  remember();
  return payload;
}

async function currentKey(){
  if(current.key)return current.key;
  current.key=await crypto.subtle.importKey('raw',unbase64(current.raw),'AES-GCM',true,['encrypt','decrypt']);
  return current.key;
}

export async function reseal(payload){
  if(!current)throw Error('Сначала откройте хранилище ключа паролем.');
  const envelope={...current.envelope,payload:await seal(await currentKey(),JSON.stringify(payload))};
  current={...current,envelope,payload};
  remember();
  return envelope;
}
