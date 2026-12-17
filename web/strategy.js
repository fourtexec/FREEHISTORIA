import {ADVISOR_PARTNER} from './shared/advisor.js';
import {nationName} from './shared/game.js';
import {intervals} from './shared/calendar.js';
import {conversation,advisor} from './store.js';

export const intervalOptions=Object.entries(intervals).map(([key,name])=>'<option value="'+key+'" '+(key==='year'?'selected':'')+'>'+name+'</option>').join('');

export function setupBoardTools(root,{game,catalog,partners,nations,onFind,room=false,chat=false,provider=null,aiPartners=null,hostAnswers=false,advisor:advisorConfig=null}){
  const form=root.querySelector('#diplomatic-form'),select=form.elements.partner,log=form.querySelector('.transcript');
  const error=form.querySelector('.error');
  if(room&&hostAnswers){
    const hint=form.querySelector('.hint');
    if(hint)hint.textContent='Личная переписка с игроками комнаты и ИИ-державами. В этой комнате ответы ИИ-держав готовит браузер хозяина за его счёт.';
  }
  const order=(a,b)=>nationName(a).localeCompare(nationName(b),'ru');
  const aiList=aiPartners||(chat?partners:[]),aiSet=new Set(aiList);
  for(const n of [...new Set([...partners,...aiList])].sort(order))
    select.add(new Option((aiSet.has(n)?'ИИ · ':'')+nationName(n),n));
  const available=room||chat;
  form.querySelector('button').disabled=!select.length||!available;
  form.elements.message.disabled=!available;
  if(!select.length)error.textContent='Нет доступных собеседников.';
  else if(!available)error.textContent='Чат с державами доступен только с моделью. Настройте или разблокируйте ИИ-провайдера.';
  let request=0,loading=false;
  async function update(text){
    if(!select.value||!available)return;
    const revision=++request,partner=select.value;
    const entries=await conversation(game,partner,text,room,aiSet.has(partner)?provider:null);
    if(revision!==request||!form.isConnected)return;
    const fragment=document.createDocumentFragment();
    for(const entry of entries){
      const p=document.createElement('p'),who=document.createElement('b');
      who.textContent=entry.sender===game.nation?'Вы':nationName(entry.sender);
      p.append(who,document.createTextNode(entry.text));fragment.append(p);
    }
    const atEnd=log.scrollHeight-log.scrollTop-log.clientHeight<5;
    log.replaceChildren(fragment);
    if(atEnd||text)log.scrollTop=log.scrollHeight;
  }
  select.onchange=()=>{log.replaceChildren();error.textContent='';refresh().catch(()=>{});};
  root.querySelector('[data-sheet=chat]').addEventListener('click',()=>{refresh().catch(()=>{});});
  form.onsubmit=async e=>{
    e.preventDefault();if(loading)return;
    loading=true;const btn=form.querySelector('button');btn.disabled=true;select.disabled=true;
    try{await update(form.elements.message.value);form.elements.message.value='';error.textContent='';}
    catch(e){error.textContent=e.message;}finally{loading=false;btn.disabled=!select.length||!available;select.disabled=false;}
  };

  const advisorForm=root.querySelector('#advisor-form');
  const advisorLog=advisorForm?.querySelector('.transcript');
  const advisorError=advisorForm?.querySelector('.error');
  const advisorInput=advisorForm?.elements.question;
  const advisorButton=advisorForm?.querySelector('button');
  const advisorHint=advisorForm?.querySelector('.hint');
  const advisorAvailable=Boolean(advisorConfig?.available);
  if(advisorHint&&advisorConfig?.hint)advisorHint.textContent=advisorConfig.hint;
  if(advisorInput)advisorInput.disabled=!advisorAvailable;
  if(advisorButton)advisorButton.disabled=!advisorAvailable;
  let advisorRequest=0,advisorSubmitting=false;
  async function updateAdvisor(text){
    if(!advisorForm||!advisorForm.isConnected)return;
    const revision=++advisorRequest;
    const entries=await advisor(game,text,room,provider);
    if(revision!==advisorRequest||!advisorForm.isConnected)return;
    const fragment=document.createDocumentFragment();
    for(const entry of entries||[]){
      const p=document.createElement('p'),who=document.createElement('b');
      who.textContent=entry.sender===game.nation?'Вы':entry.sender===ADVISOR_PARTNER?'ИИ-советник':nationName(entry.sender);
      p.append(who,document.createTextNode(entry.text));fragment.append(p);
    }
    const atEnd=advisorLog.scrollHeight-advisorLog.scrollTop-advisorLog.clientHeight<5;
    advisorLog.replaceChildren(fragment);
    if(atEnd||text)advisorLog.scrollTop=advisorLog.scrollHeight;
  }
  if(advisorForm){
    root.querySelector('[data-sheet=advisor]').addEventListener('click',()=>{
      if(advisorForm.closest('section').hidden)return;
      updateAdvisor().catch(e=>{if(advisorForm.isConnected)advisorError.textContent=e.message;});
    });
    advisorForm.onsubmit=async e=>{
      e.preventDefault();
      if(advisorSubmitting)return;
      if(!advisorAvailable){
        advisorError.textContent=advisorConfig?.hint||'Чат с ИИ-советником недоступен.';
        return;
      }
      const question=advisorInput.value.trim();
      if(!question){advisorError.textContent='Введите вопрос советнику.';return;}
      advisorSubmitting=true;
      const label=advisorButton.textContent;
      advisorButton.disabled=true;advisorInput.disabled=true;advisorError.textContent='';advisorButton.textContent='Советник думает…';
      try{
        await updateAdvisor(question);
        advisorInput.value='';
      }catch(e){advisorError.textContent=e.message;}
      finally{
        advisorSubmitting=false;
        if(advisorForm.isConnected){
          advisorButton.textContent=label;
          advisorButton.disabled=!advisorAvailable;advisorInput.disabled=!advisorAvailable;
        }
      }
    };
  }

  async function refresh(){
    const tasks=[];
    if(available&&!loading&&form.isConnected&&!form.closest('section').hidden)
      tasks.push(update().catch(e=>{if(form.isConnected)error.textContent=e.message;}));
    if(advisorForm&&advisorForm.isConnected&&!advisorForm.closest('section').hidden&&!advisorSubmitting)
      tasks.push(updateAdvisor().catch(e=>{if(advisorForm.isConnected)advisorError.textContent=e.message;}));
    await Promise.all(tasks);
  }

  const search=root.querySelector('#nation-search'),results=root.querySelector('#nation-results');
  const sorted=[...nations].sort(order);
  function filter(){
    const term=search.value.trim().toLocaleLowerCase('ru');results.replaceChildren();
    for(const n of sorted.filter(n=>(nationName(n)+' '+n).toLocaleLowerCase('ru').includes(term)).slice(0,30)){
      const b=document.createElement('button');b.type='button';b.textContent=nationName(n);b.onclick=()=>onFind(n);results.append(b);
    }
    if(!results.childElementCount)results.textContent='Держава не найдена.';
  }
  search.oninput=filter;filter();
  return refresh;
}
