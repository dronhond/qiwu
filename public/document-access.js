import {orgFetch} from './org-context.js';
import {checkChatGPT as checkMcp} from './chatgpt-discovery.js';
import {chatGPTScopes,registerChatGPTClient,validChatGPTCallback} from './chatgpt-manual.js';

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
function addressField(label,value,type='url'){
  const field=el('label',label,'access-field'),input=el('input');
  input.type=type;input.readOnly=true;input.value=value;field.append(input);
  return field;
}
function icon(id) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','icon');svg.setAttribute('aria-hidden','true');
  const use=document.createElementNS(svg.namespaceURI,'use');
  use.setAttribute('href','#i-'+id);svg.append(use);return svg;
}
function external(label,href,style='secondary-button'){
  const a=el('a',label,style);
  a.href=href;a.target='_blank';a.rel='noopener noreferrer';a.referrerPolicy='no-referrer';
  return a;
}
const plugins='https://chatgpt.com/plugins';
function launchSetup(){
  window.open(plugins,'_blank','noopener,noreferrer');
}
function manualSetup({server,oauth},retry){
  const details=el('details',undefined,'gpt-advanced');
  const field=el('label','ChatGPT 回调 URL','access-field'),callback=el('input');
  callback.type='text';callback.inputMode='url';callback.autocomplete='off';
  callback.spellcheck=false;callback.autocapitalize='none';callback.dataset.gptCallback='';
  callback.placeholder='粘贴 https://chatgpt.com/…';
  field.append(callback);
  const generate=button('生成客户端 ID',register,'primary-button');
  generate.dataset.registerClient='';
  const result=el('div',undefined,'gpt-address');
  const client=addressField('OAuth 客户端 ID','','text'),id=client.querySelector('input');
  id.dataset.clientId='';id.autocomplete='off';
  const copy=button('复制 ID',copyId);
  copy.dataset.copyClientId='';
  result.append(client,copy);result.hidden=true;
  const status=notice();
  status.dataset.registerStatus='';status.id='gpt-register-status';
  callback.setAttribute('aria-describedby',status.id);

  // Editing the callback invalidates both the visible ID and any pending result.
  let revision=0;
  callback.oninput=()=>{
    revision++;
    callback.removeAttribute('aria-invalid');
    id.value='';result.hidden=true;status.textContent='';status.dataset.tone='';
    generate.hidden=false;generate.disabled=false;
  };
  async function register(){
    const current=revision,url=callback.value;
    if(!validChatGPTCallback(url)){
      status.dataset.tone='bad';status.textContent='请原样粘贴 ChatGPT 显示的回调 URL，不要添加空格、参数或末尾斜杠。';
      callback.setAttribute('aria-invalid','true');callback.focus();return;
    }
    generate.disabled=true;status.dataset.tone='';status.textContent='正在注册…';
    try{
      const value=await registerChatGPTClient(oauth,url);
      if(current!==revision||!details.isConnected)return;
      id.value=value;result.hidden=false;generate.hidden=true;
      status.textContent='请将客户端 ID 复制到 ChatGPT。更换回调 URL 后，需要重新生成。';
    }catch(err){
      if(current!==revision||!details.isConnected)return;
      status.dataset.tone='bad';status.textContent=err.message;generate.disabled=false;
    }
  }
  async function copyId(){
    const current=revision;
    try{
      await navigator.clipboard.writeText(id.value);
      if(current===revision)status.textContent='已复制客户端 ID。';
    }catch{
      if(current!==revision||!details.isConnected)return;
      id.focus();id.select();status.textContent='请手动复制上方选中的客户端 ID。';
    }
  }
  details.append(el('summary','自动注册失败？手动配置'),
    el('p','在 ChatGPT 的「高级 OAuth 设置」里选择「用户自定义 OAuth 客户端」，复制该页面的回调 URL。生成 ID 不会授予文档权限。','access-muted'),
    field,generate,result,status,
    el('h3','在 ChatGPT 中填写 OAuth 配置'),
    el('p','将 ID 粘贴到同一份表单。客户端密钥留空，Token 端点身份验证方法选 none，勾选 PKCE（S256），保持 OIDC 关闭。','access-muted'),
    addressField('基础范围（Scopes）',chatGPTScopes.replaceAll(' ',','),'text'),
    addressField('授权端点（授权网址）',oauth.authorization_endpoint),addressField('令牌端点（Token URL）',oauth.token_endpoint),
    addressField('动态客户端注册端点（注册地址）',oauth.registration_endpoint),
    addressField('授权服务器基础地址',oauth.issuer),addressField('资源（Resource）',server),
    el('p','已检查匿名访问保护、资源地址和 OAuth 发现。此检测无法代表 ChatGPT 所在网络的访问结果。','access-muted'),retry);
  return details;
}
const localHost=host=>['127.0.0.1','localhost','[::1]'].includes(host);

