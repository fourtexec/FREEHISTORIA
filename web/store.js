import {messageText} from './shared/diplomacy.js';
import {ADVISOR_PARTNER} from './shared/advisor.js';
import { newGame, playTurn } from './shared/game.js';
import {lock as lockVault,restore as restoreVault,unlocked} from './vault.js';

const prefix = 'freehistoria.v1.';
export let account=null;
const sessionKey=()=>prefix+'session.'+endpoint;
const localPrefix=()=>account?prefix+'personal.'+endpoint+'.'+account.id+'.':prefix+'game.';
export const remoteGames=()=>endpoint && account?.settings.storage!=='local';
export const theme=()=>account?.settings.theme||localStorage.getItem(prefix+'theme')||'dark';
export function applyTheme(){
  const mode=theme();
  document.documentElement.dataset.theme=mode==='system'?(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'):mode;
}
export async function setTheme(value){
  if(account)await saveSettings({theme:value});else localStorage.setItem(prefix+'theme',value);
  applyTheme();
}
export async function restoreAccount(){
  account=null;applyTheme();
  if(!endpoint||!localStorage.getItem(sessionKey()))return;
  const base=endpoint;
  try{
    const profile=await request('',undefined,'me');
    if(base===endpoint){account=profile;applyTheme();restoreVault(profile.id);}
  }catch(e){if(e.status===401)localStorage.removeItem(prefix+'session.'+base);else throw e;}
}
export async function authenticate(action,input){
  const base=endpoint;
  const result=await request('/'+action,input,'auth');
  if(base!==endpoint)throw Error('Подключение изменилось.');
  localStorage.setItem(sessionKey(),result.token);account=result.profile;applyTheme();restoreVault(result.profile.id);
}
export async function signOut(){
  await request('/logout',{},'auth');
  localStorage.removeItem(sessionKey());account=null;lockVault();applyTheme();
}
export function challenge(){return request('/challenge',undefined,'auth');}
export async function saveSettings(patch){
  const base=endpoint,id=account?.id;
  const result=await request('',patch,'me');
  if(base===endpoint && id===account?.id)account=result;
  return result;
}
export function accountOrder(game,order,provider){
  const {year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions}=game;
  const history=(game.history||[]).slice(-3).map(({date,year:eventYear,action,text})=>({date,year:eventYear,action,text}));
  return request('/order',{game:{year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history},order,provider},'me');
}
export function accountOrders(game,orders,provider){
  const {year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions}=game;
  const history=(game.history||[]).slice(-3).map(({date,year:eventYear,action,text})=>({date,year:eventYear,action,text}));
  return request('/order',{game:{year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history},orders,provider},'me');
}
export function accountChat(game,partner,text,transcript,provider){
  const {year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history,briefing,date}=game;
  return request('/chat',{game:{year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history,briefing,date},partner,text,transcript,provider},'me');
}
export function accountAdvisor(game,question,transcript,provider){
  const {year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history,briefing,date,objective,roads,academies,news}=game||{};
  const body={game:{year,mapYear,mapSource,nation,members,relations,treasury,stability,influence,annexedRegions,history,briefing,date,objective,roads,academies,news},question,transcript};
  if(provider)body.provider=provider;
  return request('/advisor',body,'me');
}
export async function readVault(){return (await request('/vault',undefined,'me')).envelope;}
export async function writeVault(envelope){return (await request('/vault',{envelope},'me')).envelope;}
export async function readPublicKey(){return (await request('/key',undefined,'me')).publicKey;}
export async function writePublicKey(publicKey){return (await request('/key',{publicKey},'me')).publicKey;}
let endpoint = '';
export let freeOrders = false;
export const apiUrl = () => endpoint;
export function initStore(config) {
  endpoint = localStorage.getItem(prefix+'endpoint') ?? (config.sameOrigin?location.origin:config.apiUrl) ?? '';
}
export async function health(url = endpoint) {
  const base = new URL(url);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('Введите адрес HTTP(S) без параметров и пароля.');
  if (location.protocol === 'https:' && base.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(base.hostname)) throw Error('Для этой панели нужен HTTPS-адрес сервера.');
  const clean = base.href.replace(/\/+$/, '');
  const response = await fetch(clean + '/v1/health', {signal: AbortSignal.timeout(5000)});
  const data = await response.json();
  if (!response.ok || data.service !== 'FreeHISTORIA') throw Error('Сервер FreeHISTORIA не ответил.');
  return { url: clean, freeOrders: data.freeOrders === true };
}
export async function refreshCapabilities() {
  const base = endpoint;
  const result = await health(base);
  if (base === endpoint) freeOrders = result.freeOrders;
}
export async function configure(url) {
  const server = url ? await health(url) : null;
  const next = server?.url || '';
  freeOrders = server?.freeOrders || false;
  localStorage.setItem(prefix+'endpoint', next);
  endpoint = next;
  await restoreAccount();
}
function token() {
  return localStorage.getItem(sessionKey()) || '';
}
async function request(path, body, resource='campaigns', method, key) {
  const session=token();
  const content=key!==undefined?key:(resource==='campaigns'?unlocked()?.content||'':'');
  let response;
  try {
    response = await fetch(endpoint + '/v1/' + resource + path, {
      method: method || (body ? 'POST' : 'GET'), signal: AbortSignal.timeout(['order','skip'].includes(body?.action)||path.includes('/chat')||path.includes('/advisor')||path==='/order'||resource==='provider'?130000:10000),
      headers: {...(session?{Authorization:'Bearer '+session}:{}), ...(body ? {'Content-Type':'application/json'} : {}), ...(content?{'X-Content-Key':content}:{})},
      body: body ? JSON.stringify(body) : undefined
    });
  } catch { throw Error('Не удалось связаться с API. Проверьте подключение в настройках.'); }
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error || 'Ошибка API.'),{status:response.status});
  return result;
}
function save(game) {
  localStorage.setItem(localPrefix()+game.id, JSON.stringify({...game, updated: Date.now()}));
  return game;
}
export async function listGames() {
  if (remoteGames()) return request('');
  return Object.keys(localStorage).filter(k=>k.startsWith(localPrefix()))
    .map(k=>JSON.parse(localStorage.getItem(k))).sort((a,b)=>b.updated-a.updated);
}
export async function readGame(id) {
  if (remoteGames()) return request('/'+encodeURIComponent(id));
  const data = localStorage.getItem(localPrefix()+id);
  if (!data) throw Error('Кампания не найдена.');
  return JSON.parse(data);
}
export async function createGame(input, catalog) {
  if (remoteGames()) return request('', input);
  return save(newGame(input, catalog, input.id));
}
export async function deleteGame(id) {
  if (remoteGames()) return request('/'+encodeURIComponent(id), undefined, 'campaigns', 'DELETE');
  await navigator.locks.request(localPrefix()+id, () => localStorage.removeItem(localPrefix()+id));
  return {ok:true,id};
}
export async function nextTurn(id, order, catalog) {
  if (remoteGames()) return request('/'+encodeURIComponent(id)+'/turns', order);
  return navigator.locks.request(localPrefix()+id, async () => save(playTurn(await readGame(id), order, catalog)));
}

