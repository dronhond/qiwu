const commands = {
  bold:['加粗','B'], italic:['斜体','I'], code:['行内代码','<>'],
  h1:['一级标题','H1'], h2:['二级标题','H2'], h3:['三级标题','H3'],
  list:['项目符号'], quote:['引用段落'], paragraph:['选择当前段落'], all:['全选'],
  cut:['剪切'], copy:['复制'], paste:['粘贴'], comment:['批注'], more:['更多操作','•••']
};
const headings = {h1:'# ',h2:'## ',h3:'### '};

function linesOf(value,start,end) {
  const from = start === 0 ? 0 : value.lastIndexOf('\n',start-1)+1;
  const next = value.indexOf('\n',end>start ? end-1 : end);
  return [from,next<0 ? value.length : next];
}

// Textarea offsets and replacements both use UTF-16, including for emoji.
export function markdownTextEdit(value,start,end,action) {
  if (action==='bold' || action==='italic' || action==='code') {
    const selected=value.slice(start,end);
    const marker = action==='bold' ? '**' : action==='italic' ? '*' :
      '`'.repeat(1+(selected.match(/`+/g)||[]).reduce((max,run)=>Math.max(max,run.length),0));
    // CommonMark does not treat intraword underscores as emphasis in Chinese.
    // Preserve a bold span when adding/removing italic within its delimiters.
    const stars=Math.min(value.slice(0,start).match(/\*+$/)?.[0].length||0,value.slice(end).match(/^\*+/)?.[0].length||0);
    const pad=action==='code' && (/^`|`$/.test(selected) || (/^ .* $/.test(selected) && selected.trim())) ? ' ' : '';
    const before=marker+pad,after=pad+marker;
    const marked=start>=before.length && value.slice(start-before.length,start)===before && value.slice(end,end+after.length)===after;
    if (marked && (action!=='italic' || stars%2===1)) {
      return {from:start-before.length,to:end+after.length,text:selected,select:[start-before.length,end-before.length]};
    }
    const inside = start+before.length;
    return {from:start,to:end,text:before+selected+after,select:[inside,inside+selected.length]};
  }
  const [from,to] = linesOf(value,start,end);
  const lines = value.slice(from,to).split('\n');
  const lead = headings[action] || (action==='list' ? '- ' : '> ');
  const plain = lines.every(line=>line.startsWith(lead));
  const text = lines.map(line=>{
    if (plain) return line.slice(lead.length);
    if (Object.hasOwn(headings,action)) return lead+line.replace(/^#{1,6}(?:[ \t]+|$)/,'');
    return line.startsWith(lead) ? line : lead+line;
  }).join('\n');
  return {from,to,text,select:start===end ? [from+text.length,from+text.length] : [from,from+text.length]};
}

function replace(body,{from,to,text,select}) {
  body.focus({preventScroll:true});
  body.setSelectionRange(from,to);
  // insertText/delete retain the browser undo stack in editable controls.
  if (!document.execCommand(text ? 'insertText' : 'delete',false,text)) {
    body.setRangeText(text,from,to,'end');
    body.dispatchEvent(new Event('input',{bubbles:true}));
  }
  body.setSelectionRange(...select);
}

export function bindTextEditActions(body,format,{notify}={}) {
  const abort=new AbortController(),options={signal:abort.signal};
  const bar=document.createElement('div'),trigger=document.createElement('button'),popup=document.createElement('div');
  bar.className='text-edit-controls';
  trigger.type='button';trigger.className='text-edit-trigger';trigger.textContent='编辑工具 ▾';
  trigger.title='打开文本编辑菜单（Shift + F10）';
  trigger.setAttribute('aria-haspopup','menu');trigger.setAttribute('aria-expanded','false');
  popup.className='text-edit-popup';popup.hidden=true;
  const topLayer=typeof popup.showPopover==='function';
  if(topLayer)popup.setAttribute('popover','manual');
  bar.append(trigger,popup);body.closest('label').before(bar);
  let mode='',point=null,composing=false,frame=0,revision=0;

  function usable(){return body.isConnected && !body.disabled && !body.readOnly && body.getClientRects().length>0 && !composing;}
  function dismiss(){
    revision++;cancelAnimationFrame(frame);frame=0;mode='';
    if(topLayer && popup.matches(':popover-open'))popup.hidePopover();
    popup.hidden=true;trigger.setAttribute('aria-expanded','false');
  }
  function position(anchor){
    const vp=window.visualViewport;
    const left=vp?.offsetLeft||0,top=vp?.offsetTop||0,w=vp?.width||innerWidth,h=vp?.height||innerHeight;
    popup.style.maxHeight=Math.max(40,h-16)+'px';
    const r=popup.getBoundingClientRect();
    const x=mode==='quick'?anchor.x-r.width/2:anchor.x;
    let y=mode==='quick'?anchor.y-r.height-12:anchor.y+5;
    if(mode==='quick' && y<top+8)y=anchor.y+15;
    popup.style.left=Math.round(Math.max(left+8,Math.min(x,left+w-r.width-8)))+'px';
    popup.style.top=Math.round(Math.max(top+8,Math.min(y,top+h-r.height-8)))+'px';
  }
  function open(kind,anchor,keyboard=false){
    if(!usable())return;
    dismiss();mode=kind;point=anchor;
    const quick=kind==='quick',md=format.value==='markdown',selected=body.selectionStart!==body.selectionEnd;
    const groups=quick ? [md?['bold','italic','code','h2','comment','more']:['copy','cut','paragraph','comment','more']] :
      [...(md?[['bold','italic','code'],['h1','h2','h3','list','quote']]:[]),['cut','copy','paste'],['paragraph','all','comment']];
    popup.replaceChildren();popup.dataset.mode=kind;
    popup.setAttribute('role',quick?'toolbar':'menu');popup.setAttribute('aria-label',quick?'选区快捷操作':'文本编辑菜单');
    for(const items of groups){
      const group=document.createElement('div');group.className='text-edit-group';group.setAttribute('role','group');
      for(const id of items){
        const [label,abbr]=commands[id],b=document.createElement('button');
        b.type='button';b.dataset.textCommand=id;b.title=label;b.setAttribute('aria-label',label);
        if(!quick)b.setAttribute('role','menuitem');
        b.textContent=quick && abbr ? abbr : label;
        b.disabled=(!selected && (id==='copy'||id==='cut')) || (!body.value && (id==='paragraph'||id==='all'));
        group.append(b);
      }
      popup.append(group);
    }
    trigger.setAttribute('aria-expanded',String(!quick));popup.hidden=false;
    if(topLayer)popup.showPopover();
    position(anchor);
    if(keyboard)popup.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
  }
  function triggerPoint(){
    const r=trigger.getBoundingClientRect();
    return {x:r.left,y:r.bottom};
  }
  function showSelection(anchor){
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      frame=0;
      if(mode==='menu' || document.activeElement!==body)return;
      if(!usable() || body.selectionStart===body.selectionEnd){dismiss();return;}
      open('quick',anchor||triggerPoint());
    });
  }
  async function execute(id,keyboard=false){
    if(!usable())return dismiss();
    const start=body.selectionStart,end=body.selectionEnd;
    if(id==='more'){open('menu',point||triggerPoint(),keyboard);return;}
    dismiss();
    if(id==='comment'){body.dispatchEvent(new CustomEvent('qiwu:add-comment',{bubbles:true}));return;}
    body.focus({preventScroll:true});
    if(id==='paragraph' || id==='all'){
      const range=id==='all'?[0,body.value.length]:linesOf(body.value,start,start);
      body.setSelectionRange(...range);return;
    }
    if(id==='copy' || id==='cut'){
      if(start===end)return;
      if(!document.execCommand(id))notify?.('请使用系统菜单或快捷键'+(id==='copy'?'复制':'剪切')+'选中的文字。');
      return;
    }
    if(id==='paste'){
      const savedRevision=revision,original=body.value;
      try{
        const text=await navigator.clipboard.readText();
        if(savedRevision!==revision || !usable() || body.value!==original ||
           body.selectionStart!==start || body.selectionEnd!==end || !text)return;
        replace(body,{from:start,to:end,text,select:[start+text.length,start+text.length]});
      }catch{notify?.('请使用系统粘贴，或在正文中按 Ctrl / ⌘ + V。');}
      return;
    }
    if(format.value==='markdown')replace(body,markdownTextEdit(body.value,start,end,id));
  }
  trigger.addEventListener('mousedown',e=>e.preventDefault(),options);
  trigger.addEventListener('click',e=>{
    if(mode==='menu'){dismiss();body.focus();}else open('menu',triggerPoint(),e.detail===0);
  },options);
  popup.addEventListener('mousedown',e=>e.preventDefault(),options);
  popup.addEventListener('click',e=>{
    const b=e.target.closest('button[data-text-command]');
    if(b && !b.disabled)void execute(b.dataset.textCommand,e.detail===0);
  },options);
  popup.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();dismiss();body.focus({preventScroll:true});return;}
    if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
    e.preventDefault();
    const buttons=[...popup.querySelectorAll('button:not(:disabled)')],at=buttons.indexOf(document.activeElement);
    const backwards=e.key==='ArrowUp'||e.key==='ArrowLeft';
    const i=e.key==='Home'?0:e.key==='End'?buttons.length-1:(at+(backwards?-1:1)+buttons.length)%buttons.length;
    buttons[i]?.focus();
  },options);
  body.addEventListener('contextmenu',e=>{
    if(!usable() || e.shiftKey || e.pointerType==='touch' || e.sourceCapabilities?.firesTouchEvents)return;
    e.preventDefault();open('menu',e.clientX||e.clientY?{x:e.clientX,y:e.clientY}:triggerPoint(),!e.clientX&&!e.clientY);
  },options);
  body.addEventListener('pointerup',e=>{
    if(e.button===0 && e.pointerType!=='touch')showSelection({x:e.clientX,y:e.clientY});
  },options);
  // Mobile selection handles are managed by the OS. Keep our actions on the
  // edge of the editor instead of covering the selected word or a drag handle.
  body.addEventListener('select',()=>{
    if(!matchMedia('(pointer:coarse)').matches || mode==='menu')return;
    const viewport=window.visualViewport,rect=body.getBoundingClientRect();
    const top=viewport?.offsetTop||0;
    showSelection({x:(viewport?.offsetLeft||0)+(viewport?.width||innerWidth)/2,y:Math.max(top+64,rect.top-3)});
  },options);
  body.addEventListener('keydown',e=>{
    if(e.isComposing || !usable())return;
    if(e.key==='ContextMenu' || (e.shiftKey && e.key==='F10')){e.preventDefault();open('menu',triggerPoint(),true);return;}
    if(e.key==='Escape'){dismiss();return;}
    const shortcuts={b:'bold',i:'italic'};
    const command=shortcuts[e.key.toLowerCase()];
    if(command && format.value==='markdown' && (e.ctrlKey||e.metaKey) && !e.shiftKey && !e.altKey){
      e.preventDefault();void execute(command);return;
    }
    dismiss();
  },options);
  body.addEventListener('keyup',e=>{
    if(e.shiftKey && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))showSelection();
  },options);
  body.addEventListener('compositionstart',()=>{composing=true;dismiss();},options);
  body.addEventListener('compositionend',()=>{composing=false;},options);
  body.addEventListener('input',dismiss,options);
  format.addEventListener('change',dismiss,options);
  document.addEventListener('pointerdown',e=>{if(!bar.contains(e.target))dismiss();},options);
  document.addEventListener('focusin',e=>{if(!bar.contains(e.target)&&e.target!==body)dismiss();},options);
  document.addEventListener('scroll',e=>{if(mode && !popup.contains(e.target))dismiss();},{...options,capture:true});
  window.addEventListener('resize',dismiss,options);
  window.visualViewport?.addEventListener('resize',dismiss,options);
  return {dismiss,destroy(){dismiss();abort.abort();bar.remove();}};
}
