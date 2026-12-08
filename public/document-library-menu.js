export function bindLibraryMenu(entries,{available,choose}){
  const menu=document.createElement('div');
  menu.className='native-file-menu';menu.popover='auto';menu.setAttribute('role','menu');
  menu.setAttribute('aria-label','文档操作');
  const items=[['open','打开文档'],['rename','重命名'],['move','移动到文件夹'],['link','复制组织内链接']];
  for(const [action,label] of items){
    const b=document.createElement('button');b.type='button';b.dataset.command=action;
    b.setAttribute('role','menuitem');b.tabIndex=-1;b.textContent=label;menu.append(b);
  }
  entries.after(menu);
  let id='',anchor=null;
  const close=()=>{if(menu.matches(':popover-open'))menu.hidePopover();};
  function show(row,x,y){
    const trigger=row.querySelector('[data-doc-menu]');
    if(!available(trigger.dataset.docMenu))return;
    close();anchor=trigger;id=trigger.dataset.docMenu;
    menu.showPopover();
    menu.style.left=Math.max(4,Math.min(x,document.documentElement.clientWidth-menu.offsetWidth-4))+'px';
    menu.style.top=Math.max(4,Math.min(y,window.innerHeight-menu.offsetHeight-4))+'px';
    menu.firstElementChild.focus({preventScroll:true});
  }
  entries.addEventListener('contextmenu',event=>{
    const row=event.target.closest('.native-entry-row');
    if(!row)return;
    event.preventDefault();show(row,event.clientX,event.clientY);
  });
  entries.addEventListener('click',event=>{
    const trigger=event.target.closest('[data-doc-menu]');if(!trigger)return;
    const rect=trigger.getBoundingClientRect();show(trigger.parentElement,rect.left,rect.bottom);
  });
  entries.addEventListener('keydown',event=>{
    if(event.key!=='ContextMenu' && !(event.shiftKey && event.key==='F10'))return;
    const row=event.target.closest('.native-entry-row');if(!row)return;
    event.preventDefault();const rect=row.getBoundingClientRect();show(row,rect.left,rect.bottom);
  });
  menu.addEventListener('click',event=>{
    const button=event.target.closest('[data-command]');
    if(!button)return;
    close();anchor?.focus({preventScroll:true});void choose(button.dataset.command,id);
  });
  menu.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();close();anchor?.focus();return;}
    if(event.key==='Tab'){close();anchor?.focus();return;}
    const buttons=[...menu.children],i=buttons.indexOf(document.activeElement);
    const target={Home:0,End:buttons.length-1,ArrowDown:(i+1)%buttons.length,ArrowUp:(i+buttons.length-1)%buttons.length}[event.key];
    if(target!==undefined){event.preventDefault();buttons[target].focus();}
  });
  return {close,destroy(){close();menu.remove();}};
}
