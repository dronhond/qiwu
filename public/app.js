import {device} from './browser-store.js';
import {renderView} from './views.js';
import {makeTransfers} from './transfers.js';
import {cosDirect} from './cos-direct.js';
import {cosFileActions} from './cos-file-actions.js';
import {organization} from './organization.js';
import {bindOrganization,orgFetch} from './org-context.js';
import {renderConnections} from './connections.js';
import {renderDocuments} from './documents.js';
import {renderWorkspaceDocuments} from './workspace-documents.js';
import {consentRequest,renderDocumentAccess} from './document-access.js';
import {renderProjects} from './projects.js';
import {renderChat} from './chat.js';
import {startPresence} from './presence.js';
import {initSidebar} from './sidebar.js';
import {bindWorkspaceSwitcher} from './workspace-switcher.js';
import {invitations} from './invitations.js';
import {renderDrives} from './drives.js';

const $ = selector => document.querySelector(selector);
const escapeHTML = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
const screens = {dashboard:'工作台',projects:'项目管理',chat:'团队聊天',library:'文件库',drives:'团队网盘',transfers:'传输记录',repositories:'代码仓库',documents:'云文档','doc-access':'ChatGPT','codex-access':'Codex','feishu-documents':'飞书云文档','tencent-documents':'已连接的腾讯文档',members:'组织成员',account:'我的账号',organizations:'我的组织',invitation:'组织邀请',settings:'存储设置'};
const demo = location.protocol==='file:';
let account, transfers, presence, ready=false;
function allowed(view) {
  if (!Object.hasOwn(screens,view)) return false;
  if (view==='invitation') return !demo && Boolean(account);
  if (view==='doc-access'||view==='codex-access') return !demo && !!account && (!!consentRequest() || (!!account.activeOrganization && (account.isAdmin || account.permissions.includes('documents'))));
  if (demo) return !['members','account','organizations','projects','chat','drives','feishu-documents','tencent-documents'].includes(view);
  if (!account) return false;
  if (!account.activeOrganization) return ['account','organizations'].includes(view);
  if (view==='members') return account.isAdmin;
  const permission={settings:'files',library:'files',drives:'files',transfers:'files',repositories:'repositories',documents:'documents','feishu-documents':'documents','tencent-documents':'documents'}[view];
  return !permission || account.isAdmin || account.permissions.includes(permission);
}
let mountedView, mountedInvite, viewHost, stopChat, connectionDocument;
const providers = {cos:'腾讯云 COS',local:'本机存储',browser:'本机试用',r2:'Cloudflare R2',s3:'S3 对象存储',offline:'未连接',loading:'正在读取'};
const filters = {all:'所有类型',source:'源文件',images:'图像',other:'其他'};
const state = {view:'dashboard',backend:'loading',files:[],filter:'all',loadError:'',folder:'美术素材'};
const dialog = $('#app-dialog');
let previewURL, toastTimer, refreshId = 0, fetchPreview, frame;
const contextScope=()=>account?.activeOrganization ? account.id+'.'+account.activeOrganization.id : '';
const folderKey=()=>contextScope()?'qiwu.folder.'+contextScope():'qiwu.folder';
function formatSize(bytes) {
  if (!Number.isFinite(Number(bytes))) return '—';
  const units = ['B','KB','MB','GB','TB'];
  let value = Number(bytes), i=0;
  while (value>=1024 && i<units.length-1) { value/=1024; i++; }
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:i?1:0}).format(value)+' '+units[i];
}
function kind(f) {
  if (/\.(svg|psd|psb|ai|blend|fbx|glb|gltf|kra|clip|aseprite|sketch|fig|xd|c4d)$/i.test(f.name)) return 'source';
  if (f.type?.startsWith('image/')||/\.(jpe?g|png|webp|tiff?|exr|dds|tga|avif)$/i.test(f.name)) return 'images';
  return 'other';
}
function stamp(value) {
  if(!value) return '—';
  return new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
}
function toast(msg) {
  $('#toast').textContent=msg;
  $('#toast').classList.add('show','is-visible');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>$('#toast').classList.remove('show','is-visible'),3600);
}
function openDialog(title,body) {
  if(dialog.open) dialog.close();
  $('#dialog-title').textContent=title;
  $('#dialog-body').innerHTML=body;
  dialog.showModal();
}
dialog.addEventListener('close',()=>{
  fetchPreview?.abort();
  if(previewURL) URL.revokeObjectURL(previewURL);
  previewURL=null;
});
dialog.addEventListener('click',e=>{
  if(e.target!==dialog) return;
  const r=dialog.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom) dialog.close();
});
function groupIcon(f) {
  const grp=kind(f);
  const tone=grp==='source'?'purple':grp==='images'?'blue':'amber';
  return '<span class="file-icon tone-'+tone+'">'+icon(grp==='source'?'layers':grp==='images'?'image':f.name.endsWith('.gpl')?'palette':'file')+'</span>';
}
function rows(files) {
  return files.map(f=>{
    const ref=escapeHTML(f.key);
    const dir=f.key.slice(0,Math.max(0,f.key.lastIndexOf('/')))||'根目录';
    const ext=f.name.includes('.')?f.name.split('.').at(-1).slice(0,12).toUpperCase():'文件';
    return '<tr><td><div class="file-cell">'+groupIcon(f)+'<span class="row-name"><button class="filename-btn" data-file="'+ref+'">'+escapeHTML(f.name)+'</button><small>'+escapeHTML(dir)+'</small></span></div></td><td><span class="type-tag">'+escapeHTML(ext)+'</span></td><td>'+formatSize(f.size)+'</td><td>'+stamp(f.modified)+'</td><td><button class="icon-button" data-file="'+ref+'" aria-label="'+escapeHTML(f.name)+' 的文件操作">'+icon('more')+'</button></td></tr>';
  }).join('');
}
function provider() { return providers[state.backend] || '未连接'; }
function renderHome() {
  const useDrives=state.backend==='unconfigured';
  $('#drive-home').hidden=!useDrives;
  $('.overview-row').hidden=useDrives;
  $('.recent-panel').hidden=useDrives;
  const missing=Boolean(state.loadError)||state.backend==='loading';
  const parts={source:0,images:0,other:0};
  state.files.forEach(f=>parts[kind(f)]++);
  const count=state.files.length;
  const pct1=100*parts.source/count||0, pct2=100*parts.images/count+pct1||0;
  $('#storage-donut').style.setProperty('--ring',count?'conic-gradient(#9472c8 0 '+pct1+'%,#a8bda7 '+pct1+'% '+pct2+'%,#dfbd92 '+pct2+'% 100%)':'#ece7f4');
  $('#storage-total').textContent=missing?'—':new Intl.NumberFormat('zh-CN',{notation:'compact'}).format(count);
  for(const k of Object.keys(parts)) $('#legend-'+k).textContent=missing?'—':parts[k].toLocaleString();
  $('#storage-size').textContent=missing?'—':formatSize(state.files.reduce((n,f)=>n+f.size,0));
  $('#storage-provider').textContent=provider();
  $('#upload-caption').textContent=state.backend==='browser'||state.backend==='local'?'当前为本机试用，可一次选择多个文件':'支持批量上传，也可以从设备中选择文件';
  const term=$('#recent-search').value.trim().toLocaleLowerCase();
  const matches=state.files.filter(f=>(state.filter==='all'||kind(f)===state.filter)&&(f.key+' '+f.name).toLocaleLowerCase().includes(term));
  const recentBody=$('#recent-body');
  if(matches.length) {
    recentBody.innerHTML=rows(matches.slice(0,5));
  } else {
    recentBody.replaceChildren();
    const empty=recentBody.insertRow().insertCell();
    empty.colSpan=5;
    empty.className='empty-state';
    if(state.loadError) empty.textContent=state.loadError;
    else if(state.backend==='loading') empty.textContent='正在读取文件…';
    else empty.textContent=count?'没有匹配的文件':'暂无文件，上传后会显示在这里。';
  }
  const btn=$('[data-action="filter"]');
  btn.classList.toggle('filter-on',state.filter!=='all');
  btn.title='类型筛选 · '+filters[state.filter];
  btn.querySelector('span').textContent=state.filter==='all'?'筛选':filters[state.filter];
}
function makeUserTransfers(){return makeTransfers({
  historyScope:contextScope(),
  getBackend:()=>state.backend,
  getTarget:()=>state.storageTarget,
  getCosOrigin:()=>state.cosOrigin,
  notifyChange:()=>{
    if(frame) return;
    frame=requestAnimationFrame(()=>{frame=0;if(state.view==='transfers') render();});
  },
  onUploaded:()=>refresh()
});}
function render() {
  if(!ready)return;
  const home=state.view==='dashboard';
  $('#dashboard').hidden=!home;
  $('#workspace-view').hidden=home;
  $('#breadcrumb-current').textContent=screens[state.view];
  document.title=screens[state.view]+(account?.activeOrganization?' · '+account.activeOrganization.name:'')+' · 栖物';
  for(const item of document.querySelectorAll('.nav-link[data-view]')){
    const active=item.dataset.view===state.view || item.dataset.view==='documents' && ['feishu-documents','tencent-documents'].includes(state.view);
    item.classList.toggle('is-active',active);
    if(active) item.setAttribute('aria-current','page'); else item.removeAttribute('aria-current');
  }
  const changed = mountedView !== state.view || (state.view==='invitation' && mountedInvite!==state.inviteToken);
  if(changed){
    if(stopChat){stopChat();stopChat=null;}
    mountedView=state.view;
    mountedInvite=state.inviteToken;
    viewHost=document.createElement('div');
    viewHost.className='workspace-page';
    $('#workspace-view').replaceChildren(viewHost);
    presence?.refresh();
  }
  if(home) {if(allowed('library'))renderHome();}
  else if(state.view==='invitation'){
    if(changed)void invitations.show(viewHost,{token:state.inviteToken,user:account,request:organization.request,mayChange,
      onExit:()=>go(allowed('dashboard')?'dashboard':'organizations'),onJoined:status=>restart(status==='active'?'dashboard':'organizations')});
  }
  else if(['account','members','organizations'].includes(state.view)) {
    const view={account:organization.renderAccount,members:organization.renderMembers,organizations:organization.renderOrganizations}[state.view];
    if(changed)view(viewHost,{user:account,presence,profileChanged,go,mayChange,restart});
  }
  else if(state.view==='projects'){
    if(changed)renderProjects(viewHost,{user:account,go,toast});
  }
  else if(state.view==='chat'){
    if(changed)stopChat=renderChat(viewHost,{user:account,presence});
  }
  else if(state.view==='drives'){
    if(changed)renderDrives(viewHost,{user:account,toast});
  }
  else if(state.view==='documents'){
    if(changed){
      if(demo)renderDocuments(viewHost,{go,toast});
      else{
        renderWorkspaceDocuments(viewHost,{user:account,toast});
        void showExistingDocumentConnections(viewHost);
      }
    }
  }
  else if(state.view==='doc-access'||state.view==='codex-access'){
    if(changed)renderDocumentAccess(viewHost,{user:account,go,source:connectionDocument,provider:state.view==='codex-access'?'codex':'chatgpt'});
  }
  else if(state.view==='feishu-documents'){
    if(changed){
      const host=viewHost;
      host.textContent='正在打开飞书云文档…';
      void import('./feishu-documents.js').then(({renderFeishuDocuments})=>{
        if(host.isConnected)renderFeishuDocuments(host);
      }).catch(()=>{if(host.isConnected)host.textContent='无法加载飞书云文档，请刷新页面重试。';});
    }
  }
  else if(state.view==='repositories'||state.view==='tencent-documents'){
    if(changed)(state.view==='tencent-documents'?renderDocuments:renderConnections)(viewHost,{go,toast});
  }
  else renderView(state.view,viewHost,{
    ...state,provider:provider(),defaults:state.folder,jobs:transfers.jobs,rows,formatSize,go,openFile,fileActions,canUseDrives:allowed('drives'),
    refresh:async()=>{const ok=await refresh(); toast(ok?'已刷新连接状态':state.loadError);return ok;},
    openUpload:()=>state.backend==='unconfigured'?go('drives'):$('#file-input').click(),
    saveFolder(folder){const normalized=normalizeFolder(folder); state.folder=normalized;try{localStorage.setItem(folderKey(),normalized);}catch{} toast('默认上传目录已保存');},
    retryJob:id=>transfers.retry(id),
    confirmCancel(id){openDialog('取消这次传输？','<p>已完成的文件会保留。</p><div class="dialog-actions"><button class="secondary-button" data-action="close-dialog">继续传输</button><button class="danger-button" id="cancel-job">取消传输</button></div>');$('#cancel-job').onclick=()=>{transfers.cancel(id);dialog.close();};}
  });
}
function closeMenu() {document.body.classList.remove('nav-open');$('[data-action=menu]').setAttribute('aria-expanded','false');}
async function showExistingDocumentConnections(host) {
  try{
    const response=await orgFetch('./api/docs/config',{cache:'no-store'});
    if(!response.ok || !(await response.json()).documents?.length || !host.isConnected)return;
    const link=document.createElement('button');
    link.type='button';link.className='org-switch';link.dataset.view='tencent-documents';
    link.textContent='打开已连接的腾讯文档';host.after(link);
  }catch{}
}
function go(view,source) {
  if(!ready)return;
  const invite=!demo && view.startsWith('invite=')?view.slice(7):null;
  if(invite!==null)view='invitation';
  else if(view==='invitation')view='organizations';
  if(!allowed(view)) view=allowed('dashboard')?'dashboard':'organizations';
  if((state.view!==view || invite!==null && invite!==state.inviteToken) && viewHost && !viewHost.dispatchEvent(new CustomEvent('qiwu:beforeleave',{bubbles:true,cancelable:true,detail:{next:view}}))){
    history.replaceState(null,'','#'+(state.view==='invitation'?'invite='+state.inviteToken:state.view));
    return;
  }
  const navigatingFromDrawer=document.body.classList.contains('nav-open');
  if(view!==state.view)connectionDocument=view==='doc-access'?source:null;
  closeMenu();
  if(dialog.open) dialog.close();
  state.view=view;
  state.inviteToken=invite;
  const fragment=invite!==null?'invite='+invite:view;
  if(location.hash!=='#'+fragment) location.hash=fragment;
  render();window.scrollTo(0,0);
  if(navigatingFromDrawer) $('#main-content').focus({preventScroll:true});
}
window.addEventListener('hashchange',()=>{if(ready)go(location.hash.slice(1));else void initialize();});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && document.body.classList.contains('nav-open')){
    closeMenu();
    $('[data-action=menu]').focus();
  }
});
async function refresh() {
  if(!ready || !allowed('library'))return false;
  const run=++refreshId;
  try {
    let files=[], cursor='', backend, target, cosOrigin;
    const cursors=new Set();
    do {
      const response=await orgFetch('./api/files'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{
        cache:'no-store', headers:cursor?{'X-Qiwu-Storage-Target':target}:{}
      });
      if(!response.ok) throw Error((await response.json().catch(()=>({}))).error||'无法读取存储，请检查连接后重试。');
      const page=await response.json(); backend=page.backend;
      if(backend==='cos') {
        const host=new URL(page.cosOrigin);
        if(host.protocol!=='https:' || host.origin!==page.cosOrigin || (cursor && cosOrigin!==host.origin)) {
          throw Error('无法确认 COS 文件域名，请刷新存储连接。');
        }
        cosOrigin=host.origin;
      }
      const listedTarget=response.headers.get('X-Qiwu-Storage-Target');
      if(!listedTarget || (target && target!==listedTarget)) throw Error('无法确认当前存储桶，请刷新后重试。');
      target=listedTarget;
      files=files.concat(page.files);cursor=page.truncated?page.cursor:'';
      if(cursor&&cursors.has(cursor)) throw Error('列表分页发生变化，请刷新。');
      cursors.add(cursor);
    } while(cursor);
    if(run!==refreshId)return false;
    state.files=files.map(f=>({...f,storageBackend:backend,storageTarget:target}))
      .sort((a,b)=>new Date(b.modified)-new Date(a.modified));
    state.storageTarget=target;state.backend=backend;state.cosOrigin=cosOrigin;state.loadError='';
  } catch(err) {
    if(run!==refreshId) return false;
    state.backend='offline';state.storageTarget=null;state.cosOrigin=null;state.loadError=err.message||'暂时无法读取存储。';
    state.files=[];
  }
  render();
  return !state.loadError;
}
function normalizeFolder(path) {
  const folder=path.trim().replace(/^\/+|\/+$/g,'');
  if(folder&&(/[\u0000-\u001f\u007f\\]/.test(folder)||folder.split('/').some(s=>!s||s==='.'||s==='..')||new TextEncoder().encode(folder).length>800)) throw Error('请使用有效的目录名，子目录之间用 / 分隔。');
  return folder;
}
function prepareUpload(fileList) {
  if(!ready || !allowed('library'))return;
  const selected=Array.from(fileList);
  if(!selected.length)return;
  if(state.backend==='unconfigured'){go('drives');toast('打开团队的共享文件夹，在网盘中上传文件。');return;}
  if(state.backend==='offline'||state.backend==='loading'){toast(state.loadError||'正在读取存储状态，请稍候。');return;}
  const originalBackend=state.backend;
  const originalTarget=state.storageTarget;
  const local=['local','browser'].includes(originalBackend);
  const explanation=local?'腾讯云 COS 尚未接入。此次文件只保存到'+(originalBackend==='browser'?'当前浏览器':'本机预览目录')+'。':'目标存储为 '+provider()+'。';
  openDialog('上传 '+selected.length+' 个文件','<p class="modal-note">'+explanation+'</p><div class="selected-files">'+selected.slice(0,6).map(f=>'<div>'+icon('file')+'<span>'+escapeHTML(f.name)+'</span><small>'+formatSize(f.size)+'</small></div>').join('')+(selected.length>6?'<small>另有 '+(selected.length-6)+' 个文件</small>':'')+'</div><label class="field-label" for="upload-folder">上传目录</label><input id="upload-folder" class="text-input" placeholder="根目录" value="'+escapeHTML(state.folder)+'"><p id="upload-error" role="alert"></p><div class="dialog-actions"><button class="secondary-button" data-action="close-dialog">取消</button><button id="start-upload" class="primary-button">'+(local?'保存到本机':'开始上传')+'</button></div>');
  $('#start-upload').onclick=()=>{
    try {
      if(state.backend!==originalBackend || state.storageTarget!==originalTarget) throw Error('连接状态已变化，请重新选择文件。');
      const folder=normalizeFolder($('#upload-folder').value);
      transfers.add(selected,folder,originalBackend,originalTarget);
      dialog.close();go('transfers');
    } catch(e) {$('#upload-error').textContent=e.message;}
  };
}
const objectURL=f=>'./api/object?'+new URLSearchParams({key:f.key,target:f.storageTarget});
function checkFileTarget(f) {
  if(f.storageTarget!==state.storageTarget || f.storageBackend!==state.backend) {
    throw Error('目标存储已变化，请刷新文件库后重新选择文件。');
  }
}
async function blobFor(f,signal) {
  checkFileTarget(f);
  if(f.storageBackend==='cos') return cosDirect.preview(f.storageTarget,state.cosOrigin,f.key,signal);
  if(f.storageBackend==='browser'){
    const blob=await device.blob(f.key);if(!blob)throw Error('没有找到这个本机文件。');return blob;
  }
  const response=await orgFetch(objectURL(f),{signal});
  if(!response.ok)throw Error((await response.json().catch(()=>({}))).error||'无法读取文件，请刷新文件库。');
  return response.blob();
}

