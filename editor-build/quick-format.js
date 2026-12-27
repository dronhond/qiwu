import {commandForSlotValue} from '@docx-editor.dev/core/editor';

const marks=[
  ['B','加粗','bold'],
  ['I','斜体','italic'],
  ['U','下划线','underline']
];
const commonStyles={Normal:'正文',Title:'文档标题',Subtitle:'副标题',Quote:'引用',Caption:'题注',NoSpacing:'无间距',ListParagraph:'列表段落'};

export function bindQuickFormat(container,editor,addComment) {
  const doc=container.ownerDocument;
  const win=doc.defaultView;
  const lifetime=new AbortController();
  const listen=(node,type,fn,options={})=>node.addEventListener(type,fn,{...options,signal:lifetime.signal});
  const bar=doc.createElement('div');
  bar.className='qiwu-word-quick';
  bar.setAttribute('role','toolbar');
  bar.setAttribute('aria-label','选区快速格式');
  bar.hidden=true;
  container.append(bar);
  let anchorButton=null,explicit=false,dragging=false,composing=false,frame=0,pin=null;

  function close(returnFocus=false) {
    const trigger=anchorButton;
    anchorButton=null;explicit=false;bar.hidden=true;
    if(pin){editor.releaseSelection(pin);pin=null;}
    if(returnFocus){if(trigger?.isConnected)trigger.focus();else editor.focus();}
  }
  function selected() {
    const range=editor.getSelectionRange();
    return range && (range.anchor.blockId!==range.head.blockId || range.anchor.offset!==range.head.offset);
  }
  const style=doc.createElement('select');
  style.setAttribute('aria-label','快速段落样式');
  const choices=editor.getDocumentStyles().filter(item=>item.type==='paragraph');
  style.add(new Option('段落样式',''));
  for(const item of choices) {
    const heading=/^(?:heading|标题)\s*([1-9])$/i.exec(item.name||item.styleId);
    style.add(new Option(heading?'标题 '+heading[1]:commonStyles[item.styleId]||item.name||item.styleId,item.styleId));
  }
  if(choices.length)bar.append(style);
  const buttons=[];
  function add(text,label,command,mark) {
    const node=doc.createElement('button');
    node.type='button';node.textContent=text;node.title=label;node.setAttribute('aria-label',label);
    if(mark)node.dataset.mark=mark;
    node.onclick=()=>apply(command);
    buttons.push({node,command,mark});bar.append(node);
  }
  for(const [text,label,mark] of marks)add(text,label,{type:'toggleMark',mark},mark);
  add('高亮','黄色高亮',commandForSlotValue('text.highlight','yellow'));
  add('清除','清除格式',{type:'clearFormatting'});
  const comment=doc.createElement('button');
  comment.type='button';comment.textContent='批注';comment.title='添加批注';
  comment.onclick=()=>{addComment();close();};
  bar.append(comment);
  const more=doc.createElement('button');
  more.type='button';more.textContent='⋯';more.title='更多编辑操作';
  more.setAttribute('aria-label',more.title);more.setAttribute('aria-haspopup','menu');
  bar.append(more);
  function contextMenu(){
    const caret=editor.getCaretRect(),surface=container.querySelector('[contenteditable=true]');
    if(!surface || composing || container.closest('[inert]'))return;
    close();editor.focus();
    const rect=caret||surface.getBoundingClientRect();
    surface.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:win,button:2,
      clientX:Math.max(1,Math.min(win.innerWidth-1,rect.left)),clientY:Math.max(1,Math.min(win.innerHeight-1,rect.bottom))}));
  }
  more.onclick=contextMenu;
  function refresh() {
    if(bar.hidden)return;
    style.value=editor.getSelectionFormatting()?.styleId||'';
    for(const {node,command,mark} of buttons){
      node.disabled=!editor.can(command).ok;
      if(mark)node.setAttribute('aria-pressed',String(editor.isActive(command)));
    }
  }
  function apply(command) {
    if(!command || !editor.can(command).ok || container.closest('[inert]'))return;
    editor.exec(command);
    editor.focus();
    refresh();
  }
  style.onchange=()=>{if(style.value)apply(commandForSlotValue('styles.style',style.value));};
  listen(bar,'mousedown',event=>{
    if(event.target.closest('button'))event.preventDefault();
  });
  function position() {
    const anchor=anchorButton?.getBoundingClientRect()||editor.getCaretRect();
    if(!anchor)return close();
    const bounds=container.getBoundingClientRect();
    if(!explicit && (anchor.bottom<Math.max(0,bounds.top) || anchor.top>Math.min(win.innerHeight,bounds.bottom)))return close();
    const pad=8,width=bar.offsetWidth,height=bar.offsetHeight;
    const x=Math.max(pad,Math.min(anchor.left-width/2+anchor.width/2,win.innerWidth-width-pad));
    const above=anchor.top-height-pad;
    const y=above>pad && !anchorButton?above:Math.min(win.innerHeight-height-pad,anchor.bottom+pad);
    bar.style.left=Math.round(x)+'px';bar.style.top=Math.round(Math.max(pad,y))+'px';
  }
  function show(button=null) {
    if(composing || container.closest('[inert]') || !container.isConnected)return;
    explicit=!!button;anchorButton=button;
    if(bar.hidden){bar.hidden=false;pin=editor.retainSelection();}
    refresh();position();
  }
  function sync() {
    frame=0;
    if(composing || dragging || !container.isConnected || container.closest('[inert]'))return close();
    if(explicit && !bar.hidden){refresh();position();return;}
    const active=doc.activeElement;
    if(!selected() || (!active?.closest('[contenteditable=true]') && !bar.contains(active)) ||
      !container.contains(active) || container.querySelector('.docx-contextmenu'))return close();
    show();
  }
  function schedule(){if(!frame)frame=win.requestAnimationFrame(sync);}
  const off=editor.on('selectionChange',schedule);
  listen(container,'compositionstart',()=>{composing=true;close();});
  listen(container,'compositionend',()=>{composing=false;schedule();});
  listen(doc,'pointerdown',event=>{
    if(bar.contains(event.target))return;
    if(anchorButton?.contains(event.target))return;
    close();
    dragging=container.contains(event.target);
  },{capture:true});
  listen(doc,'pointerup',()=>{if(dragging){dragging=false;schedule();}},{capture:true});
  listen(doc,'pointercancel',()=>{dragging=false;close();});
  listen(doc,'focusin',event=>{
    if(!container.contains(event.target) && event.target!==anchorButton)close();
  });
  listen(container,'contextmenu',()=>{close();},{capture:true});
  listen(doc,'keydown',event=>{
    if((event.key==='ContextMenu' || (event.shiftKey && event.key==='F10')) && container.contains(event.target)){
      event.preventDefault();event.stopPropagation();contextMenu();return;
    }
    if(event.key==='Escape' && !bar.hidden && (container.contains(event.target) || event.target===anchorButton)){
      event.preventDefault();event.stopPropagation();close(true);
    }
  },{capture:true});
  listen(doc,'scroll',()=>{if(!bar.hidden)position();},{capture:true,passive:true});
  listen(win,'resize',()=>{if(!bar.hidden)position();});
  return {
    open(button){
      if(!button)return;
      if(explicit && !bar.hidden && button===anchorButton){close(true);return;}
      show(button);
      if(!bar.hidden)(bar.querySelector('select,button:not(:disabled)'))?.focus({preventScroll:true});
    },
    close,
    destroy(){lifetime.abort();off();win.cancelAnimationFrame(frame);close();bar.remove();}
  };
}