export function codexCommands(server,base=location.href){
  // A command is pasted into a shell. Only interpolate the verified local mount,
  // never query parameters, credentials, or characters the shell can evaluate.
  const endpoint=new URL('./mcp',base);
  if(server!==endpoint.href||!/^https?:\/\/[a-z0-9._:\[\]-]+\/(?:[A-Za-z0-9_-]+\/)*mcp$/.test(server)||
     endpoint.protocol!=='https:'&&!localHost(endpoint.hostname))
    throw Error('请从工作台的 HTTPS 地址打开 Codex 连接设置。');
  const url=endpoint.hostname.startsWith('[')?'"'+server+'"':server;
  return {add:'codex mcp add qiwu --url '+url,login:'codex mcp login qiwu --scopes documents.read,offline_access'};
}

function codexCommand(kind,label,command,status){
  const box=el('div',undefined,'codex-command'),line=el('div',undefined,'gpt-line');
  const code=el('code',command);
  code.dataset.codexCommand=kind;
  const copy=button('复制命令',async()=>{
    status.textContent='';
    box.append(status);
    try{
      await navigator.clipboard.writeText(command);
      status.textContent=label+'命令已复制。';
    }catch{
      window.getSelection()?.selectAllChildren(code);
      status.textContent='无法自动复制，请手动复制上方命令。';
    }
  },'text-button');
  copy.dataset.copyCodex=kind;
  copy.setAttribute('aria-label','复制'+label+'命令');
  line.append(el('strong',label),copy);
  box.append(line,code);
  return box;
}
function showCodexSetup(setup,commands){
  const steps=el('ol',undefined,'gpt-steps'),status=notice();
  const terminal=el('li'),consent=el('li'),start=el('li');
  terminal.append(el('strong','在电脑终端运行命令'),
    el('p','请使用安装了 Codex CLI 的电脑。不要向他人转发命令或授权地址。'),
    codexCommand('add','首次添加',commands.add,status),
    el('p','首次添加可能会自动打开登录页。已添加 qiwu 但尚未登录，或需要重新授权时，运行下面这条命令。'),
    codexCommand('login','重新登录',commands.login,status));
  consent.append(el('strong','在本机浏览器选择文档'),
    el('p','登录栖物，确认组织，勾选要共享的文档或文件夹，再点「允许只读访问」。'));
  start.append(el('strong','在 Codex 中新建会话'),
    el('p','可以试着问「请用 qiwu 列出我已授权的栖物云文档」。'));
  steps.append(terminal,consent,start);
  setup.append(steps);
}
async function showConnectionSetup(panel,codex){
  const client=codex?'Codex':'ChatGPT';
  const home=document.querySelector('meta[name="qiwu-production-workspace"]')?.content;
  if(home||location.hostname.endsWith('.chatgpt.site')){
    panel.replaceChildren(el('p','请从正式工作台的「'+client+'」入口连接。私有预览站的登录限制会阻止外部服务发现配置。'));
    if(home&&URL.canParse(home)){
      const url=new URL(home);
      if(url.protocol==='https:'&&!url.username&&!url.password){
        url.hash=codex?'codex-access':'doc-access';panel.append(external('打开正式工作台',url.href));
      }
    }
    return;
  }
  const title=el('div',undefined,'gpt-line');
  const result=el('span','正在检查…','gpt-health');
  result.setAttribute('role','status');
  title.append(el('h2','连接设置'),result);
  const setup=el('div',undefined,'gpt-setup-content');
  panel.replaceChildren(title,setup);
  const retry=button('重新检测',()=>showConnectionSetup(panel,codex),'text-button');
  retry.prepend(icon('refresh'));
  const local=localHost(location.hostname);
  let service,commands;
  try{
    if(location.protocol!=='https:'&&!local)throw Error('请使用 HTTPS 工作台连接 '+client+'。');
    service=await checkMcp(location.href);
    if(codex)commands=codexCommands(service.server);
  }catch(err){
    if(!setup.isConnected)return;
    result.dataset.tone='bad';result.textContent='检查未通过';
    setup.append(el('p',err.message,'gpt-warning'),retry);
    if(!codex)setup.append(external('查看官方连接说明','https://developers.openai.com/plugins/deploy/connect-chatgpt','gpt-link'));
    return;
  }
  if(!setup.isConnected)return;
  result.textContent=local?'本地检测通过':'服务可用';result.dataset.tone='ok';
  if(codex)return showCodexSetup(setup,commands);
  const steps=el('ol',undefined,'gpt-steps');
  for(const [title,note] of [
    ['在 ChatGPT 添加栖物','进入插件页，点「＋」添加自定义 MCP 服务器，名称填「栖物」。'],
    ['粘贴地址，选择 OAuth','优先使用动态客户端注册。如果自动发现或注册失败，展开上方的手动配置。'],
    ['在栖物选择文档','勾选需要共享的文档或文件夹并允许只读访问。回到对话后，选择栖物即可提问。']
  ]){
    const item=el('li');
    item.append(el('strong',title),el('p',note));steps.append(item);
  }
  const status=notice();
  const {server}=service;
  const field=addressField('MCP 服务器地址',server),input=field.querySelector('input');
  const box=el('div',undefined,'gpt-address');
  async function copyAddress(){
    try{await navigator.clipboard.writeText(server);status.textContent='已复制服务器地址。';return true;}
    catch{
      input.focus();input.select();status.textContent='无法自动复制，请手动复制上方选中的地址。';
      return false;
    }
  }
  const copy=button('复制地址',copyAddress);
  copy.dataset.copyMcp='';
  box.append(field,copy);
  const launch=button('复制地址并打开 ChatGPT',()=>{
    // Keep both actions in the original click, even on browsers that block async popups.
    void copyAddress();launchSetup();
  },'primary-button');
  launch.dataset.openPlugins='';launch.append(icon('chevron'));
  const links=el('div',undefined,'access-tools');
  links.append(launch,external('打开插件页',plugins,'gpt-link'));
  if(local)setup.append(el('p','本机地址仅用于测试。ChatGPT 连接需要能从公网访问的 HTTPS 地址。','gpt-warning'));
  setup.append(box,links,status,manualSetup(service,retry),steps);
}

