import {orgFetch} from './org-context.js';

const interval=30000, batchSize=16;
const labels={unknown:'状态未知',online:'在线',offline:'离线'};
export function presenceBadge(id){
  if(!id)return '';
  const safe=String(id).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  return '<span class="member-presence" data-presence-id="'+safe+'" data-presence="unknown">'+labels.unknown+'</span>';
}

export function startPresence(user){
  const ownId=user.id,life=new AbortController(),cache=new Map(),watched=new Set(),nearby=new Set();
  const key='qiwu.presence.'+new URL('./',location.href).pathname+'.'+user.activeOrganization.id+'.'+ownId;
  const tabId=Math.random().toString(36).slice(2);
  const self=document.querySelector('#sidebar-presence');
  self.dataset.presenceId=ownId;self.dataset.presence='unknown';self.textContent=labels.unknown;self.hidden=false;
  let active=null,queued;
  const observer=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries){
      if(isIntersecting&&watched.has(target))nearby.add(target);else nearby.delete(target);
    }
    queue();
  },{rootMargin:'100px'});
  let channel;
  try{channel=new BroadcastChannel(key);}catch{}
  if(channel)channel.onmessage=e=>{
    if(active && e.data==='heartbeat'){
      remember(ownId,'online');paint();
    }
  };
  function remember(id,state){cache.set(id,{state,at:Date.now()});}
  function paint(){
    for(const node of watched){
      const value=cache.get(node.dataset.presenceId);
      const state=value&&Date.now()-value.at<90000?value.state:'unknown';
      if(node.dataset.presence!==state||node.textContent!==labels[state]){
        node.dataset.presence=state;node.textContent=labels[state];
      }
    }
  }
  function refresh(){
    if(life.signal.aborted)return;
    for(const node of watched)if(!node.isConnected){observer.unobserve(node);watched.delete(node);nearby.delete(node);}
    for(const node of document.querySelectorAll('[data-presence-id]'))if(!watched.has(node)){
      watched.add(node);observer.observe(node);
    }
    paint();queue();
  }
  async function post(path,body,s){
    const request=new AbortController(),abort=()=>request.abort();
    s.controller.signal.addEventListener('abort',abort,{once:true});
    const timeout=setTimeout(abort,10000);
    try{
      const response=await orgFetch('./api/org/presence/'+path,{method:'POST',cache:'no-store',signal:request.signal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if(!response.ok){
        // A competing session write can also return 409. Only end the monitor
        // when the session endpoint confirms a different identity or workspace.
        if([401,403,409].includes(response.status)&&active===s){
          const check=await orgFetch('./api/org/session',{cache:'no-store',signal:request.signal});
          if(check.ok){
            const result=await check.json(),actor=result.user;
            if(active===s && Object.hasOwn(result,'user') && (!actor||actor.id!==ownId||
                actor.activeOrganization?.id!==user.activeOrganization.id||actor.status!=='active'||actor.mustChangePassword))stop();
          }else if(check.status===401 && active===s)stop();
        }
        throw Error('在线状态暂时不可用');
      }
      return await response.json();
    }finally{clearTimeout(timeout);s.controller.signal.removeEventListener('abort',abort);}
  }
  function queue(){
    if(active&&!queued)queued=setTimeout(()=>{queued=null;void read();},40);
  }
  async function read(){
    const s=active;
    if(!s||s.reading)return;
    const ids=[...new Set([...nearby].filter(node=>node.isConnected).map(n=>n.dataset.presenceId))].filter(id=>{
      if(id===ownId&&s.leader)return false;
      const value=cache.get(id);
      return !value||Date.now()-value.at>=interval-500;
    });
    if(!ids.length)return;
    s.reading=true;
    try{
      for(let i=0;i<ids.length;i+=batchSize){
        const memberIds=ids.slice(i,i+batchSize);
        try{
          const {statuses}=await post('query',{memberIds},s);
          if(active!==s)return;
          const states=new Map(statuses.map(row=>[row.id,row.online]));
          for(const id of memberIds){
            const value=states.get(id);
            // The first visible tab can renew its own lease while a query is in flight.
            if(id===ownId&&value===false){
              const known=cache.get(id);
              if(known?.state==='online'&&Date.now()-known.at<interval)continue;
              if(Date.now()-s.started<interval){remember(id,'unknown');continue;}
            }
            remember(id,value===true?'online':value===false?'offline':'unknown');
          }
        }catch{
          if(active!==s)return;
          for(const id of memberIds)remember(id,'unknown');
        }
        paint();
      }
    }finally{s.reading=false;if(active===s)queue();}
  }
  async function beat(s){
    if(s.beating||active!==s)return;
    s.beating=true;
    try{
      const result=await post('heartbeat',{},s);
      if(active!==s)return;
      if(result.ok!==true)throw Error();
      remember(ownId,'online');channel?.postMessage('heartbeat');
    }catch{if(active!==s)return;remember(ownId,'unknown');}
    finally{s.beating=false;}
    paint();
  }
  function hold(s){
    if(active!==s)return;
    s.leader=true;void beat(s);
    return new Promise(resolve=>s.controller.signal.addEventListener('abort',resolve,{once:true}));
  }
  // Older browsers without Web Locks share a short-lived, best-effort tab
  // lease. A simultaneous claim is safe because the server coalesces renewals.
  function fallbackBeat(s){
    if(active!==s)return;
    s.fallback=true;
    try{
      const lease=JSON.parse(localStorage.getItem(key)),now=Date.now();
      if(lease&&lease.tab!==tabId&&lease.until>now&&lease.until<=now+interval+5000){
        s.leader=false;queue();return;
      }
      localStorage.setItem(key,JSON.stringify({tab:tabId,until:now+interval+5000}));
    }catch{ /* A storage-restricted tab can still renew its server lease. */ }
    s.leader=true;void beat(s);
  }
  function pause(){
    const s=active;active=null;
    if(s){clearInterval(s.timer);s.controller.abort();}
    if(s?.fallback&&s.leader)try{
      if(JSON.parse(localStorage.getItem(key))?.tab===tabId)localStorage.removeItem(key);
    }catch{}
    clearTimeout(queued);queued=null;cache.clear();paint();
  }
  function resume(){
    if(document.hidden||navigator.onLine===false){pause();return;}
    if(active||life.signal.aborted)return;
    const s={controller:new AbortController(),leader:false,reading:false,beating:false,started:Date.now()};
    active=s;
    try{
      if(navigator.locks?.request){
        navigator.locks.request(key,{signal:s.controller.signal},()=>hold(s)).catch(()=>fallbackBeat(s));
      }else fallbackBeat(s);
    }catch{fallbackBeat(s);}
    s.timer=setInterval(()=>{if(s.fallback)fallbackBeat(s);else if(s.leader)void beat(s);paint();queue();},interval);
    refresh();
  }
  function stop(){
    pause();life.abort();observer.disconnect();channel?.close();watched.clear();nearby.clear();
  }
  document.addEventListener('visibilitychange',resume,{signal:life.signal});
  window.addEventListener('online',resume,{signal:life.signal});
  window.addEventListener('offline',pause,{signal:life.signal});
  window.addEventListener('storage',e=>{if(e.key===key&&e.newValue===null&&active?.fallback)fallbackBeat(active);},{signal:life.signal});
  window.addEventListener('pagehide',stop,{once:true,signal:life.signal});
  resume();
  return {refresh,stop};
}
