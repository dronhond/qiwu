import {orgFetch} from './org-context.js';

const prefix='qiwu.cos.move.v1.';
const enc=new TextEncoder();
const actions={rename:'重命名',move:'移动'};
const option=(text,value)=>new Option(text,value);
function splitKey(key){
  const at=key.lastIndexOf('/');
  return {folder:at<0?'':key.slice(0,at),name:key.slice(at+1)};
}
function folderChoices(files){
  const dirs=new Set();
  for(const {key} of files){
    let folder=splitKey(key).folder;
    while(folder && !dirs.has(folder)){
      dirs.add(folder);folder=splitKey(folder).folder;
    }
  }
  return [...dirs].sort((a,b)=>a.localeCompare(b,'zh-CN'));
}

export function cosFileActions({contextScope,getState,isAdmin,openDialog,dialog,toast,refresh,render}){
  const memory=new Map(),busy=new Set();
  let active=null;
  function scope(){
    const state=getState();
    return state.backend==='cos' && state.storageTarget && contextScope()?prefix+contextScope()+'.'+state.storageTarget+'.':'';
  }
  function pending(){
    const p=scope();
    if(!p)return [];
    const map=new Map([...memory].filter(([k])=>k.startsWith(p)));
    try{
      for(let i=0;i<localStorage.length;i++){
        const key=localStorage.key(i);
        if(!key?.startsWith(p)||memory.has(key))continue;
        let task;
        try{task=JSON.parse(localStorage.getItem(key));}catch{continue;}
        if(task?.key===key && Object.hasOwn(actions,task.mode) && ['copy','cleanup'].includes(task.phase) && typeof task.token==='string')map.set(key,task);
      }
    }catch{}
    return [...map.values()];
  }
  function remember(task){
    try{localStorage.setItem(task.key,JSON.stringify(task));memory.delete(task.key);}
    catch{memory.set(task.key,task);}
  }
  function forget(task){
    memory.delete(task.key);
    try{localStorage.removeItem(task.key);}catch{}
    render();
  }
  async function call(task,data){
    if(!scope() || !task.key.startsWith(scope()))throw Error('当前组织或存储桶已变化，请重新打开文件库。');
    const response=await orgFetch('./api/cos/move',{method:'POST',cache:'no-store',
      headers:{'Content-Type':'application/json','X-Qiwu-Storage-Target':task.target},body:JSON.stringify(data)});
    const result=await response.json().catch(()=>null);
    if(!response.ok || !result){
      const error=Error(result?.error||'未能确认 COS 的处理结果，请检查连接后重试。');
      if(result?.remediation==='cos-cam-policy')error.remediation=result.remediation;
      throw error;
    }
    return result;
  }
  function visible(host){return host?.isConnected && dialog.open;}
  function panel(){
    return visible(active?.host)?active:null;
  }
  function showError(host,error){
    const message=host.querySelector('[data-cos-error]');
    message.textContent=error?.message||'';
    if(error?.remediation!=='cos-cam-policy')return;
    if(!isAdmin()){
      message.append(' 请联系本组织管理员核对 COS 授权。');
      return;
    }
    message.append(' 在本组织的存储设置中展开「获取密钥与更新 CAM 授权策略」，即可复制当前桶的策略。 ');
    const settings=document.createElement('button');
    settings.type='button';settings.className='text-button';settings.dataset.view='settings';
    settings.textContent='打开存储设置';
    message.append(settings);
  }
  function paint(task,working,error=''){
    const p=panel();
    if(!p || p.key!==task.key)return;
    const host=p.host,clean=task.phase==='cleanup';
    const policy=task.versioned?'本桶已开启版本控制。新名称保存本次复制的版本，历史版本留在原位置。确认隐藏后，COS 会给原名称添加删除标记。操作完成前，请暂停其他工具对这两个位置的写入。':clean?'目标文件已复制。栖物会保留原文件，直到你确认清理。清理前，请先暂停其他程序对原路径的写入。':
      '文件在同一 COS 桶内复制。关闭窗口后，可从文件库继续。';
    host.querySelector('[data-cos-policy]').textContent=policy+(memory.has(task.key)?' 此浏览器未能保存进度，请保持网页打开。':'');
    host.querySelector('[data-cos-progress]').textContent=clean?(working?'正在处理…':'复制已完成'):task.total>1?'复制进度 '+(task.completed||0)+' / '+task.total:working?'正在复制…':'等待继续复制';
    const main=host.querySelector('#cos-action-cleanup'),step=host.querySelector('[data-cos-step]');
    main.textContent=task.versioned?'确认隐藏原名称':'确认清理原位置';
    main.hidden=!clean;main.disabled=working;step.hidden=clean;step.disabled=working;
    step.textContent=working?'正在复制…':'继续复制';
    const abort=host.querySelector('[data-cos-abort]');
    abort.hidden=clean;abort.disabled=working;
    const keep=host.querySelector('[data-cos-keep]');keep.hidden=!clean;keep.disabled=working;
    showError(host,error);
    host.querySelector('[data-cos-discard]').hidden=!error||clean;
  }
  async function process(task,operation){
    if(busy.has(task.key))return;
    busy.add(task.key);
    let problem='',success='';
    async function run(lock=true){
      if(!lock)throw Error('另一个标签页正在处理此文件，请稍后重试。');
      const latest=pending().find(t=>t.key===task.key);
      if(!latest)throw Error('此项操作已结束，请关闭窗口并刷新文件库。');
      Object.assign(task,latest);
      if(operation==='step' && task.phase==='cleanup')return;
      if((operation==='cleanup'||operation==='keep') && task.phase!=='cleanup')throw Error('尚未完成复制。');
      if(operation==='discard'){
        if(task.phase==='cleanup')return;
        success='已移除本机进度记录';
        forget(task);return;
      }
      paint(task,true);
      const action=operation==='keep'?'abort':operation;
      do{
        const result=await call(task,{action,token:task.token});
        if(result.phase==='aborted'||result.phase==='done'){
          success=result.phase==='done'?'文件已'+actions[task.mode]:operation==='keep'?'已结束文件操作':'复制操作已取消，请核对两个位置';
          forget(task);return;
        }
        if(!['copy','cleanup'].includes(result.phase)||!result.token)throw Error('未能确认复制进度，请重试。');
        if(operation==='cleanup'&&result.phase!=='cleanup')throw Error('未能确认原文件清理结果，请刷新文件库。');
        Object.assign(task,{phase:result.phase,token:result.token,completed:result.completed,total:result.total,versioned:result.versioned===true});
        remember(task);paint(task,true);
        if(operation==='cleanup')throw Error('已重新核对两个位置，请再次点击「'+(task.versioned?'确认隐藏原名称':'确认清理原位置')+'」完成操作。');
        if(operation==='keep')throw Error('操作进度已更新，请重新确认如何处理原文件。');
        if(operation==='abort')throw Error(task.phase==='cleanup'?'目标文件已复制，请选择如何处理原文件。':'复制进度已更新，请再次确认是否取消。');
        if(panel()?.key!==task.key)break;
      }while(task.phase==='copy');
    }
    try{
      if(navigator.locks?.request)await navigator.locks.request(task.key,{ifAvailable:true},run);
      else await run();
    }catch(error){problem=error;}
    finally{busy.delete(task.key);paint(task,false,problem);}
    if(success){
      if(panel()?.key===task.key)dialog.close();
      const updated=await refresh();
      toast(success+(updated?'':'。文件列表暂未刷新。'));
    }else if(task.phase==='cleanup'){
      render();
      if(!problem)void refresh();
    }
  }
  function resume(task,auto=false){
    openDialog(actions[task.mode]+'文件','<div data-cos-task><dl class="detail-grid"><dt>原位置</dt><dd data-cos-source></dd><dt>目标位置</dt><dd data-cos-destination></dd></dl>'+
      '<p class="modal-note" data-cos-policy></p><p class="cos-action-progress" data-cos-progress role="status"></p><p class="cos-action-error" data-cos-error role="alert"></p>'+
      '<div class="dialog-actions"><button type="button" class="text-button" data-cos-discard hidden>移除本机记录</button>'+
      '<button type="button" class="secondary-button" data-cos-abort>取消复制</button><button type="button" class="secondary-button" data-cos-keep>保留两份并结束</button>'+
      '<button type="button" class="primary-button" data-cos-step>继续复制</button><button type="button" class="primary-button" id="cos-action-cleanup">确认清理原位置</button></div></div>');
    const host=dialog.querySelector('[data-cos-task]');active={host,key:task.key};
    host.querySelector('[data-cos-source]').textContent=task.source;
    host.querySelector('[data-cos-destination]').textContent=task.destination;
    host.querySelector('[data-cos-step]').onclick=()=>process(task,'step');
    host.querySelector('#cos-action-cleanup').onclick=()=>process(task,'cleanup');
    host.querySelector('[data-cos-abort]').onclick=()=>process(task,'abort');
    host.querySelector('[data-cos-keep]').onclick=()=>process(task,'keep');
    host.querySelector('[data-cos-discard]').onclick=()=>{
      if(!confirm('移除这条本机进度记录？请在 COS 检查原文件、目标文件和未完成的分块上传。'))return;
      void process(task,'discard');
    };
    paint(task,busy.has(task.key));
    if(auto)void process(task,'step');
  }
  function open(file,mode){
    const p=scope();
    if(!p || file.storageTarget!==getState().storageTarget){toast('目标存储已变化，请刷新文件库。');return;}
    const prior=pending().find(t=>t.source===file.key || t.destination===file.key);
    if(prior){resume(prior);return;}
    const {folder,name}=splitKey(file.key);
    if(!name || !file.etag){toast('请刷新文件库，重新选择要操作的文件。');return;}
    const rename=mode==='rename';
    const fields=rename?'<label class="field-label" for="cos-new-name">新文件名</label><input name="name" id="cos-new-name" class="text-input" autocomplete="off" required>':
      '<label class="field-label" for="cos-move-directory">目标目录</label><select id="cos-move-directory" class="text-input" name="directory"></select><label class="field-label" data-cos-new-folder hidden>新目录路径<input class="text-input" name="newDirectory" autocomplete="off" placeholder="例如 美术/已定稿"></label>';
    openDialog(actions[mode]+'文件','<form id="cos-action-form"><dl class="detail-grid"><dt>原位置</dt><dd data-cos-source></dd></dl>'+fields+
      '<p class="cos-action-destination">目标位置 <strong data-cos-destination></strong></p>'+
      '<p class="modal-note">将先在同一存储桶内复制文件，再由你确认清理原位置。</p><p data-cos-error class="cos-action-error" role="alert"></p>'+
      '<div class="dialog-actions"><button type="button" class="secondary-button" data-action="close-dialog">取消</button><button type="submit" class="primary-button" id="cos-action-submit">确认'+actions[mode]+'</button></div></form>');
    const form=dialog.querySelector('#cos-action-form'),btn=form.querySelector('[type=submit]'),error=form.querySelector('[data-cos-error]');
    const input=form.elements.namedItem('name'),directory=form.elements.directory,custom=form.elements.newDirectory;
    form.querySelector('[data-cos-source]').textContent=file.key;
    if(rename){input.value=name;input.focus();input.setSelectionRange(0,name.lastIndexOf('.')>0?name.lastIndexOf('.'):name.length);}
    else{
      directory.add(option('根目录',''));
      for(const f of folderChoices(getState().files))directory.add(option(f,f));
      directory.add(option('输入新目录…','/'));directory.value=folder;directory.focus();
    }
    function destination(){
      const dir=rename?folder:directory.value==='/'?custom.value.trim().replace(/^\/+|\/+$/g,''):directory.value;
      const leaf=rename?input.value:name;
      if(!leaf.trim()||/[\/\\\u0000-\u001f\u007f]/u.test(leaf)||['.','..'].includes(leaf))throw Error('请输入有效的文件名。');
      if(!rename && directory.value==='/'&&!dir)throw Error('请填写新目录，或在目标目录中选择根目录。');
      if(dir && (/[\\\u0000-\u001f\u007f]/u.test(dir)||dir.split('/').some(v=>!v||v==='.'||v==='..')))throw Error('请填写有效的目录路径，子目录之间用 / 分隔。');
      const path=dir?dir+'/'+leaf:leaf;
      if(enc.encode(path).length>1024)throw Error('完整对象键不能超过 1024 个 UTF-8 字节。');
      return path;
    }
    function update(){
      if(custom){const show=directory.value==='/';custom.parentElement.hidden=!show;custom.required=show;}
      let key='';try{key=destination();}catch{}
      form.querySelector('[data-cos-destination]').textContent=key||'—';error.textContent='';
    }
    form.addEventListener('input',update);
    directory?.addEventListener('change',()=>{update();if(directory.value==='/')custom.focus();});
    update();
    form.onsubmit=async event=>{
      event.preventDefault();
      if(btn.disabled)return;
      try{
        const dest=destination();
        if(dest===file.key)throw Error(rename?'新文件名与原文件名相同。':'文件已在此目录。');
        if(getState().files.some(f=>f.key===dest))throw Error('目标位置已有同名文件，请选择其他名称或目录。');
        const task={key:p+crypto.randomUUID(),target:file.storageTarget,mode,source:file.key,destination:dest};
        btn.disabled=true;error.textContent='正在检查原文件和目标位置…';
        const result=await call(task,{action:'prepare',source:file.key,destination:dest,size:file.size,modified:file.modified,etag:file.etag});
        if(!['copy','cleanup'].includes(result.phase)||!result.token)throw Error('无法确认复制任务，请重试。');
        Object.assign(task,{phase:result.phase,token:result.token,completed:result.completed,total:result.total,versioned:result.versioned===true});
        remember(task);render();
        if(visible(form))resume(task,true);
      }catch(e){showError(form,e);}
      finally{btn.disabled=false;}
    };
  }
  window.addEventListener('storage',event=>{if(scope() && event.key?.startsWith(scope()))render();});
  return {open,resume,pending};
}