// An actual attachment link preserves the user's click gesture on desktop and mobile.
function prepareCosDownload(f, button) {
  const controller=new AbortController();
  dialog.addEventListener('close',()=>controller.abort(),{once:true});
  async function prepare() {
    button.disabled=true;
    button.textContent='正在准备下载…';
    try {
      checkFileTarget(f);
      const ticket=await cosDirect.download(f.storageTarget,state.cosOrigin,f.key,controller.signal);
      if(!dialog.open || !button.isConnected) return;
      const link=document.createElement('a');
      link.href=ticket.url;
      link.download=f.name;
      link.id=button.id;
      link.className=button.className;
      link.innerHTML=icon('download')+'下载文件';
      link.referrerPolicy='no-referrer';
      link.rel='noreferrer';
      link.onclick=event=>{
        try {checkFileTarget(f);} catch(e){event.preventDefault();toast(e.message);return;}
        if(ticket.expires<=Date.now()+5000) {
          event.preventDefault();
          link.replaceWith(button);
          void prepare();
        }
      };
      button.replaceWith(link);
    }catch(error) {
      if(controller.signal.aborted) return;
      button.textContent='重新获取下载链接';
      button.disabled=false;
      toast(error.message);
    }
  }
  button.onclick=prepare;
  void prepare();
}
async function openFile(f) {
  if(!f)return;
  const safeImage=/\.(jpe?g|png|gif|webp|avif)$/i.test(f.name)&&f.size<=20*1024*1024;
  const cosActions=f.storageBackend==='cos' && !f.key.endsWith('/') ?
    '<div class="cos-file-actions"><button type="button" class="secondary-button" id="rename-object">重命名</button><button type="button" class="secondary-button" id="move-object">移动到</button></div>':'';
  openDialog('文件详情','<div class="file-heading">'+groupIcon(f)+'<strong>'+escapeHTML(f.name)+'</strong></div>'+
    '<dl class="detail-grid"><dt>所在位置</dt><dd>'+escapeHTML(f.key)+'</dd><dt>文件大小</dt><dd>'+formatSize(f.size)+'</dd><dt>存储位置</dt><dd>'+escapeHTML(provider())+'</dd></dl>'+
    cosActions+'<div id="preview-pane"></div><div class="dialog-actions"><button class="danger-button" id="delete-object">删除文件</button>'+(safeImage?'<button class="secondary-button" id="show-preview">预览图片</button>':'')+'<button class="primary-button" id="download-file">'+icon('download')+'下载文件</button></div>');
  $('#rename-object')?.addEventListener('click',()=>fileActions.open(f,'rename'));
  $('#move-object')?.addEventListener('click',()=>fileActions.open(f,'move'));
  const preview=async()=>{
    const pane=$('#preview-pane');
    pane.textContent='正在读取预览…';
    try{
      fetchPreview=new AbortController();
      const blob=await blobFor(f,fetchPreview.signal);
      if(!dialog.open||pane!==$('#preview-pane'))return;
      previewURL=URL.createObjectURL(blob);
      const img=new Image();img.alt=f.name;img.src=previewURL;img.className='file-preview';
      img.onerror=()=>{pane.textContent='此文件无法预览，可以下载后查看。';};
      pane.replaceChildren(img);
    }catch(e){if(e.name!=='AbortError')pane.textContent=e.message;}
  };
  $('#show-preview')?.addEventListener('click',e=>{e.currentTarget.hidden=true;preview();});
  if(f.storageBackend==='cos') prepareCosDownload(f,$('#download-file'));
  else $('#download-file').onclick=async()=>{
    const a=document.createElement('a');a.download=f.name;
    try {
      checkFileTarget(f);
      const url=URL.createObjectURL(await blobFor(f));a.href=url;setTimeout(()=>URL.revokeObjectURL(url),30000);
      document.body.append(a);a.click();a.remove();
    }catch(e){toast(e.message);}
  };
  $('#delete-object')?.addEventListener('click',()=>{
    try {checkFileTarget(f);} catch (e) {toast(e.message);return;}
    openDialog('删除这个文件？','<p class="modal-note">将从'+escapeHTML(provider())+'删除 <strong>'+escapeHTML(f.key)+'</strong>。此操作无法在工作台撤销。</p><div class="dialog-actions"><button class="secondary-button" data-action="close-dialog">保留文件</button><button class="danger-button" id="confirm-delete">确认删除</button></div>');
    $('#confirm-delete').onclick=async e=>{
      const btn=e.currentTarget;btn.disabled=true;
      try{
        checkFileTarget(f);
        if(f.storageBackend==='browser')await device.remove(f.key);else{const r=await orgFetch(objectURL(f),{method:'DELETE',headers:{'X-Qiwu-Storage-Target':f.storageTarget}});if(!r.ok)throw Error((await r.json()).error);}
        dialog.close();await refresh();toast('文件已删除');
      }catch(e){btn.disabled=false;toast(e.message||'删除未完成，请重试。');}
    };
  });
}
document.addEventListener('click',e=>{
  const nav=e.target.closest('[data-view]');
  if(nav){
    const source=nav.dataset.connectDocument?{id:nav.dataset.connectDocument,title:nav.dataset.connectTitle}:null;
    go(nav.dataset.view,source);return;
  }
  const file=e.target.closest('[data-file]');
  if(file){
    openFile(state.files.find(f=>f.key===file.dataset.file));return;
  }
  const action=e.target.closest('[data-action]')?.dataset.action;
  switch(action){
    case 'close-dialog':dialog.close();break;
    case 'upload':if(state.backend==='unconfigured')go('drives');else $('#file-input').click();break;
    case 'menu':document.body.classList.add('nav-open');$('[data-action=menu]').setAttribute('aria-expanded','true');$('.nav-close').focus();break;
    case 'close-menu':closeMenu();$('[data-action=menu]').focus();break;
    case 'refresh':refresh();break;
    case 'filter':{
      openDialog('按类型筛选','<div class="filter-list">'+Object.entries(filters).map(([k,v])=>'<button data-filter="'+k+'" class="secondary-button" aria-pressed="'+(k===state.filter)+'">'+v+'</button>').join('')+'</div>');
      $('#dialog-body').onclick=e=>{if(e.target.dataset.filter){state.filter=e.target.dataset.filter;dialog.close();renderHome();}};
    }
  }
});
$('#file-input').addEventListener('change',e=>{prepareUpload(e.target.files);e.target.value='';});
$('#recent-search').addEventListener('input',renderHome);
const drop=$('#dropzone');
let depth=0;
drop.addEventListener('dragenter',e=>{e.preventDefault();depth++;drop.classList.add('dragging');});
drop.addEventListener('dragover',e=>{e.preventDefault();e.dataTransfer.dropEffect='copy';});
drop.addEventListener('dragleave',()=>{if(--depth<=0)drop.classList.remove('dragging');});
drop.addEventListener('drop',e=>{e.preventDefault();depth=0;drop.classList.remove('dragging');prepareUpload(e.dataTransfer.files);});
window.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});
window.addEventListener('drop',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});
const today=new Date();
$('#current-date').textContent=new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'}).format(today);
function profileChanged(user) {
  account=user;
  refreshSwitcher();
  if(!user)return;
  $('#sidebar-name').textContent=user.displayName;
  $('#sidebar-position').textContent=user.position||'我的账号';
  $('.avatar').textContent=(Array.from(user.displayName)[0]||'我');
  $('#brand-workspace').textContent=user.activeOrganization?.name||'个人账号';
  $('#workspace-name').textContent=user.activeOrganization?.name||'栖物';
}
function mayChange(form) {
  if(viewHost && !viewHost.dispatchEvent(new CustomEvent('qiwu:beforeleave',{bubbles:true,cancelable:true,detail:{next:'organizations',form}})))return false;
  if(transfers?.jobs.some(job=>['active','waiting'].includes(job.status))){
    return confirm('还有文件正在或等待上传。继续将中断当前标签页的传输。');
  }
  return true;
}
function restart(view) {
  presence?.stop();
  ready=false;
  $('#authenticated-workspace').hidden=true;
  history.replaceState(null,'','#'+view);
  organization.signalSession();
  location.reload();
}
async function switchWorkspace(organizationId){
  if(organizationId===account?.activeOrganization?.id)return true;
  if(!mayChange())return false;
  await organization.request('switch','POST',{organizationId});
  restart('dashboard');
  return true;
}

