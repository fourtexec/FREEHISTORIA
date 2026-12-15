import {apiUrl,authToken} from './store.js';
import {unlocked} from './vault.js';

function socketUrl(){
  const endpoint=apiUrl();
  if(!endpoint)return '';
  const url=new URL(endpoint);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  url.pathname=url.pathname.replace(/\/+$/,'')+'/v1/ws';
  url.search='';url.hash='';
  return url.href;
}

export function roomSocket({room,onState,onChat,onAI,onStatus,onDeleted,active=()=>true,ready=()=>false}){
  let socket=null,timer=null,watchdog=null,retry=0,closed=false,fatal=false;
  const isReady=()=>{try{return Boolean(ready());}catch{return false;}};
  const key=()=>unlocked()?.rooms?.[room]||'';
  let lastReady=isReady(),lastKey=key();
  const status=(state,detail)=>onStatus?.(state,detail);
  const subscription=()=>({type:'subscribe',room,token:authToken(),ready:isReady(),...(key()?{contentKey:key()}:{})});

  function refresh(){
    if(socket?.readyState!==1)return;
    try{socket.send(JSON.stringify(subscription()));}catch{/* переподключится */}
  }

  function schedule(){
    if(closed||fatal||timer||!active())return;
    const delay=Math.min(10000,1000*2**retry++);
    timer=setTimeout(()=>{timer=null;connect();},delay);
  }

  function connect(){
    if(closed||fatal||!active())return;
    if(typeof WebSocket==='undefined'){status('offline','WebSocket не поддерживается браузером.');return;}
    let target;
    try{target=socketUrl();}
    catch(err){status('offline',err?.message||'Некорректный адрес сервера.');return;}
    if(!target){status('offline','Сервер не подключён.');return;}
    status('connecting');
    try{socket=new WebSocket(target);}
    catch(err){status('offline',err?.message);schedule();return;}
    const current=socket;
    current.onopen=()=>{
      if(current!==socket||closed)return;
      if(!active()){current.close();return;}
      retry=0;
      try{current.send(JSON.stringify(subscription()));}
      catch{current.close();return;}
      status('online');
    };
    current.onmessage=event=>{
      if(current!==socket||closed)return;
      if(!active()){current.close();return;}
      let message;
      try{message=JSON.parse(event.data);}
      catch{return;}
      if(message.type==='state')onState?.(message.state);
      else if(message.type==='chat')onChat?.(message);
      else if(message.type==='deleted'){
        fatal=true;closed=true;
        onDeleted?.(message);
        try{current.close();}catch{/* уже закрыт */}
      }
      else if(message.type==='ai')onAI?.(message.request);
      else if(message.type==='error'){
        status('error',message.error||'Ошибка WebSocket.');
        if(message.fatal){fatal=true;closed=true;current.close();}
      }
    };
    current.onerror=()=>{
      if(current!==socket||closed)return;
      status('offline','WebSocket недоступен. Включено резервное обновление.');
    };
    current.onclose=()=>{
      if(current!==socket)return;
      socket=null;
      if(closed||fatal||!active())return;
      status('offline','WebSocket отключён. Включено резервное обновление.');
      schedule();
    };
  }

  connect();
  watchdog=setInterval(()=>{
    if(closed){clearInterval(watchdog);watchdog=null;return;}
    if(!active()){close();return;}
    const nextReady=isReady(),nextKey=key();
    if(nextReady!==lastReady||nextKey!==lastKey){
      lastReady=nextReady;lastKey=nextKey;
      refresh();
    }
  },500);
  function close(){
    closed=true;
    clearTimeout(timer);timer=null;
    clearInterval(watchdog);watchdog=null;
    try{socket?.close();}catch{/* уже закрыт */}
    socket=null;
  }
  return {
    close,
    connected(){return socket?.readyState===1;},
    refresh
  };
}
