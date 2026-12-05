export function allowedEndpoint(value){
  try{
    const url=new URL(value);
    if(url.username||url.password||url.hash)return false;
    return ['https:','http:'].includes(url.protocol);
  }catch{return false;}
}
const PROVIDER_TIMEOUT=Math.max(1000,Number(process.env.PROVIDER_TIMEOUT_MS)||120000);

export async function providerRelay({url,headers,body}) {
  if(!allowedEndpoint(url))throw Object.assign(Error('Нужен HTTP(S)-адрес провайдера без логина, пароля и якоря.'),{status:403});
  const clean=new Headers({'Content-Type':'application/json'});
  for(const [k,v] of Object.entries(headers||{})){
    if(!/^[a-z0-9-]+$/i.test(k) || /^(host|connection|accept-encoding|cookie|proxy-.*|sec-.*|forwarded|x-forwarded-.*|transfer-encoding|content-length)$/i.test(k))throw Error('Недопустимый заголовок.');
    if(typeof v!=='string' || v.length>4096)throw Error('Недопустимое значение заголовка.');
    clean.set(k,v);
  }
  let response;
  try {response=await fetch(url,{method:'POST',redirect:'error',headers:clean,body:JSON.stringify(body),signal:AbortSignal.timeout(PROVIDER_TIMEOUT)});}
  catch(err){
    const timeout=err?.name==='TimeoutError'||err?.name==='AbortError';
    throw Object.assign(Error(timeout?'Провайдер не ответил за '+Math.round(PROVIDER_TIMEOUT/1000)+' секунд.':'Нет ответа от провайдера.'),{status:502});
  }
  const text=await response.text();
  if(!response.ok){
    const detail=providerError(text);
    throw Object.assign(Error('Провайдер вернул HTTP '+response.status+
      (detail?' · '+detail:'')+' ('+safeEndpoint(url)+').'),{status:502});
  }
  try{return JSON.parse(text);}
  catch{throw Object.assign(Error('Провайдер вернул не-JSON ответ ('+safeEndpoint(url)+').'),{status:502});}
}

function safeEndpoint(value){
  try{
    const url=new URL(value);
    return url.origin+url.pathname;
  }catch{return 'адрес провайдера';}
}

function providerError(text){
  const raw=String(text||'').trim();
  if(!raw)return '';
  try{
    const data=JSON.parse(raw);
    const message=data?.error?.message||data?.message||data?.detail;
    if(typeof message==='string'&&message.trim())return message.trim().slice(0,300);
  }catch{}
  return raw.replace(/\s+/g,' ').slice(0,300);
}