function startWorkspace(user) {
  if(ready)return;
  if(!demo && (!user || user.mustChangePassword || user.status!=='active'))return;
  profileChanged(user);ready=true;
  if(!demo)bindOrganization(user.activeOrganization?.id||null);
  if(!demo&&user.activeOrganization)presence=startPresence(user);
  if(contextScope())device.bind(contextScope());
  try{state.folder=localStorage.getItem(folderKey())??state.folder;}catch{}
  if(allowed('library'))transfers=makeUserTransfers();
  for(const node of document.querySelectorAll('[data-view]')) node.hidden=!allowed(node.dataset.view);
  $('#demo-indicator').hidden=!demo;
  $('.sidebar nav .nav-label').hidden=!allowed('dashboard');
  const files=allowed('library');
  $('.overview-row').hidden=!files;
  $('.recent-panel').hidden=!files;
  $('#workspace-shortcuts').innerHTML=['projects','repositories','documents',...(files?[]:['account'])]
    .filter(allowed).map(v=>'<button type="button" data-view="'+v+'">'+icon({projects:'project',repositories:'code',documents:'file',account:'roles'}[v])+screens[v]+'</button>').join('');
  $('#org-gate').hidden=true;
  $('#authenticated-workspace').hidden=false;
  const linkedDocument=!demo && new URLSearchParams(location.search).has('document');
  const accessView=location.hash==='#codex-access'?'codex-access':'doc-access';
  go(!demo && consentRequest()?accessView:linkedDocument && allowed('documents')?'documents':location.hash.slice(1));
  if(files) void refresh();
}

