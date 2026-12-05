import {dateLabel} from './shared/calendar.js';
import {isOrderNews} from './shared/news.js';

export function newsPanel(items,esc,empty='Новостей пока нет.'){
  const list=(Array.isArray(items)?items:[])
    .filter(item=>isOrderNews(item)&&typeof item.text==='string'&&item.text.trim())
    .slice(-20)
    .reverse();
  if(!list.length)return '<p class="hint">'+esc(empty)+'</p>';
  return '<ol class="news-log">'+list.map(item=>
    '<li>'+ (item.date?'<time>'+esc(dateLabel(item.date))+'</time>':'') +
    '<p>'+esc(item.text.trim())+'</p></li>'
  ).join('')+'</ol>';
}
