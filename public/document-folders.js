import {orgFetch} from './org-context.js';

const endpoint='./api/workspace-documents/folders';
async function request(suffix='',method='GET',body){
  const response=await orgFetch(endpoint+suffix,{method,cache:'no-store',headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});
  const data=await response.json().catch(()=>null);
  if(!response.ok || !data)throw Error(data?.error||'无法读取文档目录，请重试。');
  return data;
}
function el(tag,text){const node=document.createElement(tag);if(text!==undefined)node.textContent=text;return node;}
function action(label,actionName){
  const button=el('button',label);button.type='button';button.dataset.folderAction=actionName;
  return button;
}
export function bindDocumentFolders(host,{user,mayLeave,onNavigate,onDocumentMoved}){
  const key='qiwu.docs.folder.'+user.id+'.'+user.activeOrganization.id;
  let current=null,folders=[],generation=0;
  try{current=sessionStorage.getItem(key)||null;}catch{}
  const root=host;
  root.className='native-folders';
  root.innerHTML='<nav class="folder-path" aria-label="文档路径"></nav><div class="folder-tools"></div><div class="folder-list"></div><p class="folder-message" role="status"></p>';
  const nav=root.querySelector('nav'),tools=root.querySelector('.folder-tools'),list=root.querySelector('.folder-list'),message=root.querySelector('.folder-message');
  const folder=id=>folders.find(f=>f.id===id);
  function ancestors(id){
    const path=[];
    for(let item=folder(id);item && !path.includes(item);item=folder(item.parentId))path.unshift(item);
    return path;
  }
  function select(id){
    current=id;
    try{if(id)sessionStorage.setItem(key,id);else sessionStorage.removeItem(key);}catch{}
  }
  function openButton(id,name){
    const button=el('button',name);button.type='button';button.dataset.folderOpen=id||'';
    if(current===id)button.setAttribute('aria-current','location');
    return button;
  }
  function draw(){
    nav.replaceChildren(openButton(null,'全部文档'));
    for(const f of ancestors(current)){nav.append(el('span','›'),openButton(f.id,f.name));}
    tools.replaceChildren(action('新建文件夹','new'));
    if(current)tools.append(action('重命名','rename'),action('移动文件夹','move'),action('删除文件夹','delete'));
    list.replaceChildren();
    for(const f of folders.filter(f=>f.parentId===current).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))){
      const row=openButton(f.id,f.name);
      row.insertAdjacentHTML('afterbegin','<svg aria-hidden="true" class="icon"><use href="#i-folder"/></svg>');list.append(row);
    }
  }
  function applyFolders(items,revision){
    if(!root.isConnected || revision!==generation)return;
    folders=items;
    if(current && !folder(current))select(null);
    draw();message.textContent='';
  }
  async function dialog(kind,doc){
    if(root.querySelector('dialog[open]'))return;
    const source=current,item=folder(source);
    const titles={new:'新建文件夹',rename:'重命名文件夹',move:'移动文件夹',delete:'删除文件夹',document:'移动文档'};
    const dlg=el('dialog');dlg.className='folder-dialog';dlg.dataset.folderDialog='';
    const form=el('form');const heading=el('h2',titles[kind]);dlg.setAttribute('aria-label',titles[kind]);form.append(heading);
    if(kind==='document')form.append(el('p',doc.title));
    let nameInput,destination;
    if(kind==='new'||kind==='rename'){
      const label=el('label','文件夹名称');nameInput=el('input');nameInput.name='name';nameInput.required=true;nameInput.maxLength=64;
      if(kind==='rename')nameInput.value=item.name;
      label.append(nameInput);form.append(label);
    }else if(kind==='delete')form.append(el('p','确定删除「'+item.name+'」？只能删除空文件夹。'));
    else{
      const label=el('label','目标文件夹');
      destination=el('select');destination.name='parentId';
      if(kind==='document'){
        const prompt=el('option','请选择目标文件夹');
        prompt.value='choose';prompt.disabled=true;destination.append(prompt);
      }
      for(const target of [null,...folders.map(f=>f.id)]){
        const path=ancestors(target);
        if(kind==='move' && path.some(f=>f.id===source))continue;
        if(kind==='document' && target===source)continue;
        const option=el('option',['全部文档',...path.map(f=>f.name)].join(' / '));
        option.value=target||'';destination.append(option);
      }
      if(kind==='document')destination.selectedIndex=0;
      else destination.value=item.parentId||'';
      label.append(destination);form.append(label);
    }
    const feedback=el('p');feedback.setAttribute('role','status');form.append(feedback);
    const buttons=el('div');buttons.className='folder-dialog-actions';
    const cancel=action('取消','close'),submit=el('button',kind==='delete'?'确认删除':destination?'移动':'保存');
    cancel.className='secondary-button';submit.className=kind==='delete'?'danger-button':'primary-button';submit.type='submit';
    buttons.append(cancel,submit);form.append(buttons);dlg.append(form);
    (root.closest('.native-docs')||root).append(dlg);dlg.showModal();
    if(kind==='document'){
      submit.disabled=true;
      destination.onchange=()=>{submit.disabled=destination.selectedIndex<=0;};
      if(destination.options.length===1){
        destination.disabled=true;
        feedback.textContent='请先在组织文档中新建目标文件夹。';
      }
    }
    if(nameInput){nameInput.focus();nameInput.select();}else destination?.focus();
    cancel.onclick=()=>dlg.close();dlg.onclose=()=>dlg.remove();
    let pending=false;
    dlg.oncancel=event=>{if(pending)event.preventDefault();};
    const creationId=crypto.randomUUID();
    form.onsubmit=async event=>{
      event.preventDefault();
      if(pending || !form.reportValidity())return;
      if(kind==='document' && destination.selectedIndex<=0)return;
      if(kind==='delete' && !mayLeave())return;
      const targetFolder=destination?.value||null;
      pending=true;submit.disabled=cancel.disabled=true;
      try{
        let data;
        if(kind==='new')data=await request('','POST',{id:creationId,name:nameInput.value,parentId:source});
        if(kind==='rename')data=await request('/'+source,'PATCH',{version:item.version,name:nameInput.value});
        if(kind==='move')data=await request('/'+source,'PATCH',{version:item.version,parentId:destination.value||null});
        if(kind==='delete')data=await request('/'+source,'DELETE',{version:item.version});
        if(kind==='document')data=await request('/move-document','POST',{documentId:doc.id,from:source,to:targetFolder});
        if(!root.isConnected)return;
        ++generation;
        if(data.folders)folders=data.folders;
        if(kind==='delete')select(item.parentId);
        dlg.close();draw();message.textContent='';
        if(kind==='document')onDocumentMoved(doc.id,targetFolder,folder(targetFolder)?.name||'全部文档');
        if(kind==='delete')await onNavigate(current);
      }catch(error){feedback.textContent=error.message;}
      finally{pending=false;submit.disabled=cancel.disabled=false;}
    };
  }
  root.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if(!button || button.closest('dialog'))return;
    if(Object.hasOwn(button.dataset,'folderOpen')){
      const id=button.dataset.folderOpen||null;
      if(id===current || !mayLeave())return;
      select(id);draw();message.textContent='';void onNavigate(id);
    }else if(button.dataset.folderAction)void dialog(button.dataset.folderAction);
  });
  draw();
  return {get folderId(){return current;},get revision(){return generation;},applyFolders,
    showFolder(id){select(id);draw();},moveDocument:doc=>dialog('document',doc)};
}
