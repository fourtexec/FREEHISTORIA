function endpoint(rawUrl, model) {
  const value=String(rawUrl??'').trim().replace('{model}',encodeURIComponent(String(model??'').trim()));
  const url=new URL(value);
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Нужен HTTP(S) endpoint без логина, пароля и якоря.');
  return url.href;
}
export function providerConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Настройте ИИ-провайдера.');
  const cfg = {};
  for (const key of ['type', 'url', 'model', 'header', 'prefix', 'template', 'path', 'key']) if (typeof input[key] === 'string') cfg[key] = input[key];
  if (cfg.key === undefined) cfg.key = '';
  for (const key of ['type', 'url', 'model', 'header', 'prefix', 'path']) if (typeof cfg[key] === 'string') cfg[key] = cfg[key].trim();
  if (!['chat', 'gemini', 'anthropic', 'custom'].includes(cfg.type) || !cfg.model ||
      !cfg.url || cfg.key.length > 4096) throw Error('Укажите протокол, модель и адрес запроса.');
  return cfg;
}
export function buildPayload(config,prompt) {
  config=providerConfig(config);
  const headers={'Content-Type':'application/json'};
  const model=config.model, key=config.key||'';
  let body, path;
  if(config.type==='anthropic'){
    if(key)headers['x-api-key']=key;
    headers['anthropic-version']='2023-06-01';
    body={model,max_tokens:700,messages:[{role:'user',content:prompt}]};path='content.0.text';
  }else if(config.type==='gemini'){
    if(key)headers['x-goog-api-key']=key;
    body={contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json'}};path='candidates.0.content.parts.0.text';
  }else if(config.type==='custom'){
    if(key){
      if(!/^[a-zA-Z0-9-]+$/.test(config.header))throw Error('Проверьте имя заголовка авторизации.');
      headers[config.header]=(config.prefix?config.prefix+' ':'')+key;
    }
    body=JSON.parse(config.template,(_,v)=>typeof v==='string'?v.replace(/\{\{(prompt|model)\}\}/g,(_,name)=>name==='model'?model:prompt):v);
    path=config.path;
  }else{
    if(key)headers.Authorization='Bearer '+key;
    body={model,messages:[{role:'user',content:prompt}]};path='choices.0.message.content';
  }
  return {url:endpoint(config.url,model),headers,body,path};
}
