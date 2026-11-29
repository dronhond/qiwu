import { orgFetch } from './org-context.js';
const repoSites = {github:'GitHub',gitee:'Gitee'};
const repoDrafts = new Map();
const repoLeaveHandlers = new WeakMap();
const repoEsc = value => String(value ?? '').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const repoIcon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"></use></svg>';
const repoButton = (key,text,cls='secondary-button') => '<button type="button" class="'+cls+'" data-repo-click="'+key+'">'+text+'</button>';
async function repoRequest(provider,op,method='GET',body,query={}) {
  const url = new URL('./api/repos/'+provider+'/'+op,document.baseURI);
  Object.entries(query).forEach(([k,v])=>url.searchParams.set(k,v));
  const response = await orgFetch(url,{method,cache:'no-store',redirect:'error',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  let value;
  try { value=await response.json(); } catch { throw Error('仓库接口暂时无法读取，请重新登录或刷新。'); }
  if (!response.ok) throw Error(value.error || '仓库请求失败，请重试。');
  return value;
}
function repoDraftKey(state) {
  return JSON.stringify([state.provider,state.config?.slug,state.config?.revision,state.branch,state.file?.path,state.file?.sha]);
}
function repoConfigForm(provider,cfg) {
  if (!cfg.canManage) return '<p class="repo-help">由工作台管理员配置仓库连接。</p>';
  const isGitHub = provider === 'github';
  const tokenUrl = isGitHub ? 'https://github.com/settings/personal-access-tokens/new' : 'https://gitee.com/profile/personal_access_tokens';
  return '<details class="repo-config" '+(cfg.configured?'':'open')+'><summary>'+repoIcon('settings')+'连接设置</summary><form data-repo-config autocomplete="off">'+
    '<label>仓库地址<input name="slug" required maxlength="320" spellcheck="false" placeholder="'+(isGitHub?'https://github.com/':'https://gitee.com/')+'owner/repo" value="'+repoEsc(cfg.slug)+'"></label>'+
    '<label>访问令牌<input type="password" name="token" autocomplete="new-password" maxlength="2048" placeholder="'+(cfg.configured?'修改连接时重新输入令牌':'公开仓库只读可留空')+'"></label>'+
    '<p class="repo-help"><a href="'+tokenUrl+'" target="_blank" rel="noopener noreferrer">创建 '+repoSites[provider]+' 令牌</a>。'+(isGitHub?'选择目标仓库，按需为 Contents 授予读取或读写权限。':'选择 projects 仓库权限，优先使用仅能访问目标仓库的专用账号。')+'</p>'+
    '<label class="repo-check"><input type="checkbox" name="allowWrite" '+(cfg.allowWrite?'checked':'')+'>允许能访问此工作台的成员向此仓库提交代码</label>'+
    '<div class="repo-line"><button class="primary-button" type="submit">验证并保存连接</button><span class="repo-config-msg" role="status"></span></div></form></details>';
}
function repoShell(host,provider) {
  host.innerHTML='<section class="repo-app"><header class="v-heading"><h1>代码仓库</h1></header>'+
    '<div class="panel"><nav class="v-tabs repo-tabs" aria-label="仓库平台">'+Object.entries(repoSites).map(([p,title])=>'<button type="button" data-provider="'+p+'" aria-pressed="'+String(provider===p)+'">'+title+'</button>').join('')+
    '</nav><section class="repo-settings"></section></div><section class="panel repo-work" hidden></section><p class="repo-feedback" role="status"></p></section>';
  return host.querySelector('.repo-app');
}
function repoActive(state,epoch=state.epoch) { return state.epoch===epoch && state.root.isConnected && !state.host.hidden; }
function repoNotice(state,msg,error=false) {
  const node=state.root.querySelector('.repo-feedback');
  node.textContent=msg || '';node.dataset.error=String(error);
}
function repoConfigView(state) {
  const cfg=state.config;
  state.root.querySelector('.repo-settings').innerHTML='<div class="repo-identity"><span class="repo-symbol">'+repoIcon('layers')+'</span><div><strong>'+repoEsc(cfg.slug || '连接 '+repoSites[state.provider]+' 仓库')+'</strong><small>'+(!cfg.configured?'尚未连接':cfg.allowWrite?'已连接 · 团队可提交':'已连接 · 只读')+'</small></div></div>'+repoConfigForm(state.provider,cfg);
  state.root.querySelector('.repo-work').hidden=!cfg.configured;
}
function repoWorkspace(state) {
  const work=state.root.querySelector('.repo-work');
  const cfg=state.config;
  const url=(state.provider==='github'?'https://github.com/':'https://gitee.com/')+cfg.slug.split('/').map(encodeURIComponent).join('/');
  const sel=state.branches.map(b=>'<option '+(b===state.branch?'selected':'')+' value="'+repoEsc(b)+'">'+repoEsc(b)+'</option>').join('');
  work.innerHTML='<div class="repo-bar"><label>分支 <select data-repo-branch aria-label="当前分支">'+sel+'</select></label>'+
    (state.more?repoButton('more','更多分支','text-button'):'')+
    '<a href="'+url+'" target="_blank" rel="noopener noreferrer">打开原仓库</a>'+
    repoButton('reload',repoIcon('refresh')+'刷新')+(cfg.allowWrite?repoButton('new','新建文件','primary-button'):'')+'</div><div class="repo-path"></div><div class="repo-content"></div>';
}
function repoCrumbs(state,path,file) {
  const parts=path?path.split('/'):[];
  const names=['根目录',...parts], crumbs=state.root.querySelector('.repo-path');
  crumbs.innerHTML=names.map((name,i)=>'<span>'+(i?'<i>/</i>':'')+
    (i===names.length-1?'<b>'+repoEsc(name)+'</b>':'<button type="button" data-dir="'+repoEsc(parts.slice(0,i).join('/'))+'">'+repoEsc(name)+'</button>')+'</span>').join('');
}
function repoDirectory(state,directory) {
  state.file=null;state.path=directory.path;
  repoCrumbs(state,state.path,false);
  const content=state.root.querySelector('.repo-content');
  const list=[...directory.entries].sort((a,b)=>Number(b.type==='dir')-Number(a.type==='dir') || String(a.name).localeCompare(String(b.name),'zh'));
  content.innerHTML=list.length?'<ul class="repo-list">'+list.map(x=>'<li><button type="button" data-repo-path="'+repoEsc(x.path)+'" data-dir-entry="'+(x.type==='dir')+'">'+repoIcon(x.type==='dir'?'folder':'file')+'<span>'+repoEsc(x.name)+'</span><small>'+repoEsc(x.type==='dir'?'目录':x.type==='file'?'文件':x.type)+'</small></button></li>').join('')+'</ul>':'<div class="repo-empty">'+repoIcon('folder')+'<strong>这个目录还没有文件</strong></div>';
  if(directory.limited) content.insertAdjacentHTML('beforeend','<p class="repo-help">此目录已达到平台的列表上限，完整目录可在原仓库查看。</p>');
}
function repoNormalize(s) { return s.replace(/\r\n?/g,'\n'); }
function repoEol(value,original) {
  const text=repoNormalize(value);
  return /\r\n/.test(original) && !/(^|[^\r])\n/.test(original) ? text.replace(/\n/g,'\r\n') : text;
}
function repoEdit(state,file,creating=false) {
  state.file={...file,creating};
  state.path=file.path;
  repoCrumbs(state,file.path,true);
  const target=state.root.querySelector('.repo-content');
  if(!file.editable) {
    target.innerHTML='<div class="repo-empty">'+repoIcon('file')+'<strong>请在原仓库查看此文件</strong><p>编辑器支持 256 KiB 以内的 UTF-8 文本文件。</p></div>';
    return;
  }
  const editable=state.config.allowWrite;
  const draft=repoDrafts.get(repoDraftKey(state));
  target.innerHTML='<form class="repo-edit">'+(creating?'<label>新文件路径<input name="path" required placeholder="例如 docs/notes.md" spellcheck="false" maxlength="2000"></label>':'')+
    '<label class="repo-source-label">文件内容<textarea class="repo-code" name="code" spellcheck="false" wrap="off" '+(editable?'':'readonly')+' aria-label="文件内容"></textarea></label>'+
    (editable?'<label>提交说明<input name="message" required maxlength="1024" placeholder="简要说明本次修改"></label>'+
    '<div class="repo-submit-row"><small>提交到 <b>'+repoEsc(state.config.slug)+'</b> 的 <b>'+repoEsc(state.branch)+'</b> 分支</small><button type="submit" class="primary-button">提交'+(creating?'新文件':'修改')+'</button></div>':'<p class="repo-help">当前仓库连接为只读。</p>')+
    '<p class="repo-editor-msg" role="status"></p></form>';
  const form=target.querySelector('form');
  form.elements.code.value=draft?.text ?? file.text;
  if(editable) form.elements.message.value=draft?.message || '';
  if(creating) form.elements.path.value=draft?.path || (file.path?file.path+'/':'');
  if(draft) form.querySelector('.repo-editor-msg').textContent='已恢复此页面会话中的草稿。';
}
async function repoOpen(state,path) {
  if(!state.branch) return;
  const epoch=++state.epoch;
  state.root.querySelector('.repo-work').inert=true;
  repoNotice(state,'正在载入…');
  try {
    const result=await repoRequest(state.provider,'contents','GET',null,{path,branch:state.branch});
    if(!repoActive(state,epoch)) return;
    if(result.revision!==state.config.revision) {throw Error('仓库配置已经变化，请重新载入连接。');}
    repoNotice(state,'');
    if(result.kind==='directory') repoDirectory(state,{...result,path}); else repoEdit(state,result);
  } catch(e) {
    if(repoActive(state,epoch)) repoNotice(state,e.message,true);
  } finally {if(state.epoch===epoch)state.root.querySelector('.repo-work').inert=false;}
}
async function repoLoad(state,branchPage=1) {
  const epoch=++state.epoch;
  repoNotice(state,'正在读取仓库…');
  const work=state.root.querySelector('.repo-work');
  work.inert=true;
  try {
    if(branchPage===1) {
      state.config=await repoRequest(state.provider,'config');
      if(!repoActive(state,epoch)) return;
      repoConfigView(state);
      if(!state.config.configured) {repoNotice(state,'');return;}
    }
    const page=await repoRequest(state.provider,'branches','GET',null,{page:branchPage});
    if(!repoActive(state,epoch)) return;
    if(page.revision!==state.config.revision)throw Error('连接已更新，请重新读取仓库。');
    const selected=branchPage===1?state.config.branch:state.branch;
    state.branches=Array.from(new Set([selected,...(branchPage===1?[]:state.branches),...page.branches]));
    state.branch=selected;state.more=page.more;state.page=branchPage;
    repoWorkspace(state);
    repoNotice(state,'');
    if(branchPage===1 && !page.branches.length) {repoDirectory(state,{path:'',entries:[]}); return;}
    await repoOpen(state,branchPage===1?'':state.path);
  } catch(e) {
    if(repoActive(state,epoch)) {
      repoNotice(state,e.message,true);
      if(!state.config || !work.firstElementChild) state.root.querySelector('.repo-settings').insertAdjacentHTML('beforeend',repoButton('retry-load','重试'));
    }
  } finally {if(state.epoch===epoch)work.inert=false;}
}
function repoBusy(state,on) {
  const root=state.root;
  root.querySelector('.repo-tabs').inert=on;
  root.querySelector('.repo-settings').inert=on;
  root.querySelector('.repo-work').inert=on;
}
function repoEvents(state) {
  const root=state.root;
  root.onclick=async e=>{
    const tab=e.target.closest('[data-provider]');
    if(tab && tab.dataset.provider!==state.provider) {
      repoMount(state.host,tab.dataset.provider);return;
    }
    const path=e.target.closest('[data-repo-path],[data-dir]');
    if(path) {await repoOpen(state,path.dataset.repoPath ?? path.dataset.dir);return;}
    const btn=e.target.closest('[data-repo-click]');
    if(!btn) return;
    switch(btn.dataset.repoClick) {
      case 'retry-load': btn.remove();await repoLoad(state);break;
      case 'more': await repoLoad(state,state.page+1);break;
      case 'reload': await repoLoad(state);break;
      case 'new': {
        const dir=state.file ? (state.file.creating?state.file.path:state.path.split('/').slice(0,-1).join('/')) : state.path;
        repoEdit(state,{editable:true,path:dir,text:'',sha:null},true); break;
      }
    }
  };
  root.onchange=async e=>{
    if(!e.target.matches('[data-repo-branch]'))return;
    state.branch=e.target.value;state.file=null;state.path='';
    state.root.querySelector('.repo-content').replaceChildren();
    await repoOpen(state,'');
  };
  root.oninput=e=>{
    if (!state.file || !e.target.closest('.repo-edit')) return;
    const form=e.target.closest('form');
    const draft={text:form.elements.code.value,message:form.elements.message?.value||'',path:form.elements.path?.value||''};
    const key=repoDraftKey(state);
    if(draft.text===repoNormalize(state.file.text) && !draft.message && !state.file.creating) repoDrafts.delete(key);
    else {
      repoDrafts.set(key,draft);
      if(repoDrafts.size>20)repoDrafts.delete(repoDrafts.keys().next().value);
    }
  };
  root.onsubmit=async e=>{
    e.preventDefault();
    const form=e.target;
    if(form.matches('[data-repo-config]')) {
      const status=form.querySelector('.repo-config-msg');
      const token=form.elements.token.value;
      status.textContent='正在验证仓库…';repoBusy(state,true);
      try {
        await repoRequest(state.provider,'config','PUT',{slug:form.elements.slug.value,token,allowWrite:form.elements.allowWrite.checked,revision:state.config.revision});
        form.elements.token.value='';
        if(root.isConnected) {await repoLoad(state);repoNotice(state,'仓库连接已保存。');}
      } catch(err) {status.textContent=err.message;}
      finally {repoBusy(state,false);}
    } else if(form.matches('.repo-edit') && state.file && state.config.allowWrite) {
      const status=form.querySelector('.repo-editor-msg');
      const file=state.file,path=file.creating?form.elements.path.value.trim():file.path;
      const draftKey=repoDraftKey(state);
      const nextText=repoEol(form.elements.code.value,file.text);
      if(!file.creating && nextText===file.text) {status.textContent='请先修改文件内容。';return;}
      if(new TextEncoder().encode(nextText).length>256*1024) {status.textContent='文本文件上限为 256 KiB。';return;}
      status.textContent='正在提交…';repoBusy(state,true);
      try {
        const result=await repoRequest(state.provider,'commit','POST',{path,sha:file.sha,branch:state.branch,text:nextText,message:form.elements.message.value,revision:state.config.revision});
        repoDrafts.delete(draftKey);
        if(root.isConnected) {
          repoEdit(state,{...file,path,text:nextText,sha:result.sha,editable:true});
          repoNotice(state,'已提交到 '+state.branch+'，版本 '+result.commit.slice(0,8)+'。');
        }
      } catch(err) {status.textContent=err.message+' 当前编辑内容已保留。';}
      finally {repoBusy(state,false);}
    }
  };
}
function repoMount(host,provider) {
  const root=repoShell(host,provider);
  const state={provider,host,root,config:null,epoch:0,branches:[],branch:'',file:null,path:'',more:false,page:1};
  const old=repoLeaveHandlers.get(host);
  if(old) host.removeEventListener('qiwu:beforeleave',old);
  const leave=event=>{
    if (!root.isConnected || !state.file || !repoDrafts.has(repoDraftKey(state))) return;
    if (!window.confirm('还有未提交的代码。离开页面后，草稿仅保留在此标签页。继续离开？')) event.preventDefault();
  };
  repoLeaveHandlers.set(host,leave);
  host.addEventListener('qiwu:beforeleave',leave);
  repoEvents(state);
  void repoLoad(state);
}
export function renderConnections(host,ctx) {
  if(host.querySelector('.repo-app')) return;
  if(location.protocol==='file:') {
    host.innerHTML='<section class="repo-app"><header class="v-heading"><h1>代码仓库</h1></header><div class="panel repo-empty">'+repoIcon('layers')+
      '<strong>在组织工作台连接仓库</strong><p>打开管理员提供的栖物网址，登录后进入「代码仓库」。</p></div></section>';
    return;
  }
  repoMount(host,'github');
}
