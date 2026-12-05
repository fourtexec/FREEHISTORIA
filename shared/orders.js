import {actions,normalizeAction} from './game.js';
import {gameWorld} from './world.js';

export function orderPrompt(game,order,catalog){
  if (typeof order.text!=='string' || !order.text.trim() || order.text.length>1000)throw Error('Введите приказ длиной до 1000 символов.');
  const members=game.members||[];
  const targets=gameWorld(game,catalog).nations.filter(n=>n!==game.nation && !members.includes(n));
  return 'Историческая стратегия. Верни только JSON {"action":"trade|reform|diplomacy|unite|annex|skip","target":"имя державы","region":"регион, если нужен","narrative":"1–2 предложения","news":["1–3 новости о том, что произошло в державе после действия"],"interval":"day|week|month|quarter|year","actions":[{"action":"trade|reform|diplomacy|unite|infrastructure|academy|relief|wait|annex","target":"имя державы","region":"регион, если нужен","text":"пояснение"}]}. Выбери одно действие. Для дипломатии, унии и аннексии используй имя target из списка targets. Для annex можно указать точное название region, чтобы аннексировать только регион; без region аннексируется вся держава. Если не уверен в точном названии региона, не указывай region. Если игрок просит пропустить время, верни action:"skip", interval, news и до 6 действий в actions; если действий нет, оставь actions пустым. '+JSON.stringify({nation:game.nation,year:game.year,treasury:game.treasury,stability:game.stability,relations:game.relations,annexedRegions:game.annexedRegions||[],targets,order:order.text});
}
export function batchPrompt(game,orders,catalog){
  const list=(Array.isArray(orders)?orders:[]).map(item=>typeof item==='string'?item:item?.text)
    .filter(text=>typeof text==='string'&&text.trim()).map(text=>text.trim());
  if(!list.length)throw Error('Добавьте хотя бы один приказ.');
  if(list.some(text=>text.length>1000))throw Error('Каждый приказ должен быть не длиннее 1000 символов.');
  const members=game.members||[];
  const targets=gameWorld(game,catalog).nations.filter(n=>n!==game.nation && !members.includes(n));
  return 'Историческая стратегия. Игрок за один ход отдал несколько приказов. Выполни их все по порядку, объединяя повторяющиеся и укладываясь не более чем в шесть действий. Верни только JSON {"actions":[{"action":"trade|reform|diplomacy|unite|infrastructure|academy|relief|wait|annex","target":"имя державы","region":"регион, если нужен","text":"короткое пояснение"}],"news":["1–3 новости о том, что произошло в державе"],"narrative":"1–2 предложения"}. Для дипломатии, унии и аннексии используй точное имя target из targets. Для annex можно указать region, чтобы аннексировать только регион. Не возвращай skip: время уже пропускается хозяином. Учитывай казну, стабильность и отношения. '+JSON.stringify({nation:game.nation,year:game.year,treasury:game.treasury,stability:game.stability,influence:game.influence,relations:game.relations,annexedRegions:game.annexedRegions||[],targets,orders:list});
}
export function skipPrompt(game,order,catalog){
  const members=game.members||[];
  const targets=gameWorld(game,catalog).nations.filter(n=>n!==game.nation && !members.includes(n));
  const interval=typeof order.interval==='string'&&order.interval?order.interval:'year';
  return 'Историческая стратегия. Игрок пропускает время ('+interval+'). Придумай 1–3 новости о том, что произошло в его державе и мире за этот период, и до 6 действий, которые будут выполнены как его решения. Верни только JSON {"news":["..."],"actions":[{"action":"trade|reform|diplomacy|unite|infrastructure|academy|relief|wait|annex","target":"имя державы","region":"регион, если нужен","text":"короткое пояснение"}]}. Если действий нет, верни пустой actions; игра сама добавит wait. Для дипломатии, унии и аннексии используй target из targets. Не предлагай больше одной аннексии, не превышай казну и учитывай отношения. '+JSON.stringify({nation:game.nation,year:game.year,interval,treasury:game.treasury,stability:game.stability,influence:game.influence,relations:game.relations,annexedRegions:game.annexedRegions||[],targets,history:(game.history||[]).slice(-3).map(entry=>entry.text)});
}
export function pick(result,path){
  return path.split('.').filter(Boolean).reduce((obj,key)=>obj?.[key],result);
}
const clean=value=>{
  if(value===undefined||value===null)return undefined;
  if(typeof value!=='string')throw Error();
  const text=value.trim();
  return text||undefined;
};
function answerObject(result,path){
  const raw=pick(result,path);
  return typeof raw==='string'?JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g,'')):raw;
}
function newsTexts(value){
  const list=Array.isArray(value)?value:[value],out=[];
  for(const entry of list){
    const text=typeof entry==='string'?entry:entry?.text;
    if(typeof text==='string'&&text.trim())out.push(text.trim().slice(0,600));
    if(out.length>=5)break;
  }
  return out;
}
function parseAction(answer){
  let action=answer?.action, target=clean(answer?.target), region=clean(answer?.region??answer?.province??answer?.territory);
  const annex=answer?.annex, current=normalizeAction(action);
  if(annex && (!action || ['annex','unite'].includes(current))){
    action='annex';
    if(typeof annex==='string')target=clean(annex)??target;
    else if(annex&&typeof annex==='object'){
      target=clean(annex.target)??target;
      region=clean(annex.region??annex.province??annex.territory)??region;
    }
  }
  action=normalizeAction(action);
  if(typeof action!=='string' || !Object.hasOwn(actions,action))throw Error();
  return {action,...(target?{target}:{}),...(region?{region}:{})};
}
export function parseOrder(result,path=''){
  try{
    const answer=answerObject(result,path);
    if(normalizeAction(answer?.action)==='skip')return parseSkip(result,path);
    const action=parseAction(answer);
    let news=newsTexts(answer?.news??answer?.events);
    if(!news.length)news=newsTexts(answer?.narrative);
    const narrative=typeof answer?.narrative==='string'&&answer.narrative.trim()?answer.narrative.trim().slice(0,800):undefined;
    return {...action,...(narrative?{narrative}:{}),...(news.length?{news}:{})};
  }catch{throw Error('Провайдер не вернул распознаваемое игровое действие. Проверьте формат ответа.');}
}
export function parseSkip(result,path=''){
  try{
    const answer=answerObject(result,path);
    const action=normalizeAction(answer?.action);
    const source=Array.isArray(answer?.actions)?answer.actions:Array.isArray(answer?.orders)?answer.orders:action&&action!=='skip'?[answer]:[];
    const orders=source.slice(0,6).map(item=>{
      const text=typeof item?.text==='string'&&item.text.trim()?item.text.trim().slice(0,1000):undefined;
      return {...parseAction(item),...(text?{text}:{})};
    });
    let news=newsTexts(answer?.news??answer?.events);
    if(!news.length)news=newsTexts(answer?.narrative);
    return {action:'plan',orders:orders.length?orders:[{action:'wait'}],...(news.length?{news}:{})};
  }catch{throw Error('Провайдер не вернул корректный план пропуска времени. Проверьте формат ответа.');}
}
