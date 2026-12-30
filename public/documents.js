import { orgFetch } from './org-context.js';
const documentViews = new WeakMap();
const docUrl = 'https://docs.qq.com';
const allowedMarkup = new Set('h1 h2 h3 h4 h5 h6 p br hr ul ol li strong em b i u s del sub sup blockquote pre code table thead tbody tfoot tr th td div span'.split(' '));
const blockedMarkup = new Set('script style template iframe frame object embed noscript form input select textarea button svg math canvas video audio source img link meta base'.split(' '));

function validDocumentLink(value) {
  if (typeof value !== 'string' || !/^https:\/\/docs\.qq\.com\//i.test(value) || /[\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) return false;
  try {
    const u = new URL(value);
    return u.origin === docUrl && !u.username && !u.password && /^\/doc\/[A-Za-z0-9_-]+\/?$/.test(u.pathname);
  } catch { return false; }
}

function safePage(html) {
  const inert = document.createElement('template');
  inert.innerHTML = String(html || '');
  const content = document.createDocumentFragment();
  function copy(source, dest, depth) {
    if (source.nodeType === Node.TEXT_NODE) { dest.append(document.createTextNode(source.data)); return; }
    if (source.nodeType !== Node.ELEMENT_NODE || blockedMarkup.has(source.localName) || source.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;
    if (depth >= 80) { dest.append(document.createTextNode(source.textContent)); return; }
    const wrapper = allowedMarkup.has(source.localName) ? document.createElement(source.localName) : null;
    if (wrapper) dest.append(wrapper);
    for (const child of source.childNodes) copy(child, wrapper || dest, depth + 1);
  }
  for (const child of inert.content.childNodes) copy(child, content, 0);
  return content;
}

function bindingForm() {
  return '<section class="panel doc-binding" hidden><h2>连接腾讯文档</h2>' +
    '<p>保存后，栖物成员可以使用这份凭据读取和编辑当前绑定的文档。</p>' +
    '<form autocomplete="off"><fieldset><div class="doc-bind-fields">' +
    '<label>显示名称<input name="title" maxlength="96" required placeholder="例如 美术资源交付规范"></label>' +
    '<label>普通在线文档链接<input name="url" type="url" required placeholder="https://docs.qq.com/doc/…" spellcheck="false" autocapitalize="none"></label>' +
    '<label>腾讯文档 MCP 令牌<input name="token" type="password" required maxlength="4096" autocomplete="new-password" spellcheck="false" placeholder="输入可以访问此文档的令牌"></label>' +
    '</div><div class="doc-actions"><button class="primary-button" type="submit">验证并保存</button><button type="button" data-d="cancel-bind" class="secondary-button">取消</button>' +
    '<a href="https://docs.qq.com/open/auth/mcp.html" target="_blank" rel="noopener noreferrer">获取 MCP 令牌</a></div></fieldset>' +
    '<p class="doc-result" role="status" data-d-bind-msg></p></form></section>';
}

function editForm() {
  return '<form class="doc-editor" hidden><fieldset><legend>编辑正文</legend><label>修改方式<select name="operation"><option value="append">在文末追加</option><option value="replace">替换一段文字</option></select></label>' +
    '<label data-d-old-label hidden>待替换的原文<textarea name="oldText" rows="3" maxlength="12000" placeholder="粘贴在正文中仅出现一次的文字"></textarea></label>' +
    '<label><span data-d-text-label>追加内容（支持 Markdown）</span><textarea name="text" required maxlength="32000" rows="5"></textarea></label>' +
    '<div class="doc-actions"><button class="primary-button" type="submit">保存到腾讯文档</button><button type="button" data-d="cancel-edit" class="secondary-button">取消</button></div></fieldset>' +
    '<p class="doc-result" data-d-edit-msg role="status"></p></form>';
}

function docIcon() { return '<svg aria-hidden="true" class="icon"><use href="#i-file"/></svg>'; }

export function renderDocuments(host, ctx) {
  if (documentViews.get(host)?.shell.isConnected) return;
  documentViews.get(host)?.dispose();
  host.innerHTML = '<div class="docs-shell"><div class="v-heading"><h1>云文档</h1><button type="button" class="primary-button" data-d="bind" hidden>连接文档</button></div>' +
    bindingForm() + '<div class="panel doc-library"><aside class="doc-nav"><h2>已连接文档 <span data-d-count></span></h2>' +
    '<div data-d-list aria-label="已连接文档"></div></aside><div class="doc-surface">' +
    '<p data-d-notice class="doc-result" role="status">正在读取共享文档…</p>' +
    '<div class="doc-empty" data-d-empty hidden>' + docIcon() + '<h2>暂无已连接的文档</h2><p data-d-empty-tip></p></div>' +
    '<article data-d-doc hidden><header class="doc-header"><h2 data-d-title></h2><div class="doc-actions">' +
    '<button type="button" class="secondary-button" data-d="read">刷新正文</button><button type="button" class="primary-button" data-d="edit" disabled>编辑正文</button>' +
    '<a data-d-open target="_blank" rel="noopener noreferrer">打开原文</a></div></header><div class="doc-paper" data-d-page></div>' +
    editForm() + '<div class="doc-manage" data-d-manage hidden><button type="button" class="text-button" data-d="update">更新连接</button>' +
    '<button type="button" class="text-button" data-d="unbind">移除连接</button></div></article>' +
    '<button type="button" data-d="reload" class="secondary-button" hidden>重新读取连接</button></div></div></div>';
  const shell = host.querySelector('.docs-shell');
  if (location.protocol === 'file:') {
    shell.innerHTML = '<div class="v-heading"><h1>云文档</h1></div><div class="panel doc-offline"><h2>在线云文档</h2>' +
      '<p>打开管理员提供的栖物网址，登录后进入「云文档」即可打开、编辑和下载团队文档。</p></div>';
    return;
  }

  const $ = s => shell.querySelector(s);
  const life = new AbortController();
  const binding = $('.doc-binding'), bind = binding.querySelector('form'), editor = $('.doc-editor');
  const state = { docs:[], selected:null, version:null, admin:false, revision:null, busy:false, reading:0, bindingDirty:false, editDirty:false };
  const selected = () => state.docs.find(doc => doc.id === state.selected);
  const notice = (text, bad=false) => {
    const node = $('[data-d-notice]'); node.textContent=text; node.hidden=!text; node.classList.toggle('doc-error',bad);
  };
  function closeBinding() {
    bind.reset();
    bind.elements.token.value = '';
    binding.hidden = true;
    state.bindingDirty = false;
    $('[data-d-bind-msg]').textContent = '';
  }
  function closeEditor() {
    editor.reset();
    editor.hidden = true;
    state.editDirty = false;
    $('[data-d-edit-msg]').textContent = '';
    setOperation();
  }
  function dispose() {
    closeBinding(); closeEditor(); life.abort(); documentViews.delete(host);
  }
  documentViews.set(host,{shell,dispose});
  function mayLeave(dirty) {
    if (state.busy) { notice('正在保存，请稍候。'); return false; }
    return !dirty || window.confirm('放弃当前未保存的修改？');
  }
  host.addEventListener('qiwu:beforeleave', e => {
    if (e.detail?.next !== 'tencent-documents' && !mayLeave(state.bindingDirty || state.editDirty)) e.preventDefault();
  }, {signal:life.signal});
  window.addEventListener('beforeunload', e => {
    if (state.bindingDirty || state.editDirty || state.busy) { e.preventDefault(); e.returnValue=''; }
  },{signal:life.signal});
  window.addEventListener('pagehide',()=>{ bind.elements.token.value=''; },{signal:life.signal});
  window.addEventListener('hashchange', () => queueMicrotask(()=>{
    if (location.hash !== '#tencent-documents' && (!shell.isConnected || host.hidden)) dispose();
  }),{signal:life.signal});

  async function api(endpoint, method='GET', payload) {
    const res = await orgFetch('./api/docs/'+endpoint, {method,credentials:'same-origin',cache:'no-store',redirect:'error',signal:life.signal,
      ...(payload ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{})});
    const data = res.status === 204 ? {} : await res.json().catch(()=>({}));
    if (!res.ok) {
      const message = endpoint === 'config' && method === 'PUT' ?
        ({400:'请核对普通在线文档链接、名称和令牌。',401:'登录已过期，请重新登录后重试。',403:'访问被拒绝，请核对管理员身份及该令牌的文档权限。',409:'共享连接已变更，请重新读取连接后再试。',429:'请求过于频繁，请稍后重试。',502:'腾讯文档未确认访问，请核对文档链接、令牌和权限。'}[res.status] || '无法保存连接，请检查文档权限后重试。')
        : typeof data.error === 'string' ? data.error : '请求未成功，请重试。';
      const err = new Error(message); err.status = res.status; throw err;
    }
    return data;
  }
  function setOperation() {
    const replace = editor.elements.operation.value === 'replace';
    editor.querySelector('[data-d-old-label]').hidden = !replace;
    editor.elements.oldText.required = replace;
    $('[data-d-text-label]').textContent = replace ? '替换为' : '追加内容（支持 Markdown）';
  }
  function renderList() {
    const list = $('[data-d-list]');
    list.replaceChildren();
    $('[data-d-count]').textContent = String(state.docs.length);
    for (const doc of state.docs) {
      const btn = document.createElement('button');
      btn.type='button'; btn.dataset.docId=doc.id; btn.innerHTML=docIcon();
      const label = document.createElement('span'); label.textContent=doc.title; btn.append(label);
      if (doc.id===state.selected) btn.setAttribute('aria-current','true');
      list.append(btn);
    }
    $('[data-d="bind"]').hidden=!state.admin;
    $('[data-d-empty]').hidden=!!state.docs.length;
    $('[data-d-empty-tip]').textContent=state.admin?'点击「连接文档」，添加团队常用的腾讯文档。':'管理员连接文档后，团队成员可以在这里查看。';
    $('[data-d-doc]').hidden=!selected();
    $('[data-d-manage]').hidden=!state.admin;
    if (!selected()) return;
    $('[data-d-title]').textContent=selected().title;
    const open=$('[data-d-open]'), safe=validDocumentLink(selected().url);
    open.hidden=!safe;
    if(safe)open.href=selected().url;else open.removeAttribute('href');
  }
  async function read(msg='') {
    const doc=selected();
    if (!doc) return;
    const ticket=++state.reading, edit=$('[data-d="edit"]');
    edit.disabled=true;
    editor.querySelector('button[type=submit]').disabled=true;
    state.version=null;
    $('[data-d-page]').replaceChildren();
    notice('正在读取腾讯文档…');
    try {
      const data=await api('read?'+new URLSearchParams({id:doc.id}));
      if(life.signal.aborted || ticket!==state.reading || state.selected!==doc.id)return;
      if(typeof data.html!=='string')throw Error('未收到完整的文档内容，请刷新重试。');
      const page=$('[data-d-page]');
      page.replaceChildren(safePage(data.html));
      if(!page.textContent.trim())page.textContent='文档暂无文字内容。';
      state.version=data.version??null;
      edit.disabled=state.version===null;
      editor.querySelector('button[type=submit]').disabled=edit.disabled;
      notice(edit.disabled ? '正文已读取。腾讯文档尚未返回版本号，刷新获取版本号后即可编辑。' : msg);
    }catch(error){ if(!life.signal.aborted && ticket===state.reading)notice(error.message||'文档暂时不可读。',true); }
  }
  async function loadConfig(preferredUrl, msg='') {
    const retry=$('[data-d="reload"]');
    retry.hidden=true;
    try{
      const data=await api('config');
      if(life.signal.aborted)return;
      if(!Array.isArray(data.documents))throw Error('未收到完整的连接清单。');
      state.admin=!!data.canManage;
      state.revision=data.revision??null;
      state.docs=data.documents;
      state.selected=data.documents.find(d=>d.url===preferredUrl)?.id??selected()?.id??state.docs[0]?.id??null;
      renderList();
      if(selected())await read(msg);else notice(msg);
    }catch(error){if(!life.signal.aborted){notice(error.message||'无法读取共享连接。',true);retry.hidden=false;}}
  }
  function showBinding(doc) {
    if(!state.admin || !mayLeave(state.bindingDirty||state.editDirty))return;
    closeEditor();closeBinding();
    binding.hidden=false;
    binding.querySelector('h2').textContent=doc?'更新文档连接':'连接腾讯文档';
    bind.elements.title.value=doc?.title??'';
    bind.elements.url.value=doc?.url??'';
    bind.elements.url.readOnly=!!doc;
    bind.elements.title.focus();
  }
  shell.addEventListener('click',async e=>{
    const btn=e.target.closest('button');if(!btn || btn.disabled || state.busy)return;
    if(btn.dataset.docId) {
      if(btn.dataset.docId===state.selected || !mayLeave(state.editDirty||state.bindingDirty))return;
      closeBinding();closeEditor();state.selected=btn.dataset.docId;
      renderList();await read();return;
    }
    switch(btn.dataset.d) {
      case 'reload': await loadConfig();break;
      case 'bind':showBinding(null);break;
      case 'update':showBinding(selected());break;
      case 'cancel-bind':if(mayLeave(state.bindingDirty))closeBinding();break;
      case 'read':await read(state.editDirty?'已刷新正文，请核对最新内容后提交保留的草稿。':'正文已刷新。');break;
      case 'edit':
        if(!mayLeave(state.bindingDirty))return;
        closeBinding();editor.hidden=false;editor.elements.text.focus();break;
      case 'cancel-edit':if(mayLeave(state.editDirty))closeEditor();break;
      case 'unbind':{
        if(!state.admin || !selected() || !mayLeave(state.editDirty||state.bindingDirty))return;
        if(!window.confirm('从栖物移除「'+selected().title+'」的连接？腾讯文档原件会保留。'))return;
        state.busy=true;
        try{
          await api('config','DELETE',{id:state.selected,revision:state.revision});
          closeBinding();closeEditor();
          await loadConfig(null,'已移除连接。');
        }catch(err){notice(err.message,true);if(err.status===409)$('[data-d="reload"]').hidden=false;}
        finally{state.busy=false;}
        break;
      }
    }
  },{signal:life.signal});
  bind.addEventListener('input',()=>{state.bindingDirty=true;$('[data-d-bind-msg]').textContent='';});
  editor.addEventListener('input',()=>{state.editDirty=!!(editor.elements.text.value||editor.elements.oldText.value);});
  editor.elements.operation.addEventListener('change',setOperation);
  bind.addEventListener('submit',async e=>{
    e.preventDefault();if(!state.admin||state.busy)return;
    const url=bind.elements.url.value.trim();
    const out=$('[data-d-bind-msg]');
    if(!validDocumentLink(url)){out.textContent='请输入以 https://docs.qq.com/doc/ 开头的普通在线文档链接。';return;}
    const normalizedUrl=docUrl+new URL(url).pathname.replace(/\/$/,'');
    const body={url:normalizedUrl,title:bind.elements.title.value.trim(),token:bind.elements.token.value.trim(),revision:state.revision};
    const group=bind.querySelector('fieldset');group.disabled=state.busy=true;out.textContent='正在验证并保存连接…';
    try{
      await api('config','PUT',body);
      closeBinding();
      await loadConfig(normalizedUrl,'已保存文档连接。');
    }catch(err){out.textContent=err.message;if(err.status===409)$('[data-d="reload"]').hidden=false;}
    finally{group.disabled=state.busy=false;}
  });
  editor.addEventListener('submit',async e=>{
    e.preventDefault();if(!selected()||state.busy||state.version==null)return;
    const {operation,oldText,text}=editor.elements, out=$('[data-d-edit-msg]');
    if(!text.value.trim()){out.textContent='请输入要写入的内容。';return;}
    const payload={id:state.selected,version:state.version,operation:operation.value,text:text.value};
    if(operation.value==='replace')payload.oldText=oldText.value;
    const group=editor.querySelector('fieldset');group.disabled=state.busy=true;out.textContent='正在写入腾讯文档…';
    try{
      await api('edit','POST',payload);
      closeEditor();await read('修改已写入腾讯文档。');
    }catch(err){
      out.textContent=err.message+(err.status===409?' 请刷新正文，核对原文后重新提交。':'');
    }finally{group.disabled=state.busy=false;}
  });
  void loadConfig();
}
