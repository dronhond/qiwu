import {orgFetch} from './org-context.js';
import {presenceBadge} from './presence.js';

const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const formatter=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const mark=c=>c.type==='group'?'<span class="chat-mark group">'+icon('roles')+'</span>':
  '<span class="chat-mark" aria-hidden="true">'+escape(Array.from(c.name||'?')[0])+'</span>';
const roomPath=id=>'/conversations/'+encodeURIComponent(id)+'/messages';

export function renderChat(host,{user,presence}){
  const life=new AbortController(),rooms=new Map(),drafts=new Map();
  let sync=new AbortController();
  life.signal.addEventListener('abort',()=>sync.abort(),{once:true});
  let current=null,nextRoom=null,listBusy=false,listed=false,timer,lastListCheck=0,creation=null,visibleRows='';
  host.innerHTML='<header class="v-heading"><h1>团队聊天</h1><div class="v-heading-tools">'+
    (user.isAdmin?'<button type="button" class="secondary-button" data-new-group>创建工作群</button>':'')+
    '<button type="button" class="primary-button" data-new-direct>发起私聊</button></div></header>'+
    '<div class="panel chat-layout"><section class="chat-inbox" aria-label="会话列表"><div class="chat-inbox-head"><h2>会话列表</h2>'+
    '<button type="button" class="icon-button" data-chat-refresh aria-label="刷新会话列表" title="刷新会话列表">'+icon('refresh')+'</button></div>'+
    '<p class="chat-error" data-list-error role="status"></p><div class="chat-inbox-scroll"><ul class="chat-rows"></ul>'+
    '<p class="chat-subtle" data-list-note>正在读取会话…</p><button class="text-button chat-more" data-more-rooms hidden>更多会话</button></div></section>'+
    '<section class="chat-thread" aria-label="当前会话"><div class="v-empty chat-blank"><span class="v-empty-icon">'+icon('chat')+'</span><strong>选择会话查看消息</strong></div></section></div>'+
    '<dialog class="chat-picker" aria-labelledby="chat-picker-title"></dialog>';
  const $=selector=>host.querySelector(selector);
  const layout=$('.chat-layout'),thread=$('.chat-thread'),picker=$('.chat-picker'),blank=thread.innerHTML;
  const peerStatus=room=>room.type==='direct'?presenceBadge(room.memberIds.find(id=>id!==user.id)):'';
  async function request(path,body,signal=life.signal){
    let response;
    try{response=await orgFetch('./api/chat'+path,{method:body?'POST':'GET',cache:'no-store',signal,
      ...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});}
    catch(e){if(e.name==='TypeError')throw Error('连接中断，请检查网络后重试。');throw e;}
    const result=await response.json().catch(()=>null);
    if(signal.aborted)throw signal.reason;
    if(!response.ok||!result)throw Object.assign(Error(result?.error||'未能读取聊天数据，请稍后重试。'),{status:response.status});
    return result;
  }
  function storeRoom(room){
    const old=rooms.get(room.id);
    if(!old || (old.lastMessage?.sequence||0)<=(room.lastMessage?.sequence||0))rooms.set(room.id,room);
  }
  function drawList(){
    const rows=[...rooms.values()].sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const signature=JSON.stringify([current?.id,rows.map(c=>[c.id,c.name,c.type,c.memberIds,c.lastMessage])]);
    if(signature!==visibleRows){
      const focused=host.ownerDocument.activeElement?.dataset.room;
      $('.chat-rows').replaceChildren(...rows.map(c=>{
        const item=document.createElement('li'), last=c.lastMessage;
        item.innerHTML='<button type="button" class="chat-row">'+mark(c)+
          '<span class="chat-row-copy"><span class="chat-row-name"><strong></strong>'+peerStatus(c)+'</span><small></small></span></button>';
        item.firstElementChild.dataset.room=c.id;
        item.firstElementChild.setAttribute('aria-current',String(current?.id===c.id));
        item.querySelector('strong').textContent=c.name;
        item.querySelector('small').textContent=last?(c.type==='group'?last.senderName+'：':'')+last.text:'暂无消息';
        return item;
      }));
      visibleRows=signature;
      presence?.refresh();
      if(focused)host.querySelector('[data-room="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true});
    }
    $('[data-list-note]').hidden=Boolean(rooms.size);
    $('[data-list-note]').textContent='还没有会话，可发起私聊。';
    $('[data-more-rooms]').hidden=!nextRoom;
  }
  async function list(more=false){
    if(listBusy)return;
    listBusy=true;lastListCheck=Date.now();
    const cursor=more?nextRoom:null;
    try{
      const result=await request('/conversations'+(cursor?'?cursor='+encodeURIComponent(cursor):''),undefined,sync.signal);
      const overlaps=result.conversations.some(room=>rooms.has(room.id));
      if(more||!listed||(!overlaps && result.nextCursor))nextRoom=result.nextCursor;
      for(const room of result.conversations)storeRoom(room);
      listed=true;
      $('[data-list-error]').textContent='';drawList();
    }catch(e){
      if(life.signal.aborted||e.name==='AbortError')return;
      if([401,403,409].includes(e.status)){
        invalidate(e.message);return;
      }
      $('[data-list-error]').textContent=e.message;
      $('[data-list-note]').hidden=true;
    }
    finally{listBusy=false;}
  }
  function draft(id){
    if(!drafts.has(id))drafts.set(id,{text:'',attempt:null,sending:false});
    return drafts.get(id);
  }
  function drawSend(s){
    if(current!==s)return;
    const editor=$('[data-chat-text]'),button=$('[data-send]');
    const d=draft(s.id);
    button.disabled=!s.ready||d.sending||!editor.value.trim();button.textContent=d.sending?'发送中…':'发送';
    editor.readOnly=d.sending;
  }
  function leaveThread(){
    current=null;thread.innerHTML=blank;layout.classList.remove('reading');drawList();
  }
  function invalidate(message){
    life.abort();clearTimeout(timer);rooms.clear();drafts.clear();nextRoom=null;leaveThread();
    if(picker.open)picker.close();host.querySelectorAll('button').forEach(button=>{button.disabled=true;});
    $('[data-list-note]').hidden=true;$('[data-list-error]').textContent=message;
  }
  function select(room){
    const s={id:room.id,min:0,max:0,ready:false,updating:false,older:false};
    current=s;layout.classList.add('reading');drawList();
    const sub=room.type==='group'?'工作群 · '+room.memberIds.length+' 人':'私聊 '+peerStatus(room);
    thread.innerHTML='<header class="chat-thread-head"><button type="button" class="chat-back icon-button" aria-label="返回会话列表">'+icon('chevron')+'</button>'+
      mark(room)+'<div><h2 tabindex="-1"></h2><p>'+sub+'</p></div></header>'+
      '<div class="chat-log" aria-label="聊天记录" tabindex="0"><button type="button" class="text-button chat-more" data-older hidden>查看更早消息</button>'+
      '<p class="chat-subtle" data-log-note>正在读取消息…</p><ol></ol></div><p data-log-error role="status" class="chat-error"></p>'+
      '<form class="chat-composer"><textarea rows="2" maxlength="2000" data-chat-text aria-label="消息内容" placeholder="输入消息"></textarea>'+
      '<p data-send-error role="alert" class="chat-error"></p><div class="chat-send-line"><small>Ctrl / ⌘ + Enter 发送</small><button type="submit" class="primary-button" data-send disabled>发送</button></div></form>';
    thread.querySelector('h2').textContent=room.name;
    $('.chat-back').onclick=()=>{
      leaveThread();host.querySelector('[data-room="'+CSS.escape(room.id)+'"]')?.focus();
    };
    const editor=$('[data-chat-text]'),form=$('.chat-composer');
    editor.value=draft(room.id).text;
    editor.oninput=()=>{const d=draft(room.id);d.text=editor.value;d.attempt=null;$('[data-send-error]').textContent='';drawSend(s);};
    editor.onkeydown=event=>{
      if(!event.isComposing && event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();form.requestSubmit();}
    };
    form.onsubmit=event=>{event.preventDefault();void send(s);};
    $('[data-older]').onclick=()=>void messages(s,true);
    thread.querySelector('h2').focus({preventScroll:true});
    presence?.refresh();drawSend(s);void messages(s);poll();
  }
  function line(m){
    const mine=m.senderId===user.id,date=new Date(m.createdAt);
    const item=document.createElement('li'), meta=document.createElement('div');
    item.className=mine?'chat-line mine':'chat-line';
    meta.className='chat-meta';
    const sender=document.createElement('strong'), body=document.createElement('p');
    sender.textContent=mine?'我':m.senderName;
    body.textContent=m.text;
    meta.append(sender);
    if(Number.isFinite(+date)){
      const time=document.createElement('time');
      time.dateTime=date.toISOString();
      time.textContent=formatter.format(date);
      meta.append(time);
    }
    item.append(meta,body);
    return item;
  }
  async function messages(s,older=false){
    if(current!==s || (older?s.older:s.updating))return;
    if(older)s.older=true;else s.updating=true;
    const button=$('[data-older]');
    if(older)button.disabled=true;
    try{
      let more;
      do{
        const cursor=older?'?before='+s.min:s.max?'?after='+s.max:'';
        const result=await request(roomPath(s.id)+cursor,undefined,sync.signal);
        if(current!==s||life.signal.aborted)return;
        const log=$('.chat-log'),nearEnd=log.scrollHeight-log.clientHeight-log.scrollTop<64;
        const previousHeight=log.scrollHeight,wasReady=s.ready;
        const batch=result.messages.filter(m=>older?m.sequence<s.min:m.sequence>s.max);
        if(batch.length){
          const ol=log.querySelector('ol');
          if(older)ol.prepend(...batch.map(line));
          else ol.append(...batch.map(line));
          if(!s.min||older)s.min=batch[0].sequence;
          if(!older)s.max=batch.at(-1).sequence;
        }
        if(!cursor||older)button.hidden=!result.hasMore;
        const note=$('[data-log-note]');note.hidden=Boolean(s.max);note.textContent='暂无消息，写下第一条消息。';
        if(older)log.scrollTop+=log.scrollHeight-previousHeight;
        else if(!wasReady||nearEnd)log.scrollTop=log.scrollHeight;
        s.ready=true;drawSend(s);
        more=Boolean(cursor&&!older&&result.hasMore&&batch.length);
      }while(more&&current===s);
      if(current===s)$('[data-log-error]').textContent='';
    }catch(e){
      if(current!==s||life.signal.aborted||e.name==='AbortError')return;
      if([401,403,409].includes(e.status)){
        invalidate(e.message);
      }else if(e.status===404){
        rooms.delete(s.id);drafts.delete(s.id);leaveThread();$('[data-list-error]').textContent=e.message;
      }else $('[data-log-error]').textContent=e.message;
    }finally{
      if(older){s.older=false;button.disabled=false;}else s.updating=false;
    }
  }
  async function send(s){
    const d=draft(s.id),text=d.text.trim();
    if(current!==s||!s.ready||d.sending||!text)return;
    const attempt=d.attempt??={requestId:crypto.randomUUID(),text};
    d.sending=true;$('[data-send-error]').textContent='';drawSend(s);
    try{
      const {message}=await request(roomPath(s.id),attempt);
      d.text='';d.attempt=null;
      const room=rooms.get(s.id);
      if(room){storeRoom({...room,updatedAt:message.createdAt,lastMessage:message});drawList();}
      if(current?.id===s.id){
        $('[data-chat-text]').value='';$('[data-chat-text]').focus({preventScroll:true});
        await messages(current);
        if(current?.id===s.id)$('.chat-log').scrollTop=$('.chat-log').scrollHeight;
      }
    }catch(e){
      if(!life.signal.aborted && current?.id===s.id)$('[data-send-error]').textContent=e.message;
    }finally{d.sending=false;if(current?.id===s.id)drawSend(current);}
  }
  function openPicker(group){
    const title=group?'创建工作群':'发起私聊';
    const state={group,cursor:null,loading:false,saving:false,attempt:null,seen:new Set()};
    creation=state;
    picker.innerHTML='<header class="dialog-head"><h2 id="chat-picker-title">'+title+'</h2><button type="button" class="icon-button" data-picker-close aria-label="关闭">'+icon('close')+'</button></header>'+
      '<form><fieldset data-picker-fields>'+(group?'<label class="chat-group-name">群名称<input class="text-input" name="name" required maxlength="60" autocomplete="off"></label>':'')+
      '<fieldset><legend>'+(group?'选择群成员（最多 31 人）':'选择一位组织成员')+'</legend><div class="chat-picker-people"></div></fieldset>'+
      '<span data-member-note class="chat-subtle" role="status"></span><button type="button" class="text-button" data-more-members hidden>更多成员</button>'+
      '<p class="chat-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary-button" data-picker-close>取消</button>'+
      '<button type="submit" class="primary-button">'+(group?'创建':'开始私聊')+'</button></div></fieldset></form>';
    picker.querySelectorAll('[data-picker-close]').forEach(b=>{b.onclick=()=>picker.close();});
    picker.oncancel=e=>{if(state.saving)e.preventDefault();};
    picker.onclose=()=>{if(creation===state)creation=null;};
    picker.querySelector('[data-more-members]').onclick=()=>void members(state);
    picker.querySelector('form').onsubmit=e=>{e.preventDefault();void createRoom(state);};
    picker.showModal();void members(state);
  }
  async function members(state){
    if(state.loading)return;
    state.loading=true;
    const note=picker.querySelector('[data-member-note]'),more=picker.querySelector('[data-more-members]');
    note.textContent='正在读取组织成员…';more.disabled=true;
    try{
      const result=await request('/members'+(state.cursor?'?cursor='+encodeURIComponent(state.cursor):''));
      if(creation!==state)return;
      const items=result.members.filter(m=>m.id!==user.id&&!state.seen.has(m.id));
      for(const m of items)state.seen.add(m.id);
      picker.querySelector('.chat-picker-people').insertAdjacentHTML('beforeend',items.map(m=>
        '<label class="chat-person"><input type="'+(state.group?'checkbox':'radio')+'" name="member" value="'+escape(m.id)+'"><span>'+escape(m.displayName)+'</span>'+
        (m.position?'<small>'+escape(m.position)+'</small>':'')+presenceBadge(m.id)+'</label>').join(''));
      presence?.refresh();
      state.cursor=result.nextCursor;more.hidden=!state.cursor;more.textContent='更多成员';
      note.textContent=state.seen.size||state.cursor?'':'本组织暂时没有其他可选成员。';
    }catch(e){
      if(creation!==state)return;
      note.textContent=e.message;more.textContent='重新读取成员';more.hidden=false;
    }finally{state.loading=false;more.disabled=false;}
  }
  async function createRoom(state){
    if(state.saving)return;
    const form=picker.querySelector('form'),err=picker.querySelector('.chat-error');
    const ids=[...form.querySelectorAll('[name=member]:checked')].map(el=>el.value);
    if(!ids.length||ids.length>31){err.textContent=state.group?'请选择 1 至 31 位群成员。':'请选择私聊对象。';return;}
    const body=state.group?{type:'group',name:form.elements.name.value.trim(),memberIds:ids}:{type:'direct',peerId:ids[0]};
    if(state.group&&!body.name){err.textContent='请填写群名称。';return;}
    if(state.group){
      const key=JSON.stringify(body);
      if(state.attempt?.key!==key)state.attempt={key,id:crypto.randomUUID()};
      body.requestId=state.attempt.id;
    }
    err.textContent='';state.saving=true;
    const fields=picker.querySelector('[data-picker-fields]'),close=picker.querySelector('header button');
    fields.disabled=true;close.disabled=true;
    try{
      const {conversation}=await request('/conversations',body);
      if(creation!==state||life.signal.aborted)return;
      storeRoom(conversation);picker.close();select(conversation);
    }catch(e){if(creation===state&&!life.signal.aborted)err.textContent=e.message;}
    finally{state.saving=false;fields.disabled=false;close.disabled=false;}
  }
  function poll(){
    clearTimeout(timer);
    if(life.signal.aborted||document.hidden)return;
    if(Date.now()-lastListCheck>=18000)void list();
    if(current)void messages(current);
    timer=setTimeout(poll,current?5500:18000);
  }
  $('[data-new-direct]').onclick=()=>openPicker(false);
  $('[data-new-group]')?.addEventListener('click',()=>openPicker(true));
  $('[data-chat-refresh]').onclick=()=>void list();
  $('[data-more-rooms]').onclick=()=>void list(true);
  $('.chat-rows').onclick=e=>{
    const room=rooms.get(e.target.closest('[data-room]')?.dataset.room);
    if(room && room.id!==current?.id)select(room);
  };
  host.addEventListener('qiwu:beforeleave',e=>{
    if(creation?.saving||[...drafts.values()].some(d=>d.sending)||
      ([...drafts.values()].some(d=>d.text.trim())&&!confirm('离开团队聊天会丢弃未发送的草稿，继续？')))e.preventDefault();
  });
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){sync.abort();sync=new AbortController();}
    lastListCheck=0;poll();
  },{signal:life.signal});
  poll();
  return ()=>{clearTimeout(timer);life.abort();};
}