// Resolve only the selected identifiers. Deleted or inaccessible items remain
// visible as removable placeholders, never silently changing the grant.
async function readSelection(grant,host){
  const wanted=new Set(grant.documentIds),docs=new Map(),dirs=new Map();
  let cursor=0;
  do{
    const options=await call('doc-access/options?cursor='+encodeURIComponent(cursor));
    if(!host.isConnected)return null;
    const folders=new Map(options.folders.map(f=>[f.id,f]));
    for(const id of grant.folderIds)if(folders.has(id))dirs.set(id,folderPath(folders,id));
    for(const d of options.documents)if(wanted.delete(d.id)){
      const path=folderPath(folders,d.folderId);
      docs.set(d.id,(path?path+' / ':'')+d.title);
    }
    cursor=options.nextCursor;
  }while(wanted.size&&cursor!=null);
  for(const id of wanted)docs.set(id,'已移除的文档');
  for(const id of grant.folderIds)if(!dirs.has(id))dirs.set(id,'已移除的文件夹');
  return {docs,dirs};
}

const states={
  active:'已连接',pending:'等待完成授权',expired:'需重新连接',unlinked:'尚未绑定',unknown:'状态待确认'
};
export function grantsForProvider(grants,provider){
  // Existing grants predate the provider field. The client-supplied label is not an identity.
  return grants.filter(grant=>(grant.provider??'chatgpt')===provider);
}
function showConnections(card,user,source,provider){
  const codex=provider==='codex';
  const shell=card.closest('.doc-access');
  shell.classList.add('gpt-hub');
  card.className='gpt-grid';
  const setup=el('section',undefined,'gpt-setup panel');
  const access=el('section',undefined,'gpt-authorizations panel');
  card.append(setup,access);
  void showConnectionSetup(setup,codex);
  const intro=el('div',undefined,'gpt-intro');
  const mark=el('div',undefined,'gpt-symbol');mark.append(icon(codex?'code':'assistant'));
  const summary=el('div');
  summary.append(el('h2',codex?'让 Codex 读取栖物云文档':'让 ChatGPT 读取栖物云文档'),
    el('p',codex?'授权有效期间，使用同一配置的新会话也能读取已选文档的最新正文。Codex 无法修改原文或读取批注。':
      '仅访问你选中的文档，每次读取最新保存的正文。不会修改原文或读取批注。'));
  intro.append(mark,summary);
  card.before(intro);
  const header=el('div',undefined,'gpt-line');
  const refresh=button('刷新',()=>load(),'text-button');refresh.prepend(icon('refresh'));
  header.append(el('h2',codex?'我的 Codex 授权':'我的授权'),refresh);
  const list=el('div',undefined,'access-grants');
  const status=notice();
  access.append(header,el('p',user.activeOrganization.name+' · 仅当前账号','access-muted'));
  if(source)access.append(el('p','当前文档 · '+(source.title||'已保存的文档'),'gpt-source'));
  access.append(list,status);
  const help=el('div',undefined,'gpt-usage');
  if(codex){
    help.append(el('h3','管理读取权限'),
      el('p','每个连接单独授权。点「调整读取范围」可增减文档。授权文件夹也会开放子文件夹和今后移入的文档。'),
      el('p','撤销授权后，该连接无法再读取文档。已发到会话中的内容仍会保留。'));
  }else{
    const open=external('打开 ChatGPT','https://chatgpt.com/','gpt-link');
    open.dataset.openChatgpt='';
    help.append(el('h3','从文档发起提问'),el('p','打开已保存的云文档，点「问 ChatGPT」。选好问题后，在 ChatGPT 对话中粘贴发送。'),open);
  }
  access.append(help);
  let loading=false,editing=false;
  const overlay=el('dialog',undefined,'gpt-scope-dialog');
  overlay.setAttribute('aria-labelledby','gpt-scope-title');
  shell.append(overlay);
  let saving=false;
  overlay.oncancel=event=>{if(saving)event.preventDefault();};
  function finish(){
    if(overlay.open)overlay.close();
    editing=false;overlay.replaceChildren();
  }
  overlay.addEventListener('close',()=>{if(!overlay.open)finish();});
  shell.closest('.workspace-page')?.addEventListener('qiwu:beforeleave',event=>{
    if(saving)event.preventDefault();
  });
  async function edit(grant,withSource){
    if(editing)return;
    editing=true;
    const title=el('h2','调整读取范围');title.id='gpt-scope-title';
    const head=el('div',undefined,'gpt-line');
    const cancel=button('取消',finish);
    const save=button('保存范围',commit,'primary-button');
    save.disabled=true;save.dataset.grantSave='';
    head.append(title,el('span',grantTitle(grant),'access-muted'));
    const group=el('fieldset',undefined,'access-picker');
    const picker=el('div','正在读取已选文档…');
    group.append(el('legend','选择读取范围'),picker);
    const note=notice(),actions=el('div',undefined,'access-tools');
    actions.append(cancel,save);
    overlay.replaceChildren(head,el('p','保存后，这个连接即可读取新选中的内容，移除的内容不再对它开放。授权文件夹也包括之后移入的文档。','access-muted'),group,note,actions);
    overlay.showModal();
    let selected,selectionCount=0;
    try{
      const initial=await readSelection(grant,picker);
      if(!initial||!picker.isConnected)return;
      if(withSource&&source&&!grant.includesDocument){
        if(initial.docs.size+initial.dirs.size>=100)note.textContent='已有 100 个选项，请先移除一项再添加文档。';
        else{
          initial.docs.set(source.id,source.title||'当前文档');
          note.textContent='已勾选当前文档。保存后授权才会生效。';
        }
      }
      selected=scopePicker(picker,count=>{selectionCount=count;save.disabled=!count||saving;},initial);
    }catch(err){picker.textContent=err.message;}
    async function commit(){
      if(!selected||saving||!selectionCount)return;
      saving=true;group.disabled=cancel.disabled=save.disabled=true;
      try{
        await call('doc-access/'+encodeURIComponent(grant.id),'PATCH',{revision:grant.revision,...selected()});
        finish();status.textContent='读取范围已更新。';await load();
      }catch(err){note.textContent=err.message;}
      finally{saving=false;group.disabled=cancel.disabled=false;save.disabled=!selectionCount;}
    }
  }
  function grantTitle(grant){
    if(!codex||!grant.createdAt)return grant.label;
    return grant.label+' · '+new Date(grant.createdAt).toLocaleString('zh-CN',{hour12:false});
  }
  function rowFor(grant){
    const row=el('div',undefined,'access-grant');
    row.dataset.provider=provider;
    const scope=el('details'),items=el('ul');
    const badge=el('span',states[grant.status]||states.unknown,'gpt-health');
    badge.dataset.grantStatus=grant.status||'unknown';badge.dataset.tone=grant.status==='active'?'ok':'waiting';
    scope.append(el('summary',grant.documentIds.length+' 份文档 · '+grant.folderIds.length+' 个文件夹'),items);
    scope.ontoggle=async()=>{
      if(!scope.open||items.hasChildNodes())return;
      items.textContent='正在读取范围…';
      try{
        const selection=await readSelection(grant,items);
        if(!selection)return;
        items.replaceChildren();
        for(const name of selection.dirs.values())items.append(el('li','文件夹 · '+name));
        for(const name of selection.docs.values())items.append(el('li','文档 · '+name));
      }catch(err){items.replaceChildren(el('li',err.message),button('重试',()=>{items.replaceChildren();void scope.ontoggle();}));}
    };
    const revoke=button('撤销授权',async()=>{
      if(!confirm('撤销「'+grantTitle(grant)+'」的读取权限？此前传给对话的内容仍将保留。'))return;
      revoke.disabled=true;
      try{await call('doc-access/'+encodeURIComponent(grant.id),'DELETE');await load();status.textContent='已撤销授权。';}
      catch(err){status.textContent=err.message;revoke.disabled=false;}
    },'text-button');
    const controls=el('div',undefined,'access-tools');
    row.append(el('strong',grantTitle(grant)),badge,scope);
    if(['active','unknown'].includes(grant.status)){
      const addDoc=source&&!grant.includesDocument;
      if(source)row.append(el('span',addDoc?'当前文档尚未授权':'已包含当前文档','gpt-included'));
      const change=button(addDoc?'添加当前文档':'调整读取范围',()=>edit(grant,Boolean(addDoc)));
      change.dataset.grantEdit='';controls.append(change);
    }
    if(grant.status==='expired')row.append(el('p',codex?'请在终端运行「重新登录」命令，连接成功后撤销此旧授权。':'请从 ChatGPT 插件页重新连接，然后撤销此旧授权。','access-muted'));
    if(grant.status==='unknown')row.append(el('p','此旧连接缺少有效期记录，下一次刷新令牌后可确认状态。','access-muted'));
    if(grant.status==='pending')row.append(el('p',codex?'请等 Codex 提示登录成功后刷新。':'请在 ChatGPT 完成连接后刷新。','access-muted'));
    controls.append(revoke);row.append(controls);
    return row;
  }
  async function load(){
    if(loading||editing||!list.isConnected)return;
    loading=true;refresh.disabled=true;
    if(!list.childNodes.length)list.textContent='正在读取授权…';
    try{
      const data=await call('doc-access'+(source?'?document='+encodeURIComponent(source.id):''));
      if(!list.isConnected||editing)return;
      const grants=grantsForProvider(data.grants,provider);
      list.replaceChildren(...grants.map(rowFor));
      if(!grants.length){
        const empty=el('div',undefined,'gpt-empty');
        empty.append(icon('file'),el('strong','尚未授权文档'),
          el('p',source?'连接时请在栖物的授权页勾选「'+(source.title||'当前文档')+'」。':
            codex?'在本机浏览器完成授权后，点「刷新」查看 Codex 可以读取的内容。':'在 ChatGPT 添加栖物后，回到这里管理可以读取的内容。'));
        list.append(empty);
      }
    }catch(err){list.replaceChildren(el('p',err.message),button('重试',()=>load()));}
    finally{loading=false;refresh.disabled=false;}
  }
  const again=()=>{if(!document.hidden)void load();};
  window.addEventListener('focus',again);
  const watch=new MutationObserver(()=>{
    if(shell.isConnected)return;
    watch.disconnect();window.removeEventListener('focus',again);
  });
  watch.observe(shell.closest('.workspace-page')?.parentNode||shell.parentNode,{childList:true});
  void load();
}

