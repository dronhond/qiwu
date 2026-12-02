import {orgFetch} from './org-context.js';

export const consentRequest=()=>new URLSearchParams(location.search).get('qiwu_consent');

function clearRequest(){
  const url=new URL(location.href);
  url.searchParams.delete('qiwu_consent');
  history.replaceState(null,'',url);
}
function el(tag,text,className){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(className)node.className=className;
  return node;
}
function button(text,handler,style='secondary-button'){
  const node=el('button',text,style);
  node.type='button';node.onclick=handler;
  return node;
}
async function call(path,method='GET',payload){
  const response=await orgFetch('./api/'+path,{method,cache:'no-store',
    ...(payload?{headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{})});
  const data=await response.json().catch(()=>null);
  if(!response.ok || !data)throw Error(data?.error_description || data?.error || '请求未完成，请重试。');
  return data;
}
function folderPath(folders,id){
  const parts=[],seen=new Set();
  let item=folders.get(id);
  while(item && !seen.has(item.id)){
    seen.add(item.id);parts.unshift(item.name);item=folders.get(item.parentId);
  }
  return parts.join(' / ');
}
function notice(){
  const node=el('p',undefined,'access-notice');
  node.setAttribute('role','status');
  return node;
}
function addressField(label,value){
  const field=el('label',label,'access-field'),input=el('input');
  input.type='url';input.readOnly=true;input.value=value;field.append(input);
  return field;
}
async function showConnectionSetup(panel){
  const home=document.querySelector('meta[name="qiwu-production-workspace"]')?.content;
  if(home){
    const note=el('p','请在正式工作台打开「云文档 → 连接 ChatGPT」。预览站需要额外登录，ChatGPT 无法从这里读取连接配置。');
    panel.replaceChildren(note);
    if(URL.canParse(home)){
      const target=new URL(home);
      if(target.protocol==='https:' && !target.username && !target.password){
        const link=el('a','打开正式工作台');link.href=target.href;panel.append(link);
      }
    }
    return;
  }
  panel.textContent='正在检查 OAuth 连接配置…';
  const base=new URL('./',location.href);
  const issuer=base.href.slice(0,-1);
  async function readMetadata(url){
    const result=await fetch(url,{credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(!result.ok)throw Error();
    return result.json();
  }
  let resource,oauth;
  try{
    const authDiscovery=new URL('/.well-known/oauth-authorization-server'+base.pathname.slice(0,-1),base);
    [resource,oauth]=await Promise.all([
      readMetadata(new URL('.well-known/oauth-protected-resource',base)),readMetadata(authDiscovery)
    ]);
    if(resource.resource!==issuer+'/mcp' || !resource.authorization_servers?.includes(issuer) || oauth.issuer!==issuer ||
       oauth.authorization_endpoint!==issuer+'/oauth/authorize' || oauth.token_endpoint!==issuer+'/oauth/token' ||
       oauth.registration_endpoint!==issuer+'/oauth/register')throw Error();
  }catch{
    const hint=location.hostname.endsWith('.chatgpt.site')
      ? '此预览站无法匿名提供 OAuth 配置。请从组织的正式工作台进入「云文档 → 连接 ChatGPT」。'
      : '无法匿名读取此工作台的 OAuth 配置。请核对公网入口和 OAuth 发现路由。';
    panel.replaceChildren(el('p',hint),button('重新检查',()=>showConnectionSetup(panel)));
    return;
  }
  if(!panel.isConnected)return;
  const steps=el('ol',undefined,'access-steps');
  steps.append(el('li','在 ChatGPT 的应用设置中添加自定义 MCP 服务器，填入下方地址，选择 OAuth 动态客户端注册。'),
    el('li','登录栖物，选择允许读取的文档或文件夹。在对话中选择栖物即可读取最新保存的正文。'));
  const field=addressField('MCP 服务器地址',resource.resource),input=field.querySelector('input');
  const actions=el('div',undefined,'access-tools'),status=notice(),details=el('details');
  actions.append(button('复制地址',async()=>{
    try{await navigator.clipboard.writeText(input.value);status.textContent='已复制服务器地址。';}
    catch{input.focus();input.select();status.textContent='请复制已选中的地址。';}
  }),status);
  details.append(el('summary','查看 OAuth 手动设置'),addressField('授权端点',oauth.authorization_endpoint),
    addressField('令牌端点',oauth.token_endpoint),addressField('动态客户端注册端点',oauth.registration_endpoint));
  panel.replaceChildren(steps,field,actions,details);
}
async function showConnections(card,user){
  card.innerHTML='<h2>在 ChatGPT 中连接</h2><div class="access-setup"></div>'+
    '<h2>我在本组织的授权</h2><div class="access-grants"></div>';
  void showConnectionSetup(card.querySelector('.access-setup'));
  const status=notice();card.append(status);
  const list=card.querySelector('.access-grants');
  const describe=async(grant,panel)=>{
    const docs=new Set(grant.documentIds),dirs=new Set(grant.folderIds),labels=[];
    let cursor=0;
    do{
      const options=await call('doc-access/options?cursor='+encodeURIComponent(cursor));
      if(!panel.isConnected)return;
      const folders=new Map(options.folders.map(f=>[f.id,f]));
      for(const f of folders.values())if(dirs.delete(f.id))labels.push('文件夹 · '+folderPath(folders,f.id));
      for(const doc of options.documents)if(docs.delete(doc.id)){
        const path=folderPath(folders,doc.folderId);
        labels.push('文档 · '+(path?path+' / ':'')+doc.title);
      }
      cursor=options.nextCursor;
    }while(docs.size && cursor!=null);
    panel.replaceChildren(...labels.map(text=>el('li',text)));
    if(docs.size || dirs.size)panel.append(el('li','另有 '+(docs.size+dirs.size)+' 项已移除或不可用。'));
  };
  async function load(){
    list.textContent='正在读取授权…';
    try{
      const {grants}=await call('doc-access');
      if(!list.isConnected)return;
      list.replaceChildren();
      if(!grants.length)list.append(el('p','「'+user.activeOrganization.name+'」中暂无已授权的连接。','access-muted'));
      for(const grant of grants){
        const row=el('div',undefined,'access-grant'),scope=el('details');
        scope.append(el('summary',grant.documentIds.length+' 份文档 · '+grant.folderIds.length+' 个文件夹'));
        const items=el('ul');scope.append(items);
        scope.ontoggle=()=>{
          if(!scope.open || items.hasChildNodes())return;
          items.textContent='正在读取范围…';
          describe(grant,items).catch(err=>{
            items.replaceChildren(el('li',err.message),button('重试',()=>{items.replaceChildren();scope.ontoggle();}));
          });
        };
        const revoke=button('撤销授权',async()=>{
          if(!confirm('撤销「'+grant.label+'」对这些文档的读取权限？'))return;
          revoke.disabled=true;
          try{await call('doc-access/'+encodeURIComponent(grant.id),'DELETE');await load();status.textContent='已撤销授权。';}
          catch(err){status.textContent=err.message;revoke.disabled=false;}
        },'text-button');
        row.append(el('strong',grant.label),revoke,scope);list.append(row);
      }
    }catch(err){list.replaceChildren(el('p',err.message),button('重试',load));}
  }
  await load();
}

// Browse a folder at a time; selecting a file from one folder survives navigating to another.
function scopePicker(host,onChange){
  host.innerHTML='<label class="access-field">浏览文件夹<select></select></label>'+
    '<div class="access-folder-choice"></div><div class="access-files" role="group" aria-label="单独授权的文档"></div>'+
    '<div class="access-page"></div><div class="access-summary"></div>';
  const select=host.querySelector('select'),folderChoice=host.querySelector('.access-folder-choice');
  const files=host.querySelector('.access-files'),page=host.querySelector('.access-page'),summary=host.querySelector('.access-summary');
  const docs=new Map(),folders=new Map(),allFolders=new Map();
  const payload=()=>({documentIds:[...docs.keys()],folderIds:[...folders.keys()]});
  const count=()=>docs.size+folders.size;
  function refreshSelection(){
    summary.replaceChildren(el('strong','已选 '+docs.size+' 份文档、'+folders.size+' 个文件夹'));
    for(const group of [folders,docs])for(const [id,name] of group){
      const chip=button(name+' ×',()=>{
        group.delete(id);refreshSelection();
      },'access-chip');
      chip.setAttribute('aria-label','移除'+(group===folders?'文件夹':'文档')+'「'+name+'」');
      summary.append(chip);
    }
    for(const box of host.querySelectorAll('input[type=checkbox]')){
      box.checked=(box.dataset.kind==='folder'?folders:docs).has(box.value);
      box.disabled=!box.checked && count()>=100;
    }
    onChange(count());
  }
  function choice(kind,id,name,labelText){
    const label=el('label',undefined,'access-choice'),box=el('input');box.type='checkbox';box.value=id;box.dataset.kind=kind;
    const map=kind==='folder'?folders:docs;
    box.checked=map.has(id);box.disabled=!box.checked && count()>=100;
    box.onchange=()=>{
      if(box.checked)map.set(id,name);else map.delete(id);
      refreshSelection();
    };
    label.append(box,document.createTextNode(labelText));return label;
  }
  let generation=0;
  async function list(folder='',cursor='',initial=false){
    const run=++generation;
    if(!cursor)files.replaceChildren();
    page.textContent='正在读取文档…';
    if(!cursor){
      folderChoice.replaceChildren();
      if(folder)folderChoice.append(choice('folder',folder,folderPath(allFolders,folder),'授权此文件夹及其所有子文件夹（含今后移入的文档）'));
    }
    const params=new URLSearchParams();
    if(initial)params.set('include','folders');
    if(folder)params.set('folderId',folder);
    if(cursor)params.set('cursor',cursor);
    try{
      const data=await call('workspace-documents?'+params);
      if(!host.isConnected || generation!==run)return;
      if(initial){
        select.replaceChildren(new Option('全部文档（根目录）',''));
        for(const f of data.folders)allFolders.set(f.id,f);
        const paths=[...allFolders].map(([id])=>[id,folderPath(allFolders,id)]).sort((a,b)=>a[1].localeCompare(b[1],'zh-CN'));
        for(const [id,path] of paths)select.add(new Option(path,id));
      }
      for(const doc of data.documents){
        const path=folderPath(allFolders,folder);
        files.append(choice('document',doc.id,(path?path+' / ':'')+doc.title,doc.title));
      }
      page.replaceChildren();
      if(!files.childElementCount)files.append(el('p','此目录中暂无文档。','access-muted'));
      if(data.nextCursor)page.append(button('加载更多文档',()=>list(folder,data.nextCursor),'text-button'));
    }catch(err){
      if(host.isConnected && generation===run)page.replaceChildren(el('span',err.message),button('重试',()=>list(folder,cursor,initial)));
    }
  }
  refreshSelection();
  select.onchange=()=>list(select.value);
  void list('','',true);
  return payload;
}

async function showConsent(host,user,request,go){
  host.innerHTML='<h2>授权应用读取文档</h2><p class="access-client" role="status">正在核对授权请求…</p>';
  const infoNode=host.querySelector('p');
  function exit(){clearRequest();go(user.activeOrganization?'documents':'organizations');}
  let info;
  try{info=await call('doc-access/consent-info?request='+encodeURIComponent(request));}
  catch(err){if(host.isConnected){infoNode.textContent=err.message;host.append(button('返回栖物',exit));}return;}
  if(!host.isConnected)return;
  infoNode.textContent='应用「'+info.clientName+'」请求读取「'+user.activeOrganization.name+'」中的文档。授权后将返回 '+info.redirectOrigin+'。';
  const description=el('p','每次调用会读取最新保存的正文。勾选文件夹会同时授权其子文件夹，之后可在「连接 ChatGPT」撤销。','access-muted');
  const group=el('fieldset');group.className='access-picker';group.append(el('legend','选择读取范围'));
  const picker=el('div');group.append(picker);
  const status=notice(),actions=el('div',undefined,'access-tools');
  const allow=button('允许只读访问',()=>decide(false),'primary-button');
  const deny=button('拒绝',()=>decide(true));
  actions.append(allow,deny);
  host.append(description,group,actions,status);
  let pending=false,selectedCount=0;
  const selected=scopePicker(picker,count=>{selectedCount=count;allow.disabled=pending || !count;});
  host.closest('.workspace-page')?.addEventListener('qiwu:beforeleave',event=>{if(pending)event.preventDefault();});
  async function decide(reject){
    if(pending || !reject && !selectedCount)return;
    pending=true;allow.disabled=deny.disabled=group.disabled=true;status.textContent='正在提交…';
    try{
      const result=await call('doc-access/approve','POST',{request,proof:info.proof,...(reject?{deny:true}:selected())});
      const target=new URL(result.redirect);
      if(target.origin!==info.redirectOrigin || !['http:','https:'].includes(target.protocol) || target.username || target.password)throw Error('授权回调地址无效。请从应用重新连接。');
      if(!host.isConnected)return;
      clearRequest();
      location.replace(target.href);
    }catch(err){status.textContent=err.message;pending=false;deny.disabled=group.disabled=false;allow.disabled=!selectedCount;}
  }
}

export function renderDocumentAccess(host,{user,go}){
  const request=consentRequest(),shell=el('section',undefined,'doc-access');
  const header=el('header',undefined,'v-heading');header.append(el('h1',request?'文档授权':'连接 ChatGPT'));
  const card=el('div',undefined,'panel access-card');
  shell.append(header,card);host.replaceChildren(shell);
  if(!user.activeOrganization || !user.isAdmin && !user.permissions.includes('documents')){
    card.append(el('p','请选择一个拥有云文档权限的组织后继续授权。'),button('我的组织',()=>go('organizations')),
      button('结束连接',()=>{clearRequest();go('organizations');},'text-button'));
  }else if(request)void showConsent(card,user,request,go);
  else{
    header.append(button('返回云文档',()=>go('documents')));
    void showConnections(card,user);
  }
}