function enterAfterLogin(user) {
  if(['','#account','#organizations'].includes(location.hash))history.replaceState(null,'','#'+(user.activeOrganization?'dashboard':'organizations'));
  startWorkspace(user);
}
let initialization=0;
async function initialize() {
  const attempt=++initialization;
  if(demo){startWorkspace(null);return;}
  const gate=$('#org-gate');
  try {
    const {user}=await organization.request('session');
    if(attempt!==initialization || ready)return;
    if(user && !user.mustChangePassword && user.status==='active') startWorkspace(user);
    else if(!user && location.hash.startsWith('#invite=')){
      void invitations.show(gate,{token:location.hash.slice(8),user:null,request:organization.request,
        onLogin:()=>organization.gate(gate,null,enterAfterLogin),onExit:()=>{history.replaceState(null,'',location.pathname+location.search);organization.gate(gate,null,enterAfterLogin);}});
    }else organization.gate(gate,user,enterAfterLogin);
  }catch(error){
    gate.innerHTML='<div class="org-auth"><h1>暂时无法进入工作台</h1><p></p><button type="button" class="secondary-button">重试</button></div>';
    gate.querySelector('p').textContent=error.message;
    gate.querySelector('button').onclick=initialize;
  }
}
if(!demo) {
  window.addEventListener('storage',e=>{if(e.key==='qiwu.org.session-event')void verifyContext();});
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  async function verifyContext(){
    try{
      const {user}=await organization.request('session');
      if(!ready){if(user)location.reload();return;}
      if(user && user.id===account.id && user.activeOrganization?.id!==account.activeOrganization?.id) {
        presence?.stop();
        if(mayChange())location.reload();
        else toast('当前组织已在其他标签页切换。请复制需要保留的草稿，再刷新此页。');
      }else if(!user || user.id!==account.id || user.mustChangePassword || user.status!=='active' ||
        user.isAdmin!==account.isAdmin || String(user.permissions)!==String(account.permissions)) location.reload();
      else profileChanged(user);
    }catch(error){if(error.status===401 || error.status===403) location.reload();}
  }
  document.addEventListener('visibilitychange',()=>{if(!document.hidden && ready)void verifyContext();});
}
const refreshSwitcher=bindWorkspaceSwitcher({getUser:()=>account,onSwitch:switchWorkspace,onManage:()=>go('organizations')});
const fileActions=demo?null:cosFileActions({contextScope,getState:()=>state,isAdmin:()=>Boolean(account?.isAdmin),dialog,openDialog,toast,render,refresh});
initSidebar();
void initialize();
