import { orgFetch } from './org-context.js';

const stages = {active:'进行中', review:'待验收', accepted:'已验收'};
const actions = {publish:'发布项目', submit:'提交验收', accept:'验收通过', return:'退回修改', assign:'更改负责人'};
const pastActions = {publish:'发布了项目', submit:'提交了验收', accept:'通过了验收', return:'退回了项目', assign:'更改了负责人'};
const filters = {all:'全部', ...stages};
const dateFormat = new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const escape = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
function time(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return '<time datetime="'+escape(value)+'">'+escape(dateFormat.format(date))+'</time>';
}
function status(value) {
  return '<span class="pr-status pr-'+(Object.hasOwn(stages,value)?value:'unknown')+'">'+escape(stages[value] || '状态未知')+'</span>';
}
function button(action,label,style='secondary-button') {
  return '<button type="button" class="'+style+'" data-project-action="'+action+'">'+label+'</button>';
}
function row(project) {
  return '<li><button type="button" class="pr-row" data-project-id="'+escape(project.id)+'">'+
    '<span class="pr-row-title"><strong>'+escape(project.title)+'</strong><small>'+escape(project.publishedByName)+' 发布 · 负责人 '+escape(project.assignee?.displayName || '未指定')+'</small></span>'+
    status(project.status)+'<span class="pr-due">'+(project.dueDate?escape(project.dueDate):'未设置')+'</span>'+icon('chevron')+'</button></li>';
}
function historyPanel(history) {
  return '<section class="panel pr-history"><h3>项目记录</h3><ol>'+Array.from(history).reverse().map(event=>
    '<li><div><strong>'+escape(event.actorName)+'</strong> '+escape(pastActions[event.action] || '更新了项目')+'</div>'+
    time(event.at)+(event.assignee || event.action==='assign'?'<p>负责人 '+escape(event.assignee?.displayName || '未指定')+'</p>':'')+
    (event.note?'<p>'+escape(event.note)+'</p>':'')+'</li>').join('')+'</ol></section>';
}
function form(action) {
  const publish = action==='publish', optional = action==='accept';
  const noteLabel = {submit:'交付说明',accept:'验收意见（选填）',return:'退回原因'};
  const placeholders = {submit:'说明已完成的工作，以及在哪里查看交付物',accept:'记录本次验收意见',return:'说明需要修改的内容'};
  const assigneeField='<label>项目负责人<select name="assigneeId" disabled><option value="">未指定</option></select></label>'+
    '<div data-assignee-status role="status">正在读取组织成员…</div>';
  const fields = publish?
    '<label>项目名称<input name="title" maxlength="100" required autocomplete="off" placeholder="输入项目名称"></label>'+
    '<label>项目说明（选填）<textarea name="description" rows="4" maxlength="2000" placeholder="填写目标、交付物或验收要求"></textarea></label>'+
    '<label class="pr-date-field">截止日期（选填）<input type="date" name="dueDate" max="9999-12-31"></label>'+assigneeField:
    action==='assign'?assigneeField:
    '<label>'+noteLabel[action]+'<textarea name="note" rows="3" maxlength="1000" '+(optional?'':'required')+' placeholder="'+placeholders[action]+'"></textarea></label>';
  return '<section class="panel pr-editor"><h2>'+actions[action]+'</h2><form data-project-form><fieldset>'+fields+
    '<div class="pr-buttons"><button type="submit" class="primary-button"'+(action==='assign'?' disabled':'')+'>'+actions[action]+'</button>'+
    button('cancel','取消')+'</div></fieldset><p class="pr-form-notice" role="status"></p></form></section>';
}

