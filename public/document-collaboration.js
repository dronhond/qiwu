import { orgFetch } from './org-context.js';
import { captureAnchor, focusAnchor, locate, markWordComments } from './comment-anchor.js';

const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const fullTime=new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const briefTime=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
function element(tag,cls,text){
  const el=document.createElement(tag);
  if(cls)el.className=cls;
  if(text!==undefined)el.textContent=text;
  return el;
}
function avatar(id,name){
  const el=element('span','doc-avatar',Array.from(name?.trim()||'人')[0]);
  const shade=Array.from(id).reduce((a,c)=>(a*31+c.codePointAt(0))>>>0,0);
  el.dataset.shade=shade%5;
  el.setAttribute('aria-hidden','true');
  return el;
}
function action(label,key,id){
  const button=element('button','',label);
  button.type='button';
  button.dataset[key]=id;
  return button;
}

// A textarea cannot style individual ranges. Put the tint behind the native
// control so input, selection, undo, wrapping and the saved text stay intact.
function markTextComments(body,threads,onHit){
  const ranges=threads.map(({anchor,id})=>{
    const start=locate(body.value,anchor);
    return {id,start,end:start+anchor.quote.length};
  }).filter(r=>r.start>=0).sort((a,b)=>a.start-b.start);
  if(!ranges.length)return;
  const layer=element('span','comment-highlights');
  layer.setAttribute('aria-hidden','true');
  const text=body.value;
  let offset=0;
  for(const range of ranges){
    if(range.end<=offset)continue;
    if(range.start>offset)layer.append(text.slice(offset,range.start));
    layer.append(element('mark','',text.slice(Math.max(offset,range.start),range.end)));
    offset=range.end;
  }
  layer.append(text.slice(offset)+'\u200b');
  body.before(layer);
  const scroll=()=>{layer.scrollTop=body.scrollTop;layer.scrollLeft=body.scrollLeft;};
  const size=new ResizeObserver(()=>{
    const style=getComputedStyle(body);
    for(const prop of ['font','lineHeight','letterSpacing','wordSpacing','tabSize','padding','direction'])
      layer.style[prop]=style[prop];
    Object.assign(layer.style,{width:body.clientWidth+'px',height:body.clientHeight+'px'});
    scroll();
  });
  const clicked=()=>{
    if(body.selectionStart!==body.selectionEnd)return;
    const hit=ranges.find(r=>body.selectionStart>=r.start&&body.selectionStart<r.end);
    if(hit)onHit(hit.id);
  };
  size.observe(body);
  body.addEventListener('scroll',scroll);
  body.addEventListener('click',clicked);
  return ()=>{
    size.disconnect();layer.remove();
    body.removeEventListener('scroll',scroll);
    body.removeEventListener('click',clicked);
  };
}
function renderThread(thread,doc,user){
  const row=element('article','comment-thread');
  row.dataset.thread=thread.id;
  const head=element('div','comment-thread-head');
  if(thread.anchor){
    const quote=action(thread.anchor.quote,'commentQuote',thread.id);
    quote.title='定位原文 · 版本 '+thread.anchor.version;
    head.append(quote);
  }else head.append(element('span','comment-global','全文批注'));
  row.append(head);
  for(const message of thread.messages){
    const line=element('div','comment-byline');
    const name=element('strong','',message.authorName);
    name.title=message.authorName;
    line.append(avatar(message.authorId,message.authorName),name);
    if(message.authorId===doc.createdBy)line.append(element('span','comment-author','作者'));
    else if(message.authorId===user.id)line.append(element('span','comment-author','我'));
    const date=new Date(message.createdAt);
    const time=element('time','',briefTime.format(date));
    time.dateTime=date.toISOString();time.title=fullTime.format(date);
    line.append(time);
    row.append(line,element('p','comment-message',message.text));
  }
  const footer=element('div','comment-tools');
  if(!thread.resolved)footer.append(action('回复','commentReply',thread.id));
  else footer.append(element('span','comment-complete','已解决'));
  if(thread.canResolve)footer.append(action(thread.resolved?'重新打开':'解决','commentResolve',thread.id));
  row.append(footer);
  return row;
}

