import {buildPayload} from './shared/provider.js';
import {pick} from './shared/orders.js';
import {relayRequest,account,accountOrder,accountOrders,accountChat,accountAdvisor,readVault,writeVault} from './store.js';
import {unlocked,lock,createEnvelope,openEnvelope,reseal} from './vault.js';
import {ensureKeys} from './keys.js';

const storage='freehistoria.provider.v1';
const ready=cfg=>cfg&&typeof cfg.model==='string'&&cfg.model.trim()?cfg:null;
export const provider=()=>ready(account?unlocked()?.provider:JSON.parse(sessionStorage.getItem(storage)||'null'));
const presets={
  chat:{url:'https://api.openai.com/v1/chat/completions',label:'Chat Completions / совместимый API'},
  anthropic:{url:'https://api.anthropic.com/v1/messages',label:'Anthropic Messages'},
  gemini:{url:'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',label:'Google Gemini'},
  custom:{url:'',label:'Произвольный JSON API'}
};

function unlock(panel,envelope,reload,refresh){
  panel.innerHTML=`<p class="hint">${envelope?'Ключ лежит на сервере только шифротекстом. Введите пароль аккаунта, чтобы открыть его в этом браузере.':'Ключ будет зашифрован в этом браузере паролем аккаунта. На сервер уйдёт только шифротекст.'}</p>
    <form id="vault-form"><label>Пароль аккаунта<input name="password" type="password" autocomplete="current-password" minlength="10" maxlength="128" required></label>
    <p class="error" role="alert"></p><button class="primary">${envelope?'Открыть хранилище':'Создать хранилище'}</button></form>`;
  const form=panel.querySelector('#vault-form');
  form.onsubmit=async e=>{
    e.preventDefault();
    const password=form.elements.password.value;
    try{
      let next=envelope;
      if(envelope){await openEnvelope(account.id,envelope,password);await ensureKeys();refresh();}
      else{next=await createEnvelope(account.id,password,{});await writeVault(next);await ensureKeys();}
      reload();
    }catch(err){
      if(!envelope)lock();
      form.querySelector('.error').textContent=err.message;
    }
  };
}

function form(panel,cfg,after){
  panel.innerHTML=`<form id="provider-form">
    <label>Протокол<select name="type"></select></label><label>Адрес запроса<input name="url" required placeholder="https://api.openai.com/v1/chat/completions"></label><small>Укажите полный путь запроса, а не базу API. OpenAI-совместимые: …/v1/chat/completions; Gemini: адрес должен содержать {model}; OpenRouter: модель вида vendor/model. По HTTP ключ и трафик идут открытым текстом.</small>
    <label>Модель<input name="model" required placeholder="Идентификатор модели"></label><small>Для Gemini — gemini-…, для Anthropic — claude-…</small>
    <label>Личный API-ключ<input name="key" type="password" autocomplete="off"></label><small>Оставьте пустым, если сервер не требует ключ.</small>
    <div id="custom-provider"><label>Заголовок ключа<input name="header"></label><label>Префикс ключа<input name="prefix"></label>
    <label>Тело запроса JSON<textarea name="template" rows="4"></textarea></label><small>{{prompt}} и {{model}} заменяются в строках JSON.</small>
    <label>Путь к тексту в ответе<input name="path"></label></div>
    <p class="hint">${account?'Ключ шифруется в браузере и хранится на сервере только шифротекстом. При запросе браузер отправляет ключ серверу, и он использует его в памяти, не сохраняя.':'Ключ хранится только в этой вкладке. Серверный ИИ и общий сервер доступны после входа в аккаунт.'}</p>
    <p class="hint" id="provider-test" role="status" aria-live="polite"></p><p class="error" role="alert"></p><button class="primary">Сохранить провайдера</button><button type="button" id="test-provider" class="text-action">Проверить подключение</button>${account?'<button type="button" id="lock-key" class="text-action">Заблокировать</button>':''}<button type="button" id="forget-key" class="text-action">Удалить ключ</button></form>`;
  const box=panel.querySelector('#provider-form'),f=box.elements;
  for(const [key,preset] of Object.entries(presets))f.type.add(new Option(preset.label,key));
  const defaults={header:'Authorization',prefix:'Bearer',template:'{"model":"{{model}}","prompt":"{{prompt}}"}',path:'text',...cfg};
  for(const [k,v] of Object.entries(defaults)) if(f.namedItem(k))f.namedItem(k).value=v;
  const custom=panel.querySelector('#custom-provider');
  const test=panel.querySelector('#provider-test'),error=box.querySelector('.error');
  const clear=()=>{test.textContent='';error.textContent='';};
  const sync=()=>{custom.hidden=f.type.value!=='custom';};
  f.url.addEventListener('input',()=>{if(cfg.url && f.url.value!==cfg.url && f.key.value===cfg.key)f.key.value='';clear();});
  box.addEventListener('input',clear);
  sync();f.type.onchange=()=>{f.url.value=presets[f.type.value].url;f.key.value='';sync();clear();};
  const testButton=panel.querySelector('#test-provider');
  testButton.onclick=async()=>{
    clear();testButton.disabled=true;testButton.textContent='Проверяю…';
    try{
      const input=Object.fromEntries(new FormData(box));
      const payload=buildPayload(input,'Ответь JSON: {"ok":true}');
      const answer=pick(await relayRequest(payload),payload.path);
      if(typeof answer!=='string'||!answer.trim())
        throw Error('Провайдер ответил, но текст не найден по пути "'+payload.path+'". Проверьте протокол и путь к ответу.');
      test.textContent='Провайдер ответил успешно. Подключение работает.';
    }catch(err){error.textContent=err.message;}
    finally{testButton.disabled=false;testButton.textContent='Проверить подключение';}
  };
  panel.querySelector('#forget-key').onclick=async()=>{
    try{
      if(account){
        // Удаляем только ключ провайдера: ключ шифрования и ключи комнат
        // нельзя потерять, иначе сохранённые данные станут нечитаемыми.
        const {provider:ignored,...rest}=unlocked()||{};
        await writeVault(await reseal(rest));
      }else sessionStorage.removeItem(storage);
      after();
    }catch(err){box.querySelector('.error').textContent=err.message;}
  };
  const lockButton=panel.querySelector('#lock-key');
  if(lockButton)lockButton.onclick=()=>{lock();after();};
  box.onsubmit=async e=>{
    e.preventDefault();
    try{
      const input=Object.fromEntries(new FormData(box));
      for(const key of ['type','url','model','header','prefix','path']) if(typeof input[key]==='string')input[key]=input[key].trim();
      buildPayload(input,'Проверка формата');
      if(!account)sessionStorage.setItem(storage,JSON.stringify(input));
      else{
        await writeVault(await reseal({...unlocked(),provider:input}));
      }
      after();
    }catch(err){error.textContent=err.message;}
  };
}

