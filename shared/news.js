export function normalizeNews(value,{turn=1,date='',nation='',source='ai'}={}){
  const list=Array.isArray(value)?value:[value];
  const items=[];
  for(const entry of list){
    const text=typeof entry==='string'?entry:entry?.text;
    if(typeof text!=='string'||!text.trim())continue;
    items.push({turn,date,kind:'action',nation,source,text:text.trim().slice(0,600)});
    if(items.length>=5)break;
  }
  return items;
}

// News from older saves may lack a source. Action entries with an AI text were
// written by normalizeNews before the source field appeared, so keep them.
export function isOrderNews(item){
  return Boolean(item)&&(item.source==='ai'||item.source==='order'||(!item.source&&item.kind==='action'));
}

export function orderNews(value){
  return (Array.isArray(value)?value:[]).filter(isOrderNews);
}