// Browse a folder at a time; selecting a file from one folder survives navigating to another.
function scopePicker(host,onChange,initialSelection){
  host.innerHTML='<label class="access-field">浏览文件夹<select></select></label>'+
    '<div class="access-folder-choice"></div><div class="access-files" role="group" aria-label="单独授权的文档"></div>'+
    '<div class="access-page"></div><div class="access-summary"></div>';
  const select=host.querySelector('select'),folderChoice=host.querySelector('.access-folder-choice');
  const files=host.querySelector('.access-files'),page=host.querySelector('.access-page'),summary=host.querySelector('.access-summary');
  const docs=initialSelection?.docs||new Map(),folders=initialSelection?.dirs||new Map(),allFolders=new Map();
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
  // Only the checked consent request determines the client, regardless of the URL fragment.
  const codex=info.provider==='codex';
  host.closest('.doc-access').dataset.provider=codex?'codex':'chatgpt';
  host.querySelector('h2').textContent=codex?'授权本机 Codex 读取文档':'授权 ChatGPT 读取文档';
  infoNode.textContent='应用「'+info.clientName+'」请求读取「'+user.activeOrganization.name+'」中的文档。授权后将返回 '+info.redirectOrigin+'。';
  if(codex){
    host.append(el('p','栖物无法验证本机程序的身份。若你未在这台电脑上发起 Codex 登录，请拒绝。请勿转发授权或回调地址。','codex-caution'));
  }
  const description=el('p','每次调用会读取最新保存的正文。勾选文件夹会同时授权其子文件夹和今后移入的文档。','access-muted');
  if(codex)description.append('授权有效期间，使用同一配置的新会话也能继续读取。');
  description.append('之后可在「连接 '+(codex?'Codex':'ChatGPT')+'」调整范围或撤销授权。');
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

export function renderDocumentAccess(host,{user,go,source,provider='chatgpt'}){
  const request=consentRequest(),shell=el('section',undefined,'doc-access');
  if(!request)shell.dataset.provider=provider;
  const header=el('header',undefined,'v-heading');header.append(el('h1',request?'文档授权':provider==='codex'?'连接 Codex':'连接 ChatGPT'));
  const card=el('div',undefined,'panel access-card');
  shell.append(header,card);host.replaceChildren(shell);
  if(!user.activeOrganization || !user.isAdmin && !user.permissions.includes('documents')){
    card.append(el('p','请选择一个拥有云文档权限的组织后继续授权。'),button('我的组织',()=>go('organizations')),
      button('结束连接',()=>{clearRequest();go('organizations');},'text-button'));
  }else if(request)void showConsent(card,user,request,go);
  else{
    header.append(button(source?'返回当前文档':'返回云文档',()=>{
      if(source){
        const url=new URL(location.href);
        url.searchParams.set('document',source.id);
        history.replaceState(null,'',url);
      }
      go('documents');
    }));
    showConnections(card,user,source,provider);
  }
}