async function request(path, body) {
  const response=await orgFetch('./api/projects'+path,{method:body?'POST':'GET',cache:'no-store',credentials:'same-origin',
    headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  let data;
  try { data=await response.json(); }
  catch { throw Error('未收到项目数据，请检查连接后重试。'); }
  if (!response.ok) throw Object.assign(Error(data.error || '项目请求失败，请重试。'),{status:response.status});
  return data;
}

export function renderProjects(host,ctx) {
  let projects=[], selectedId='', selectedProject=null, filter='all', editing='', dirty=false, saving=false, loading=false, loaded=false, loadError='', nextCursor=null;
  let canPublish=false, canAccept=false, attempt=null;
  const permitted=permission=>ctx.user?.isAdmin || ctx.user?.permissions?.includes(permission);
  const leave=()=>!saving && (!dirty || confirm('离开后将丢弃尚未提交的项目内容，继续？'));
  host.addEventListener('qiwu:beforeleave',event=>{if(!leave())event.preventDefault();});
  function closeEditor() {editing='';dirty=false;attempt=null;}
  function header() {
    return '<header class="v-heading"><h1>项目管理</h1><div class="v-heading-tools">'+
      (editing?'':button('refresh',icon('refresh')+'刷新'))+
      (canPublish&&!selectedId&&!editing?button('publish','发布项目','primary-button'):'')+'</div></header>';
  }
  function list() {
    const visible=projects.filter(p=>filter==='all'||p.status===filter);
    const tabs=Object.entries(filters).map(([key,label])=>
      '<button type="button" data-project-filter="'+key+'" aria-pressed="'+(key===filter)+'">'+label+
      (nextCursor?'':' <span>'+(key==='all'?projects.length:projects.filter(p=>p.status===key).length)+'</span>')+'</button>').join('');
    return '<section class="panel pr-list"><div class="pr-filters" role="group" aria-label="按项目状态筛选">'+tabs+'</div>'+
      (visible.length?'<div class="pr-columns" aria-hidden="true"><span>项目名称</span><span>状态</span><span>截止日期</span></div>'+
        '<ul>'+visible.map(row).join('')+'</ul>':'<div class="v-empty"><span class="v-empty-icon">'+icon('folder')+'</span><strong>'+
        (filter==='all'?'还没有项目':nextCursor?'已加载的项目中没有匹配项':'暂无'+stages[filter]+'项目')+'</strong>'+
        (!projects.length?'<p>'+(canPublish?'点击「发布项目」，填写目标和交付要求。':'组织成员发布的项目将显示在这里。')+'</p>':'')+'</div>')+
        (nextCursor?'<div class="pr-more">'+button('more','加载更多项目')+'</div>':'')+'</section>';
  }
  function detail(p) {
    let choices='';
    if (!editing && p.status==='active') choices=button('submit','提交验收','primary-button');
    if (!editing && p.status==='review' && canAccept) choices=button('accept','验收通过','primary-button')+button('return','退回修改');
    if (!editing && canPublish) choices+=button('assign','更改负责人');
    return '<div class="pr-details"><div class="pr-main"><article class="panel pr-brief">'+status(p.status)+'<h2>'+escape(p.title)+'</h2>'+
      '<dl><div><dt>发布人</dt><dd>'+escape(p.history[0]?.actorName)+'</dd></div><div><dt>负责人</dt><dd>'+escape(p.assignee?.displayName || '未指定')+'</dd></div><div><dt>截止日期</dt><dd>'+escape(p.dueDate||'未设置')+'</dd></div></dl>'+
      (p.description?'<h3>项目说明</h3><p>'+escape(p.description)+'</p>':'')+
      (choices?'<div class="pr-buttons">'+choices+'</div>':'')+'</article>'+
      (editing?form(editing):'')+'</div>'+historyPanel(p.history)+'</div>';
  }
  function draw() {
    const p=selectedProject;
    const back=(selectedId||editing)?button('back','‹ 返回项目列表','text-button pr-back'):'';
    let content='';
    if(editing==='publish') content=form('publish');
    else if(p) content=detail(p);
    else if(!selectedId && loaded) content=list();
    host.innerHTML='<div class="pr-page">'+header()+back+
      (loadError?'<p role="alert" class="pr-load-error">'+escape(loadError)+'</p>':'')+
      (loading?'<p role="status" class="pr-loading">正在读取项目…</p>':'')+content+'</div>';
    if (loading) host.querySelector('[data-project-action=refresh]').disabled=true;
  }
  async function reload(more=false) {
    if(loading || saving || editing)return;
    loading=true; loadError=''; draw();
    try {
      const path=selectedId?'/'+encodeURIComponent(selectedId):(more?'?cursor='+encodeURIComponent(nextCursor):'');
      const data=await request(path);
      if(!host.isConnected)return;
      if(selectedId){
        selectedProject=data.project;
        projects=projects.map(p=>p.id===selectedId?data.project:p);
      }else{
        projects=more?[...new Map([...projects,...data.projects].map(p=>[p.id,p])).values()]:data.projects;
        nextCursor=data.nextCursor || null;
      }
      canPublish=Boolean(data.canPublish && permitted('projects.publish'));
      canAccept=Boolean(data.canAccept && permitted('projects.accept'));
      loaded=true;
    }catch(error){loadError=error.message;}
    finally {loading=false;if(host.isConnected)draw();}
  }
  async function loadAssignees(editor,current) {
    const select=editor.elements.assigneeId, status=editor.querySelector('[data-assignee-status]');
    status.textContent='正在读取组织成员…';
    try {
      const members=[];
      let cursor=null;
      do{
        const page=await request('/assignees'+(cursor?'?after='+encodeURIComponent(cursor):''));
        if(!editor.isConnected)return;
        members.push(...page.members);
        cursor=page.nextCursor;
      }while(cursor);
      members.sort((a,b)=>a.displayName.localeCompare(b.displayName,'zh-CN'));
      select.replaceChildren(new Option('未指定',''));
      for(const member of members){
        select.add(new Option(member.displayName + (member.position?'（'+member.position+'）':''),member.id));
      }
      if(current && !members.some(m=>m.id===current.id)){
        const old=new Option(current.displayName+'（已离开或停用）',current.id);
        old.disabled=true;select.add(old);
      }
      select.value=current?.id || '';
      select.disabled=false;
      status.textContent='';
      if(editing==='assign'){
        const submit=editor.querySelector('[type=submit]');
        select.onchange=()=>{submit.disabled=select.value===(current?.id || '');};
        select.focus();
      }
    }catch(error){
      if(!editor.isConnected)return;
      status.textContent=error.message+' ';
      const retry=document.createElement('button');
      retry.type='button';retry.className='text-button';retry.textContent='重新读取成员';
      retry.onclick=()=>{void loadAssignees(editor,current);};
      status.append(retry);
    }
  }
  function openEditor(action) {
    editing=action;dirty=false;attempt=null;draw();
    host.querySelector('[data-project-form] input, [data-project-form] textarea')?.focus();
    if(action==='publish'||action==='assign')void loadAssignees(host.querySelector('[data-project-form]'),action==='assign'?selectedProject.assignee:null);
  }
  host.addEventListener('click',event=>{
    const target=event.target.closest('button');
    if(!target || saving || loading)return;
    if(target.dataset.projectId){selectedId=target.dataset.projectId;selectedProject=null;void reload();return;}
    if(target.dataset.projectFilter){filter=target.dataset.projectFilter;draw();return;}
    switch(target.dataset.projectAction){
      case 'back':case 'cancel':
        if(!leave())return;
        if(target.dataset.projectAction==='back'){selectedId='';selectedProject=null;loadError='';}
        closeEditor();draw();break;
      case 'refresh':void reload();break;
      case 'more':if(nextCursor)void reload(true);break;
      case 'publish':case 'submit':case 'accept':case 'return':case 'assign':
        openEditor(target.dataset.projectAction);break;
    }
  });
  host.addEventListener('input',event=>{if(event.target.closest('[data-project-form]'))dirty=true;});
  host.addEventListener('submit',async event=>{
    const editor=event.target.closest('[data-project-form]');
    if(!editor)return;
    event.preventDefault();
    if(saving || !editing)return;
    const action=editing, project=selectedProject, notice=editor.querySelector('.pr-form-notice');
    const fields=Object.fromEntries(new FormData(editor));
    for(const key of Object.keys(fields))fields[key]=fields[key].trim();
    if(action==='publish'||action==='assign')fields.assigneeId=fields.assigneeId || null;
    if(action!=='publish')fields.version=project.version;
    const fingerprint=JSON.stringify(fields);
    if(!attempt || attempt.fingerprint!==fingerprint)attempt={fingerprint,requestId:crypto.randomUUID()};
    saving=true;editor.querySelector('fieldset').disabled=true;notice.textContent='正在保存…';
    try {
      const endpoint=action==='publish'?'':'/'+encodeURIComponent(project.id)+'/'+action;
      const data=await request(endpoint,{...fields,requestId:attempt.requestId});
      if(!host.isConnected)return;
      const updated=data.project;
      projects=action==='publish'?[updated,...projects.filter(p=>p.id!==updated.id)]:projects.map(p=>p.id===updated.id?updated:p);
      selectedId=updated.id;selectedProject=updated;filter='all';closeEditor();draw();
      host.querySelector('.pr-brief').classList.add('pr-updated');
      host.querySelector('.pr-history li')?.classList.add('pr-new-record');
      host.querySelector('.pr-brief h2')?.setAttribute('tabindex','-1');
      host.querySelector('.pr-brief h2')?.focus({preventScroll:true});
      ctx.toast?.(actions[action]+'成功');
    }catch(error){
      notice.textContent=error.message;
      if(error.status===409){
        notice.append(' ',document.createTextNode('请保留需要的文字，再刷新项目状态。'),' ');
        const refresh=document.createElement('button');
        refresh.type='button';refresh.className='secondary-button';refresh.textContent='刷新项目状态';
        refresh.onclick=()=>{if(leave()){closeEditor();void reload();}};
        notice.append(refresh);
      }
    }finally{saving=false;editor.querySelector('fieldset').disabled=false;}
  });
  void reload();
}
