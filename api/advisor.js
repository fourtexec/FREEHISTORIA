import {buildPayload} from '../shared/provider.js';
import {batchPrompt,orderPrompt,parseOrder,parseSkip,pick,skipPrompt} from '../shared/orders.js';
import {advisorPrompt} from '../shared/advisor.js';
import {providerRelay} from './relay.js';
import { gameWorld } from '../shared/world.js';
import { actions, nationName, normalizeAction } from '../shared/game.js';

const ORDER_TIMEOUT=Math.max(1000,Number(process.env.OLLAMA_ORDER_TIMEOUT_MS)||120000);
const CHAT_TIMEOUT=Math.max(1000,Number(process.env.OLLAMA_CHAT_TIMEOUT_MS)||90000);

export async function interpretOrder(game, order, catalog) {
  const model = process.env.OLLAMA_MODEL;
  if (!model) throw Object.assign(Error('На сервере не настроена модель Ollama.'), {status: 422});
  if (typeof order.text !== 'string' || !order.text.trim() || order.text.length > 1000) throw Error('Введите приказ длиной до 1000 символов.');
  const targets = gameWorld(game,catalog).nations.filter(n=>n!==game.nation && !game.members.includes(n));
  const context = { nation: nationName(game.nation), year: game.year, treasury: game.treasury,
    influence: game.influence, stability: game.stability, relations: game.relations, targets,
    annexedRegions: game.annexedRegions||[], history: game.history.slice(-3).map(e=>e.text), order: order.text };
  try {
    const response = await fetch(new URL('/api/chat',process.env.OLLAMA_URL || 'http://127.0.0.1:11434'), {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(ORDER_TIMEOUT),
      body:JSON.stringify({model, stream:false, format:'json', messages:[
        {role:'system',content:'Ты ведущий исторической стратегии. Истолкуй приказ в контексте года и державы. Выбери одно игровое действие: trade (торговля), reform (реформа), diplomacy (посольство), unite (мирная уния), annex (аннексия региона или державы). Для дипломатии, унии и аннексии выбери точное имя target из списка targets. Для annex можно указать точное название region, чтобы аннексировать только регион; без region аннексируется вся держава. Если не уверен в точном названии региона, не указывай region. Напиши 1–2 предложения на русском о том, как приказ был выполнен, и 1–3 короткие новости о том, что произошло в державе после действия. Верни JSON с полями action, target, region, narrative, news. Цифры и изменения границ вычисляет игра.'},
        {role:'user',content:JSON.stringify(context)}
      ]})
    });
    if (!response.ok) throw Error();
    const data = JSON.parse((await response.json()).message.content);
    const action=normalizeAction(data.action);
    if (!Object.hasOwn(actions,action) || typeof data.narrative!=='string' || !data.narrative.trim()) throw Error();
    const clean=value=>typeof value==='string'&&value.trim()?value.trim():undefined;
    const news=Array.isArray(data.news)?data.news.filter(item=>typeof item==='string'&&item.trim()).slice(0,5).map(item=>item.trim().slice(0,600)):undefined;
    return {action, ...(clean(data.target)?{target:clean(data.target)}:{}), ...(clean(data.region)?{region:clean(data.region)}:{}), news:news?.length?news:[data.narrative.trim().slice(0,600)], narrative:data.narrative.trim().slice(0,800)};
  } catch { throw Object.assign(Error('Модель Ollama не ответила корректно. Ход можно повторить.'),{status:503}); }
}

export async function interpretSkip(game, order, catalog) {
  const model = process.env.OLLAMA_MODEL;
  if (!model) throw Object.assign(Error('На сервере не настроена модель Ollama.'), {status: 422});
  try {
    const response = await fetch(new URL('/api/chat',process.env.OLLAMA_URL || 'http://127.0.0.1:11434'), {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(ORDER_TIMEOUT),
      body:JSON.stringify({model, stream:false, format:'json', messages:[
        {role:'system',content:'Ты ведущий исторической стратегии. Игрок пропускает время. Придумай новости и до шести действий, которые будут выполнены. Верни только JSON с полями news (массив строк) и actions (массив объектов action, target, region, text).'},
        {role:'user',content:skipPrompt(game,order,catalog)}
      ]})
    });
    if (!response.ok) throw Error();
    return parseSkip(JSON.parse((await response.json()).message.content));
  } catch { throw Object.assign(Error('Модель Ollama не ответила корректно. Ход можно повторить.'),{status:503}); }
}