export function providerSettings(open,after,refresh=()=>{}){
  open('Личный ИИ-провайдер','<div id="provider-panel"></div>');
  const panel=()=>document.querySelector('#provider-panel');
  const render=(cfg,envelope)=>{
    if(!account)return form(panel(),cfg,after);
    const state=unlocked();
    if(state)return form(panel(),state.provider||{},after);
    unlock(panel(),envelope,load,refresh);
  };
  async function load(){
    panel().innerHTML='<p class="hint">Загрузка хранилища…</p>';
    try{render(null,await readVault());}
    catch(err){panel().innerHTML='<p class="error" role="alert"></p>';panel().querySelector('.error').textContent=err.message;}
  }
  if(!account)render(provider()||{type:'chat',url:presets.chat.url},null);
  else load();
}

export async function resolvePersonalOrder(game,order,catalog) {
  const cfg=provider();
  if(!['order','skip'].includes(order.action) || !cfg)return order;
  if(!account)throw Error('Войдите в аккаунт, чтобы использовать ИИ-провайдера.');
  const answer=await accountOrder(game,order,cfg);
  if(order.action==='skip'){
    return {...order,action:'plan',orders:answer.orders?.length?answer.orders:[{action:'wait'}],...(answer.news?.length?{news:answer.news}:{})};
  }
  const merged={...order,...answer};
  if(answer.action==='annex'&&!answer.target)delete merged.target;
  return merged;
}

export async function resolvePersonalOrders(game,orders,catalog) {
  const cfg=provider();
  if(!cfg)throw Error('Подключите ИИ-провайдера или разблокируйте ключ.');
  const list=(Array.isArray(orders)?orders:[]).map(item=>typeof item==='string'?item:item?.text)
    .filter(text=>typeof text==='string'&&text.trim()).map(text=>text.trim());
  if(!list.length)return {action:'plan',orders:[{action:'wait'}]};
  if(!account)throw Error('Войдите в аккаунт, чтобы использовать ИИ-провайдера.');
  return accountOrders(game,list,cfg);
}

export async function resolvePersonalChat(game,partner,text,transcript) {
  const cfg=provider();
  if(!cfg)throw Error('Разблокируйте ИИ-провайдера, чтобы отвечать за ИИ-державы.');
  if(!account)throw Error('Войдите в аккаунт, чтобы использовать ИИ-провайдера.');
  return (await accountChat(game,partner,text,transcript,cfg)).reply;
}

export async function resolvePersonalAdvisor(game,question,transcript) {
  const cfg=provider();
  if(!cfg)throw Error('Разблокируйте ИИ-провайдера, чтобы советник отвечал.');
  if(!account)throw Error('Войдите в аккаунт, чтобы использовать ИИ-провайдера.');
  return (await accountAdvisor(game,question,transcript,cfg)).reply;
}
