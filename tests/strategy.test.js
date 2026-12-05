import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advanceDate} from '../shared/calendar.js';
import {newGame,playTurn} from '../shared/game.js';
import {parseOrder,parseSkip} from '../shared/orders.js';

const catalog=JSON.parse(readFileSync(new URL('../shared/catalog.json',import.meta.url)));
test('calendar steps preserve BCE, leap dates and expanded years',()=>{
  assert.equal(advanceDate('-0001-12-31','day'),'0001-01-01');
  assert.equal(advanceDate('999999-01-31','week'),'999999-02-07');
  assert.equal(advanceDate('2024-02-29','year'),'2025-02-28');
  assert.equal(advanceDate('2025-12-31','quarter'),'2026-03-31');
  assert.throws(()=>advanceDate('999999-12-25','week'));
  assert.throws(()=>advanceDate('2025-01-01','invalid'));
});
test('planned actions resolve atomically with dated history, investments and objectives',()=>{
  const g=newGame({title:'Купцы',year:2026,nation:'Germany',difficulty:'sandbox',objective:'prosperity'},catalog);
  const plan=(orders,game=g)=>playTurn(game,{action:'plan',orders,expectedTurn:game.turn,interval:'week'},catalog);
  assert.throws(()=>plan([{action:'trade'},{action:'unite',target:'Russia'}]));
  assert.equal(g.treasury,100);assert.deepEqual(g.history,[]);
  const end=plan([{action:'infrastructure',text:'Построить дороги'},{action:'trade',text:'Открыть рынок'}]);
  assert.equal(end.treasury,99);assert.equal(end.history.length,2);assert.equal(end.turn,1);assert.equal(end.date,'2026-01-08');
  assert.equal(end.history[0].order,'Построить дороги');
  assert.equal(plan(Array(5).fill({action:'trade'}),end).achieved,'2026-01-15');
  assert.throws(()=>plan(Array(7).fill({action:'trade'})));
});
test('AI annexation parses region JSON and changes the selected territory',()=>{
  assert.deepEqual(parseOrder({action:'annex',target:'Germany',region:'Бавария'}),
    {action:'annex',target:'Germany',region:'Бавария'});
  assert.deepEqual(parseOrder({action:'annexation',target:'Germany',region:'Бавария'}),
    {action:'annex',target:'Germany',region:'Бавария'});
  assert.deepEqual(parseOrder({annex:{target:'Germany',region:'Бавария'}}),
    {action:'annex',target:'Germany',region:'Бавария'});
  assert.deepEqual(parseOrder({action:'unite',annex:true,target:'Germany'}),
    {action:'annex',target:'Germany'});
  const g=newGame({year:2026,nation:'France'},catalog,'annex-region');
  const next=playTurn(g,{action:'annex',target:'Germany',region:'Бавария',expectedTurn:0},catalog);
  assert.deepEqual(next.annexedRegions,[{from:'Germany',region:'Бавария',turn:1}]);
  assert.equal(next.members.length,0);
  assert.equal(next.history.at(-1).region,'Бавария');
  assert.equal(next.history.at(-1).impacts.regionTransfers[0].regionId,'Бавария');
  assert.throws(()=>playTurn(g,{action:'annex',target:'Germany',region:'Неизвестный регион',expectedTurn:0},catalog));
  const byRegion=playTurn(g,{action:'annex',target:'Бавария',expectedTurn:0},catalog);
  assert.equal(byRegion.annexedRegions[0].from,'Germany');
  const whole=playTurn(g,{action:'annex',target:'Germany',expectedTurn:0},catalog);
  assert.deepEqual(whole.members,['Germany']);
  assert.equal(whole.history.at(-1).action,'annex');
});
test('AI action news and time-skip plans are stored and validated',()=>{
  assert.deepEqual(parseOrder({action:'trade',narrative:'Открыта ярмарка.',news:['Купцы вернулись.']}),
    {action:'trade',narrative:'Открыта ярмарка.',news:['Купцы вернулись.']});
  assert.deepEqual(parseSkip({news:['Страна пережила год.'],actions:[{action:'trade'},{action:'wait'}]}),
    {action:'plan',orders:[{action:'trade'},{action:'wait'}],news:['Страна пережила год.']});
  assert.deepEqual(parseSkip({news:['Тихий год.'],actions:[]}),
    {action:'plan',orders:[{action:'wait'}],news:['Тихий год.']});
  assert.deepEqual(parseSkip({news:['Рынок открыт.'],actions:[{action:'trade',text:'Открыть рынок'}]}),
    {action:'plan',orders:[{action:'trade',text:'Открыть рынок'}],news:['Рынок открыт.']});
  assert.deepEqual(parseOrder({action:'skip',interval:'year',news:['Год прошёл.'],actions:[{action:'trade'}]}),
    {action:'plan',orders:[{action:'trade'}],news:['Год прошёл.']});
  assert.deepEqual(parseOrder({action:'skip',news:['Тихий год.']}),
    {action:'plan',orders:[{action:'wait'}],news:['Тихий год.']});
  const g=newGame({year:2026,nation:'France'},catalog,'ai-news');
  const next=playTurn(g,{action:'trade',expectedTurn:0,news:['В стране открылась ярмарка.']},catalog);
  assert.equal(next.news.at(-1).kind,'action');
  assert.equal(next.news.at(-1).nation,'France');
  assert.match(next.news.at(-1).text,/ярмарка/);
  const skipped=playTurn(g,{action:'plan',orders:[{action:'trade'},{action:'wait'}],news:['Год прошёл спокойно.'],expectedTurn:0},catalog);
  assert.equal(skipped.history.length,2);
  assert.equal(skipped.history[1].action,'wait');
  assert.match(skipped.news.at(-1).text,/спокойно/);
  assert.equal(playTurn(g,{action:'wait',expectedTurn:0},catalog).history.at(-1).action,'wait');
});
test('news comes only from an order, with a history fallback when AI omits it',()=>{
  const g=newGame({year:2026,nation:'Germany'},catalog,'fixed');
  const one=playTurn(g,{action:'trade',expectedTurn:g.turn},catalog);
  assert.equal(one.news.length,1);
  assert.equal(one.news[0].source,'order');
  assert.equal(one.news[0].turn,1);
  assert.equal(one.news[0].date,one.date);
  assert.match(one.news[0].text,/торгов/i);
  const narr=playTurn(g,{action:'trade',expectedTurn:g.turn,narrative:'Модель описала решение.'},catalog);
  assert.equal(narr.news.at(-1).source,'ai');
  assert.match(narr.news.at(-1).text,/Модель описала решение/);
  const planned=playTurn(g,{action:'plan',orders:[{action:'reform'},{action:'wait'}],expectedTurn:g.turn},catalog);
  assert.equal(planned.news.length,1);
  assert.equal(planned.news[0].source,'order');
  assert.match(planned.news[0].text,/реформу/i);
  const old={...g,news:[
    {turn:0,date:g.date,kind:'clash',text:'Случайная новость о соседях.'},
    {turn:0,date:g.date,kind:'action',text:'Новость ИИ из старого сохранения.'}
  ]};
  const cleaned=playTurn(old,{action:'trade',expectedTurn:0},catalog);
  assert.ok(!cleaned.news.some(item=>item.text.includes('Случайная новость')));
  assert.ok(cleaned.news.some(item=>item.text.includes('старого сохранения')));
  assert.equal(cleaned.news.at(-1).nation,'Germany');
});
test('envoy invitations persist, expire and resolve at most once per plan',()=>{
  const g=newGame({year:2026,nation:'Germany'},catalog,'fixed');
  const advance=(g,action)=>playTurn(g,{action,expectedTurn:g.turn},catalog);
  const first=advance(g,'trade'),second=advance(first,'trade');
  assert.deepEqual(first.invitation,second.invitation);
  assert.throws(()=>playTurn(second,{action:'plan',orders:[{action:'invitation'},{action:'invitation'}],expectedTurn:2},catalog));
  const accepted=advance(second,'invitation');
  assert.equal(accepted.history.at(-1).action,'invitation');
  assert.ok(accepted.invitation.expires>second.invitation.expires);
  assert.equal(advance(advance(second,'trade'),'trade').invitation.expires,7);
});