export function bindDocumentCollaboration({host,body,user,toast,word,dirty,busy,changed,dismissTools}){
  const find=q=>host.querySelector(q);
  const surface=find('.native-surface'),library=find('.native-library-toggle'),outline=find('.native-outline');
  const column=find('.native-writing-column');
  const paper=element('div','native-editor-area');
  paper.append(...column.childNodes);column.append(paper);
  const writing=element('span','comment-text-layer');
  body.before(writing);writing.append(body);
  const toolbar=element('div','doc-toolbar');
  library.before(toolbar);
  toolbar.append(library);
  const controls=element('div','doc-collaboration');
  controls.hidden=true;
  controls.innerHTML=
    '<button type="button" data-doc-viewers aria-expanded="false" aria-controls="doc-viewer-list" title="查看正在阅读的成员"></button>'+
    '<section id="doc-viewer-list" hidden aria-label="正在查看"><strong>正在查看</strong><div></div></section>'+
    '<button type="button" data-doc-comments aria-expanded="false" aria-controls="doc-comments" title="打开批注">'+icon('chat')+'<span>批注</span><b hidden></b></button>';
  toolbar.append(controls);
  const panel=element('dialog','doc-comments');
  panel.id='doc-comments';panel.setAttribute('aria-labelledby','doc-comments-title');
  panel.innerHTML=
    '<header><h3 id="doc-comments-title">批注</h3>'+
      '<button type="button" data-doc-new-comment title="添加批注（Ctrl / ⌘ + Alt + M）" aria-label="添加批注">＋ 添加</button>'+
      '<button type="button" data-comment-refresh title="刷新批注" aria-label="刷新批注">'+icon('refresh')+'</button>'+
      '<button type="button" data-comments-close aria-label="关闭批注" title="关闭批注">'+icon('close')+'</button></header>'+
    '<div class="comment-filter" role="group" aria-label="筛选批注">'+
      '<button type="button" data-comment-filter="open" aria-pressed="true">待处理 <span></span></button>'+
      '<button type="button" data-comment-filter="resolved" aria-pressed="false">已解决 <span></span></button></div>'+
    '<div class="comment-list" tabindex="0" aria-label="批注列表"></div>'+
    '<div class="comment-feedback" role="status"></div>'+
    '<form class="comment-compose"><div class="comment-context" hidden><span></span>'+
      '<button type="button" aria-label="取消引用或回复" title="取消引用或回复">'+icon('close')+'</button></div>'+
      '<textarea rows="2" data-comment-input maxlength="1000" aria-label="批注内容" placeholder="添加全文批注…"></textarea>'+
      '<div class="comment-submit"><span></span><button type="submit" data-comment-send class="primary-button" disabled>发送</button></div></form>';
  column.append(panel);
  const viewers=find('[data-doc-viewers]'),viewerList=find('#doc-viewer-list');
  const toggle=find('[data-doc-comments]'),list=find('.comment-list'),feedback=find('.comment-feedback');
  const compose=find('.comment-compose'),input=find('[data-comment-input]'),send=find('[data-comment-send]');
  const context=find('.comment-context'),add=find('[data-doc-new-comment]'),refresh=find('[data-comment-refresh]');
  const life=new AbortController(),events={signal:life.signal};
  let current=null,filter='open',anchor=null,replyId=null,operationId=null,restoreOutline=false;
  let activeId=null,small=false,clearMarks,paintFrame;
  const pending=()=>Boolean(input.value.trim()||current?.posting);
  const byId=id=>current?.threads.find(t=>t.id===id);
  const visible=()=>!document.hidden&&host.isConnected&&!host.closest('[hidden]');
  const endpoint=s=>'./api/workspace-documents/'+encodeURIComponent(s.doc.id)+'/collaboration';
  function clearHighlights(){
    cancelAnimationFrame(paintFrame);clearMarks?.();clearMarks=null;
  }
  function markHighlights(){
    clearHighlights();
    if(!current||dirty())return;
    const threads=current.threads.filter(t=>!t.resolved&&t.anchor);
    if(!threads.length)return;
    paintFrame=requestAnimationFrame(()=>{
      if(!current||dirty()||!host.isConnected)return;
      const editor=word();
      clearMarks=editor?markWordComments(editor,threads):markTextComments(body,threads,id=>{
        if(panel.open){if(filter!=='open')selectTab('open');highlight(id,true);}
      });
    });
  }
  function showViewers(show){
    viewers.setAttribute('aria-expanded',String(show));
    viewerList.hidden=!show;
    if(show){
      const bounds=surface.getBoundingClientRect(),button=viewers.getBoundingClientRect();
      viewerList.style.top=button.bottom-bounds.top+6+'px';
      viewerList.style.right=Math.max(8,Math.min(bounds.width-viewerList.offsetWidth-8,bounds.right-button.right))+'px';
    }
  }
  function drawViewers(rows){
    viewers.replaceChildren();viewerList.lastElementChild.replaceChildren();
    const count=rows?.length||0;
    const caption=rows?count+' 人在看':current?.stopped?'已断开':current?.failed?'重新连接…':'正在连接';
    viewers.setAttribute('aria-label',caption+'，查看成员列表');
    viewers.disabled=!count;
    if(!count)showViewers(false);
    for(const [index,row] of (rows||[]).entries()){
      if(index<3)viewers.append(avatar(row.id,row.displayName));
      const entry=element('div','doc-viewer');
      entry.append(avatar(row.id,row.displayName),element('span','',row.displayName+(row.id===user.id?'（我）':'')));
      if(row.id===current.doc.createdBy||row.role)entry.append(element('small','',row.id===current.doc.createdBy?'作者':row.role));
      viewerList.lastElementChild.append(entry);
    }
    viewers.append(element('span','doc-view-count',caption));
  }
  function counts(){
    const open=current.threads.filter(t=>!t.resolved).length;
    const badge=toggle.querySelector('b');
    badge.textContent=open;badge.hidden=!open;
    toggle.setAttribute('aria-label','批注，'+open+' 条待处理');
    find('[data-comment-filter="open"] span').textContent=open;
    find('[data-comment-filter="resolved"] span').textContent=current.threads.length-open;
  }
  function highlight(id,scroll=false){
    activeId=id;
    for(const row of list.querySelectorAll('[data-thread]')){
      const match=row.dataset.thread===id;
      row.classList.toggle('is-selected',match);
      if(match&&scroll)list.scrollTop=row.offsetTop-list.offsetTop-4;
    }
  }
  function render(){
    counts();
    if(!panel.open)return;
    const scroll=list.scrollTop;
    for(const el of panel.querySelectorAll('[data-comment-filter]'))
      el.setAttribute('aria-pressed',String(filter===el.dataset.commentFilter));
    const resolved=filter==='resolved';
    const threads=current.threads.filter(t=>t.resolved===resolved).sort((a,b)=>
      Date.parse(b.messages.at(-1).createdAt)-Date.parse(a.messages.at(-1).createdAt));
    list.replaceChildren(...threads.map(t=>renderThread(t,current.doc,user)));
    if(!threads.length){
      const empty=element('div','comment-empty');
      empty.innerHTML=icon('chat');
      empty.append(element('strong','',!current.revision?(current.failed?'暂时无法加载批注':'正在加载批注…'):resolved?'还没有已解决的批注':'暂无待处理批注'));
      if(!resolved&&current.revision)empty.append(element('p','','选中文字后点击「批注」，也可以直接评论全文。'));
      list.append(empty);
    }
    list.scrollTop=scroll;
    highlight(activeId);
  }
  function editorState(){
    const posting=current?.posting;
    const thread=byId(replyId);
    input.readOnly=!!posting;
    send.disabled=!!posting||!!current?.stopped||!input.value.trim()||!!thread?.resolved;
    send.textContent=posting?'处理中…':replyId?'回复':'发送';
    add.disabled=!!posting;
    context.hidden=!anchor&&!replyId;
    context.querySelector('button').disabled=!!posting;
    context.firstElementChild.textContent=replyId?'回复 '+(thread?.messages[0].authorName||'')+(thread?.resolved?' · 已解决':''):anchor?.quote||'';
    input.placeholder=replyId?'写下回复…':anchor?'添加批注…':'添加全文批注…';
    find('.comment-submit span').textContent=input.value.length?input.value.length+' / 1000':'Ctrl / ⌘ + Enter 发送';
    changed();
  }
  // Only the current visible document holds a viewing lease. Never replay writes on a timer.
  function schedule(s){
    clearTimeout(s.timer);
    if(current===s && visible() && !s.stopped)
      s.timer=setTimeout(()=>sync(s),s.failed?20000:panel.open?10000:12000);
  }
  function apply(s,data){
    if(s.failed)feedback.textContent='';
    s.failed=false;
    if(data.threads){
      s.threads=data.threads;s.revision=data.revision;
      markHighlights();render();editorState();
    }
    drawViewers(data.viewers);
  }
  async function post(s,data,controller){
    const timer=setTimeout(()=>controller.abort(),15000);
    try{
      const response=await orgFetch(endpoint(s),{
        method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',signal:controller.signal,
        body:JSON.stringify({...data,tabId:s.tabId})
      });
      const result=await response.json().catch(()=>null);
      if(!response.ok||!result)throw Object.assign(Error(result?.error||'批注服务暂时不可用。'),{status:response.status});
      return result;
    }finally{clearTimeout(timer);}
  }
  function denied(s,error){
    if(![401,403,404].includes(error.status))return false;
    s.stopped=true;
    s.threads=[];s.revision=null;
    clearHighlights();drawViewers(null);render();
    feedback.textContent=error.message;
    send.disabled=true;
    return true;
  }
  async function sync(s){
    if(!s||s!==current||s.reading||s.posting||!visible())return;
    const request=new AbortController();
    s.reading=request;clearTimeout(s.timer);
    try{
      const result=await post(s,{action:'sync',since:s.revision||undefined},request);
      if(s===current&&s.reading===request){s.stopped=false;apply(s,result);}
    }catch(error){
      if(s!==current||s.reading!==request)return;
      s.failed=true;
      if(!denied(s,error)){
        drawViewers(null);render();
        feedback.textContent='同步中断，正在重连。';
      }
    }finally{
      if(s.reading===request){s.reading=null;schedule(s);}
    }
  }
  function leave(s){
    if(!s)return;
    clearTimeout(s.timer);
    s.reading?.abort();s.reading=null;
    if(!s.tabId)return;
    const data={action:'leave',tabId:s.tabId};
    s.tabId=null;
    void orgFetch(endpoint(s),{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},
      body:JSON.stringify(data)}).catch(()=>{});
  }
  function resume(){
    if(!current)return;
    if(!visible()){leave(current);return;}
    current.tabId??=crypto.randomUUID();
    void sync(current);
  }
  function selectTab(next){
    filter=next;activeId=null;list.scrollTop=0;render();
  }
  function setTarget(quote,reply){
    feedback.textContent='';
    anchor=quote;replyId=reply;operationId=null;
    editorState();highlight(reply,!!reply);
  }
  async function mutate(data,settled){
    const s=current;
    if(!s||s.posting||s.stopped||!visible()||busy())return;
    clearTimeout(s.timer);
    s.reading?.abort();s.reading=null;
    s.posting=true;feedback.textContent='';editorState();
    try{
      const result=await post(s,data,new AbortController());
      if(s!==current)return;
      apply(s,result);
      settled();
    }catch(error){
      if(s!==current)return;
      if(!denied(s,error))feedback.textContent=error.status?error.message:'提交结果待确认，请刷新批注后再试。';
    }finally{
      s.posting=false;
      if(s===current){editorState();schedule(s);}
    }
  }
  function sizePanel(){
    const compact=surface.clientWidth<790;
    if(compact===small)return;
    small=compact;
    if(!panel.open)return;
    const focused=document.activeElement===input;
    panel.close();
    displayPanel();
    if(focused)input.focus({preventScroll:true});
  }
  function keyboardSpace(){
    const viewport=window.visualViewport;
    if(!viewport||!panel.open||!small)return;
    panel.style.setProperty('--comment-keyboard',Math.max(0,innerHeight-viewport.height-viewport.offsetTop)+'px');
    panel.style.setProperty('--comment-available',Math.max(0,viewport.height-8)+'px');
  }
  window.visualViewport?.addEventListener('resize',keyboardSpace,events);
  window.visualViewport?.addEventListener('scroll',keyboardSpace,events);
  const sizes=new ResizeObserver(sizePanel);
  sizes.observe(surface);
  function displayPanel(){
    column.classList.toggle('with-comments',!small);
    panel.classList.toggle('is-sheet',small);
    if(small){panel.showModal();keyboardSpace();}
    else panel.show();
  }
  function openPanel(){
    if(!current||panel.open)return;
    showViewers(false);dismissTools();
    restoreOutline=outline.open&&!outline.hidden;
    if(restoreOutline)outline.open=false;
    small=surface.clientWidth<790;
    displayPanel();
    toggle.setAttribute('aria-expanded','true');
    render();editorState();void sync(current);
  }
  function closePanel(restore=true){
    if(!panel.open)return;
    panel.close();
    column.classList.remove('with-comments');
    toggle.setAttribute('aria-expanded','false');
    if(restore&&restoreOutline&&!outline.hidden)outline.open=true;
    restoreOutline=false;
  }
  function addComment(){
    if(busy()||current?.posting)return;
    if(!current){toast?.('请先保存文档，再添加批注。');return;}
    const quote=captureAnchor(body,word(),current.doc.version);
    if(quote&&dirty()){toast?.('请先保存修改，再选中文字添加批注。');return;}
    if(quote?.quote.length>500){toast?.('请选择不超过 500 个字符的原文。');return;}
    openPanel();
    if(input.value.trim()&&(replyId||anchor)){input.focus();return;}
    selectTab('open');setTarget(quote,null);input.focus();
  }
  function locate(thread){
    if(small)closePanel();
    highlight(thread.id);
    if(!focusAnchor(body,word(),thread.anchor)){
      const hint='原文已变动，无法准确定位。批注中仍保留原来的引文。';
      if(panel.open)feedback.textContent=hint;
      else toast?.(hint);
    }else feedback.textContent='';
  }
  function sendMessage(){
    const text=input.value.trim();
    if(!text||send.disabled)return;
    const target=replyId;
    operationId??=crypto.randomUUID();
    const id=operationId;
    const payload=target?{action:'reply',threadId:target,id,text}:{action:'create',id,anchor,text};
    void mutate(payload,()=>{
      input.value='';setTarget(null,null);
      selectTab('open');highlight(target||id,true);
      feedback.textContent=target?'回复已发送':'批注已发送';
    });
  }
  input.addEventListener('input',()=>{
    if(!current?.failed)feedback.textContent='';
    operationId=null;editorState();
  });
  input.addEventListener('keydown',event=>{
    if(event.key!=='Enter'||event.isComposing||!(event.ctrlKey||event.metaKey))return;
    event.preventDefault();sendMessage();
  });
  compose.addEventListener('submit',event=>{event.preventDefault();sendMessage();});
  context.querySelector('button').onclick=()=>{setTarget(null,null);input.focus();};
  toggle.onclick=()=>panel.open?closePanel():openPanel();
  viewers.onclick=()=>showViewers(viewerList.hidden);
  for(const button of [toggle,add])button.onmousedown=e=>e.preventDefault();
  add.onclick=addComment;
  refresh.onclick=()=>sync(current);
  panel.addEventListener('cancel',event=>{event.preventDefault();closePanel();});
  panel.addEventListener('click',event=>{
    if(event.target===panel&&small&&event.clientY<panel.getBoundingClientRect().top){closePanel();return;}
    const button=event.target.closest('button');
    if(!button||!current)return;
    if(button.hasAttribute('data-comments-close')){closePanel();return;}
    const {commentFilter,commentQuote,commentReply,commentResolve}=button.dataset;
    if(commentFilter){selectTab(commentFilter);return;}
    const thread=byId(commentQuote||commentReply||commentResolve);
    if(!thread||current.posting||busy())return;
    if(commentQuote){locate(thread);return;}
    if(commentReply){
      if(input.value.trim()&&replyId!==thread.id){
        feedback.textContent='请先发送或清空正在输入的批注。';input.focus();return;
      }
      setTarget(null,thread.id);input.focus();return;
    }
    if(commentResolve){
      if(replyId===thread.id&&input.value.trim()){feedback.textContent='请先完成这条回复。';input.focus();return;}
      void mutate({action:'resolve',threadId:thread.id,resolved:!thread.resolved},()=>{
        if(replyId===thread.id)setTarget(null,null);
        feedback.textContent=thread.resolved?'已移回待处理':'已移至「已解决」';
      });
    }
  });
  outline.addEventListener('toggle',()=>{if(outline.open)closePanel(false);},events);
  host.addEventListener('qiwu:add-comment',addComment,events);
  host.addEventListener('keydown',event=>{
    if(event.isComposing||event.defaultPrevented)return;
    if((event.metaKey||event.ctrlKey)&&event.altKey&&event.code==='KeyM'&&!body.form.hidden){
      event.preventDefault();event.stopPropagation();addComment();
    }
    if(event.key==='Escape'){
      if(!viewerList.hidden){showViewers(false);viewers.focus();}
      else if(panel.open){event.preventDefault();closePanel();toggle.focus({preventScroll:true});}
    }
  },{...events,capture:true});
  document.addEventListener('pointerdown',event=>{
    if(!viewerList.hidden&&!viewerList.contains(event.target)&&!viewers.contains(event.target))showViewers(false);
  },events);
  document.addEventListener('visibilitychange',resume,events);
  window.addEventListener('pagehide',()=>leave(current),events);
  window.addEventListener('pageshow',resume,events);
  function setDocument(doc){
    if(current&&current.doc.id===doc?.id){current.doc=doc;markHighlights();return;}
    clearHighlights();
    closePanel();showViewers(false);leave(current);
    filter='open';activeId=null;input.value='';feedback.textContent='';list.replaceChildren();
    current=doc?{doc,threads:[],revision:null,tabId:null}:null;
    controls.hidden=!current;
    if(!current){anchor=replyId=operationId=null;changed();return;}
    drawViewers(null);counts();setTarget(null,null);resume();
  }
  return {setDocument,pending,clearHighlights,
    mayLeave(){
      if(current?.posting){toast?.('批注正在提交，请稍候。');return false;}
      return !pending()||confirm('还有未发送的批注，确认放弃并离开？');
    },
    destroy(){
      life.abort();sizes.disconnect();clearHighlights();closePanel(false);leave(current);current=null;
    }
  };
}