export async function providerOrder(cfg,game,order,catalog){
  const skip=order?.action==='skip';
  const payload=buildPayload(cfg,skip?skipPrompt(game,order,catalog):orderPrompt(game,order,catalog));
  if(skip)return parseSkip(await providerRelay(payload),payload.path);
  const answer=parseOrder(await providerRelay(payload),payload.path);
  return {...answer,narrative:answer.narrative||'Приказ исполнен.'};
}

export async function providerOrders(cfg,game,orders,catalog){
  const payload=buildPayload(cfg,batchPrompt(game,orders,catalog));
  return parseSkip(await providerRelay(payload),payload.path);
}

export async function envoyReply(game,partner,text,transcript,cfg=null){
  const context={date:game.date||String(game.year),scenario:game.briefing||'',player:nationName(game.nation),delegation:nationName(partner),
    relations:game.relations.find(r=>r.nation===partner)?.value??25,events:game.history.slice(-4).map(e=>e.text),
    conversation:transcript.slice(-8).map(m=>({speaker:nationName(m.sender),message:m.text})),message:text};
  const role='Ты дипломат указанной державы в вымышленной альтернативной истории. Веди переговоры на русском с учётом даты, отношений и хода разговора. Дай краткий ответ от лица делегации. Можешь предложить условия. Игровые ресурсы и границы меняются только решениями игрока.';
  if(cfg){
    const {url,headers,body,path}=buildPayload(cfg,role+' '+JSON.stringify(context));
    let answer;
    try{answer=pick(await providerRelay({url,headers,body}),path);}
    catch(err){throw Object.assign(Error(err?.message||'Провайдер не ответил. Повторите сообщение или проверьте ключ.'),{status:err?.status||502});}
    if(typeof answer!=='string'||!answer.trim())throw Object.assign(Error('Провайдер не вернул текст ответа делегации.'),{status:502});
    return answer.trim().slice(0,2000);
  }
  if(!process.env.OLLAMA_MODEL)throw Object.assign(Error('Чат с державами доступен только с моделью. Настройте ИИ-провайдера.'),{status:422});
  try{
    const response=await fetch(new URL('/api/chat',process.env.OLLAMA_URL||'http://127.0.0.1:11434'),{
      method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(CHAT_TIMEOUT),
      body:JSON.stringify({model:process.env.OLLAMA_MODEL,stream:false,options:{num_predict:300},messages:[
        {role:'system',content:role},
        {role:'user',content:JSON.stringify(context)}]})
    });
    if(!response.ok)throw Error();
    const answer=(await response.json()).message?.content;
    if(typeof answer!=='string'||!answer.trim())throw Error();
    return answer.trim().slice(0,2000);
  }catch{throw Object.assign(Error('Модель не ответила. Повторите сообщение.'),{status:503});}
}

export async function advisorReply(game,question,transcript=[],cfg=null){
  const prompt=advisorPrompt(game,question,transcript);
  if(cfg){
    const {url,headers,body,path}=buildPayload(cfg,prompt);
    let answer;
    try{answer=pick(await providerRelay({url,headers,body}),path);}
    catch(err){throw Object.assign(Error(err?.message||'Провайдер не ответил. Повторите вопрос или проверьте ключ.'),{status:err?.status||502});}
    if(typeof answer!=='string'||!answer.trim())throw Object.assign(Error('Провайдер не вернул текст совета.'),{status:502});
    return answer.trim().slice(0,2000);
  }
  if(!process.env.OLLAMA_MODEL)throw Object.assign(Error('Чат с ИИ-советником доступен только с моделью. Настройте ИИ-провайдера.'),{status:422});
  try{
    const response=await fetch(new URL('/api/chat',process.env.OLLAMA_URL||'http://127.0.0.1:11434'),{
      method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(CHAT_TIMEOUT),
      body:JSON.stringify({model:process.env.OLLAMA_MODEL,stream:false,options:{num_predict:500},messages:[
        {role:'system',content:'Ты ИИ-советник правителя в исторической стратегии. Отвечай кратко на русском и не меняй состояние игры.'},
        {role:'user',content:prompt}]})
    });
    if(!response.ok)throw Error();
    const answer=(await response.json()).message?.content;
    if(typeof answer!=='string'||!answer.trim())throw Error();
    return answer.trim().slice(0,2000);
  }catch{throw Object.assign(Error('Модель не ответила. Повторите вопрос.'),{status:503});}
}