export function roomRequest(path='',body,method,key) {
  if (!endpoint) throw Error('Подключите общий сервер в настройках.');
  if (!account) throw Error('Войдите в аккаунт, чтобы играть на общем сервере.');
  const id=/^\/([^/?]+)/.exec(path)?.[1];
  const content=key!==undefined?key:(id?unlocked()?.rooms?.[decodeURIComponent(id)]||'':'');
  return request(path,body,'rooms',method,content);
}

export function authToken(){return token();}

export function relayRequest(body) {
  if (!endpoint) throw Error('Для этого режима подключите игровой сервер.');
  if (!account) throw Error('Войдите в аккаунт, чтобы использовать ИИ-провайдера на сервере.');
  return request('',body,'provider');
}

export function requestId() {
  if(crypto.randomUUID)return crypto.randomUUID();
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=bytes[6]&15|64;bytes[8]=bytes[8]&63|128;
  const hex=Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

export async function conversation(game,partner,text,room=false,provider=null){
  const path='/'+encodeURIComponent(game.id)+'/chat?'+new URLSearchParams({partner});
  const body=text===undefined?undefined:{text:messageText(text),...(provider?{provider}:{})};
  if(room)return roomRequest(path,body);
  if(remoteGames())return request(path,body);
  throw Error('Чат с державами доступен только с моделью. Подключите сервер и настройте ИИ-провайдера.');
}
const localAdvisorKey=game=>prefix+'advisor.'+endpoint+'.'+(account?.id||'guest')+'.'+game.id;
export async function advisor(game,text,room=false,provider=null){
  const body=text===undefined?undefined:{text:messageText(text),...(provider?{provider}:{})};
  if(room)return roomRequest('/'+encodeURIComponent(game.id)+'/advisor',body);
  if(remoteGames())return request('/'+encodeURIComponent(game.id)+'/advisor',body);
  const key=localAdvisorKey(game);
  let entries=[];
  try{const stored=JSON.parse(sessionStorage.getItem(key)||'[]');if(Array.isArray(stored))entries=stored;}catch{}
  if(text===undefined)return entries;
  if(!account)throw Error('Войдите в аккаунт, чтобы спросить ИИ-советника в локальной кампании.');
  if(!provider)throw Error('Разблокируйте или настройте ИИ-провайдера, чтобы советник отвечал.');
  const question=messageText(text);
  const result=await accountAdvisor(game,question,entries.slice(-20),provider);
  const next=[...entries,{id:Date.now(),sender:game.nation,text:question},{id:Date.now()+1,sender:ADVISOR_PARTNER,text:result.reply}];
  sessionStorage.setItem(key,JSON.stringify(next.slice(-100)));
  return next;
}

export const presetRequest=(path='',body)=>request(path,body,'presets');
export const draftKey=()=>prefix+'drafts.'+JSON.stringify([endpoint,account?.id||'guest']);
