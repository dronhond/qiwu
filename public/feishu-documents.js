import {orgFetch} from './org-context.js';

const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
const field = (tag, text, className) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};
const typeNames = {folder:'文件夹', doc:'文档', docx:'文档', sheet:'电子表格', bitable:'多维表格', slides:'演示文稿', mindnote:'思维笔记', file:'文件', shortcut:'快捷方式', wiki:'知识库'};

function trustedLink(value, login = false) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const allowed = login ? ['accounts.feishu.cn', 'open.feishu.cn'].includes(url.hostname) : /(^|\.)feishu\.cn$/.test(url.hostname);
    return allowed ? url.href : null;
  } catch { return null; }
}

async function api(path, {method = 'GET', body, signal} = {}) {
  const response = await orgFetch('./api/feishu/' + path, {method, cache:'no-store', signal,
    headers:body ? {'Content-Type':'application/json'} : undefined, body:body ? JSON.stringify(body) : undefined});
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Error(data?.error || '无法访问飞书云文档，请稍后重试。');
  return data;
}

export function renderFeishuDocuments(host) {
  host.innerHTML = '<section class="feishu-docs"><header class="v-heading"><h1>飞书云文档</h1><button type="button" class="secondary-button" data-view="documents">返回栖物文档</button></header>' +
    '<p data-fs="notice" role="status" aria-live="polite"></p>' +
    '<div class="panel fs-connect" data-fs="connection"><span class="fs-connect-icon">' + icon('cloud') + '</span><div class="fs-copy"><h2 data-fs="accountTitle">正在读取连接…</h2><p data-fs="accountNote"></p></div><div class="fs-tools" data-fs="accountTools"></div></div>' +
    '<details class="panel fs-config" data-fs="config" hidden><summary>' + icon('settings') + '组织连接设置</summary>' +
    '<div class="fs-config-grid"><form data-fs="configForm"><label>App ID<input name="appId" required placeholder="cli_…" spellcheck="false" autocomplete="off"></label>' +
    '<label>App Secret<input name="appSecret" type="password" autocomplete="new-password"></label>' +
    '<label>团队文件夹链接<input name="folderUrl" required type="url" placeholder="https://团队名.feishu.cn/drive/folder/…" spellcheck="false" autocomplete="off"></label>' +
    '<div class="fs-tools"><button class="primary-button" type="submit">保存连接设置</button><button type="button" class="text-button" data-fs="disable" hidden>停用组织连接</button></div></form>' +
    '<div class="fs-setup-help"><h3>在飞书后台配置应用</h3><ol>' +
    '<li>在<a href="https://open.feishu.cn/app/" target="_blank" rel="noopener noreferrer">飞书开发者后台</a>创建企业自建应用，复制凭证到此处。</li>' +
    '<li>开通用户身份权限 <code>drive:drive</code>、<code>docx:document:create</code> 和 <code>offline_access</code>，发布应用供组织成员使用。</li>' +
    '<li>在安全设置中添加此重定向 URL。<code class="fs-callback-url" data-fs="callbackUrl"></code></li>' +
    '<li>将飞书文件夹分享给需要协作的成员，再把文件夹链接填入表单。成员的查看与编辑权限取决于飞书的分享设置。</li></ol></div></div></details>' +
    '<section class="panel fs-drive" aria-label="飞书团队文件夹" data-fs="drive" hidden>' +
    '<div class="fs-drive-header"><nav data-fs="crumbs" aria-label="文件夹路径"></nav><div class="fs-tools">' +
    '<button type="button" class="secondary-button" data-fs="refresh">刷新</button><button type="button" class="secondary-button" data-fs="newFolder">新建文件夹</button>' +
    '<button type="button" class="primary-button" data-fs="newDoc">新建文档</button></div></div>' +
    '<form class="fs-create" data-fs="create" hidden><label><span data-fs="createLabel"></span><input name="name" maxlength="100" required autocomplete="off"></label>' +
    '<button type="submit" class="primary-button">创建</button><button type="button" class="secondary-button" data-fs="cancelCreate">取消</button></form>' +
    '<ul class="fs-entries" data-fs="entries"></ul><p class="fs-empty" data-fs="empty" role="status"></p><button type="button" class="secondary-button fs-more" data-fs="more" hidden>加载更多</button></section>' +
    '<section class="panel fs-document" data-fs="editor" hidden><header class="fs-editor-head"><div><button type="button" class="text-button" data-fs="back">‹ 返回目录</button><h2 data-fs="docName"></h2></div>' +
    '<div class="fs-tools"><select data-fs="format" aria-label="文档下载格式"><option value="docx">Word (.docx)</option><option value="pdf">PDF</option></select>' +
    '<button type="button" class="secondary-button" data-fs="download" disabled>下载</button><a class="secondary-button" data-fs="original" target="_blank" rel="noopener noreferrer">在飞书打开原文 ↗</a></div></header>' +
    '<div class="fs-editor-notice"><p role="status" data-fs="editorNote"></p><button class="secondary-button" type="button" data-fs="retry" hidden>重新加载编辑器</button></div>' +
    '<div data-fs="frameSlot"></div></section></section>';
  const el = Object.fromEntries([...host.querySelectorAll('[data-fs]')].map(node => [node.dataset.fs, node]));
  const lifecycle = new AbortController();
  let connected = true;
  let status;
  let breadcrumbs = [];
  let cursor = null;
  let entries = [];
  let listVersion = 0;
  let loadVersion = 0;
  let selected = null;
  let stopFrame = () => {};
  let creating = false;
  let createType;
  let dirtyConfig = false;
  const live = () => connected && host.isConnected;
  const request = (path, options = {}) => api(path, {signal:lifecycle.signal, ...options});
  const inform = (text, error = false) => {
    if (!live()) return;
    el.notice.textContent = text;
    el.notice.classList.toggle('fs-error', error);
  };
  const beforeUnload = event => {
    event.preventDefault();
    event.returnValue = '';
  };
  const dirty = () => dirtyConfig || Boolean(!el.create.hidden && el.create.elements.name.value.trim());
  const watchDraft = () => {
    if (dirty()) window.addEventListener('beforeunload', beforeUnload);
    else window.removeEventListener('beforeunload', beforeUnload);
  };
  const mayLeave = () => !dirty() || window.confirm('尚有未保存的内容。要离开并放弃修改吗？');
  el.configForm.addEventListener('input', () => { dirtyConfig = true; watchDraft(); });
  el.create.addEventListener('input', watchDraft);
  host.addEventListener('qiwu:beforeleave', event => { if (!mayLeave()) event.preventDefault(); });
  const removal = new MutationObserver(() => {
    if (host.isConnected) return;
    connected = false;
    lifecycle.abort();
    stopFrame();
    window.removeEventListener('beforeunload', beforeUnload);
    removal.disconnect();
  });
  removal.observe(host.parentNode, {childList:true});

  function tool(label, run, style = 'secondary-button') {
    const button = field('button', label, style);
    button.type = 'button';
    button.onclick = async () => {
      button.disabled = true;
      try { await run(); } catch (error) { inform(error.message, true); }
      finally { button.disabled = false; }
    };
    return button;
  }

  async function authorize() {
    if (!mayLeave()) return;
    const data = await request('authorize', {method:'POST', body:{}});
    const url = trustedLink(data.url, true);
    if (!url) throw Error('飞书返回的授权地址无效，请重新连接。');
    if (live()) {
      window.removeEventListener('beforeunload', beforeUnload);
      location.assign(url);
    }
  }

  function closeEditor() {
    stopFrame();
    selected = null;
    el.frameSlot.replaceChildren();
    el.editor.hidden = true;
    el.drive.hidden = !status?.connected;
  }

  function resetCreate() {
    el.create.reset();
    el.create.hidden = true;
    watchDraft();
  }

  async function refreshStatus() {
    const version = ++loadVersion;
    ++listVersion;
    closeEditor();
    el.drive.hidden = true;
    el.config.hidden = true;
    el.accountTools.replaceChildren();
    el.accountTitle.textContent = '正在读取连接…';
    el.accountNote.textContent = '';
    try {
      const data = await request('status');
      if (!live() || version !== loadVersion) return;
      status = data;
      dirtyConfig = false;
      resetCreate();
      const form = el.configForm.elements;
      form.appId.value = data.appId || '';
      form.appSecret.value = '';
      form.appSecret.placeholder = data.configured ? '留空沿用当前应用密钥' : '输入应用密钥';
      form.appSecret.required = !data.configured;
      form.folderUrl.value = data.folderUrl || '';
      el.config.hidden = !data.canManage;
      el.config.open = data.canManage && !data.configured;
      el.disable.hidden = !data.configured || !data.canManage;
      el.callbackUrl.textContent = data.callbackUrl || new URL('./feishu-callback.html', location.href).href;
      inform('');
      if (!data.configured) {
        el.accountTitle.textContent = '连接团队的飞书文件夹';
        el.accountNote.textContent = data.canManage ? '完成下方组织设置后，成员就能在栖物打开和编辑飞书文档。' : '请组织管理员在此页配置飞书应用和团队文件夹。';
      } else if (!data.connected) {
        el.accountTitle.textContent = '连接我的飞书账号';
        el.accountNote.textContent = '使用有权访问团队文件夹的飞书账号登录。';
        el.accountTools.append(tool('前往飞书授权', authorize, 'primary-button'));
      } else {
        el.accountTitle.textContent = data.name ? '已连接 · ' + data.name : '已连接我的飞书账号';
        el.accountNote.textContent = '文档和图片保存在团队的飞书云空间。';
        el.accountTools.append(tool('重新授权', authorize), tool('断开账号', async () => {
          if (!mayLeave() || !confirm('断开你在当前组织绑定的飞书账号？')) return;
          await request('disconnect', {method:'POST', body:{}});
          if (live()) await refreshStatus();
        }, 'text-button'));
        breadcrumbs = [];
        el.drive.hidden = false;
        await listFiles();
      }
    } catch (error) {
      if (!live() || version !== loadVersion) return;
      el.accountTitle.textContent = '无法读取连接';
      inform(error.message, true);
      el.accountTools.replaceChildren(tool('重试', refreshStatus));
    }
  }

  el.configForm.onsubmit = async event => {
    event.preventDefault();
    const form = el.configForm.elements;
    const button = el.configForm.querySelector('[type=submit]');
    if (button.disabled) return;
    el.disable.disabled = button.disabled = true;
    try {
      await request('config', {method:'PUT', body:{appId:form.appId.value.trim(), appSecret:form.appSecret.value.trim(),
        folderUrl:form.folderUrl.value.trim(), revision:status.revision}});
      if (!live()) return;
      await refreshStatus();
    } catch (error) { inform(error.message, true); }
    finally { el.disable.disabled = button.disabled = false; }
  };
  el.disable.onclick = async () => {
    if (!confirm('停用当前组织的飞书连接？组织成员将无法从栖物打开飞书文档，重新启用后需要重新授权。飞书中的文件会保留。')) return;
    const save = el.configForm.querySelector('[type=submit]');
    el.disable.disabled = save.disabled = true;
    try {
      await request('config', {method:'DELETE', body:{revision:status.revision}});
      if (live()) await refreshStatus();
    } catch (error) { inform(error.message, true); }
    finally { el.disable.disabled = save.disabled = false; }
  };

  function mayCloseCreate() {
    return !creating && (el.create.hidden || !el.create.elements.name.value.trim() || confirm('要放弃尚未创建的名称吗？'));
  }
  function changeFolder(path) {
    if (!mayCloseCreate()) return;
    resetCreate();
    breadcrumbs = path;
    void listFiles();
  }
  function showCrumbs() {
    el.crumbs.replaceChildren();
    ['团队文件夹', ...breadcrumbs.map(crumb => crumb.name)].forEach((name, index) => {
      if (index) el.crumbs.append(field('span','›','fs-separator'));
      if (index === breadcrumbs.length) {
        const here = field('strong', name);
        here.setAttribute('aria-current', 'location');
        el.crumbs.append(here);
      } else {
        el.crumbs.append(tool(name, () => changeFolder(breadcrumbs.slice(0,index)), 'fs-crumb'));
      }
    });
  }
  function showEntries() {
    const fragment = document.createDocumentFragment();
    for (const item of entries) {
      const row = document.createElement('li');
      const glyph = document.createElement('span');
      glyph.className = item.type === 'folder' ? 'fs-glyph fs-folder' : 'fs-glyph';
      glyph.innerHTML = icon(item.type === 'folder' ? 'folder' : 'file');
      const link = trustedLink(item.url);
      let entry;
      if (item.type === 'folder') entry = tool(item.name, () => changeFolder([...breadcrumbs, item]), 'fs-entry');
      else if (link && ['doc','docx'].includes(item.type)) entry = tool(item.name, () => {
        if (mayCloseCreate()) { resetCreate(); openEditor(item); }
      }, 'fs-entry');
      else if (link) {
        entry = field('a', item.name, 'fs-entry');
        entry.href = link;
        entry.target = '_blank';
        entry.rel = 'noopener noreferrer';
        entry.title = '在飞书打开';
      } else entry = field('span', item.name, 'fs-entry');
      row.append(glyph, entry, field('small', typeNames[item.type] || '飞书文件'));
      fragment.append(row);
    }
    el.entries.replaceChildren(fragment);
  }
  async function listFiles(more = false) {
    const version = ++listVersion;
    const params = new URLSearchParams();
    const folder = breadcrumbs.at(-1)?.ref;
    if (folder) params.set('folder', folder);
    if (more && cursor) params.set('cursor', cursor);
    if (!more) { cursor = null; entries = []; showEntries(); }
    showCrumbs();
    el.more.hidden = true;
    el.empty.textContent = '正在读取目录…';
    inform('');
    try {
      const data = await request('files?' + params);
      if (!live() || version !== listVersion) return;
      entries = more ? [...entries, ...data.items] : data.items;
      cursor = data.nextCursor;
      showEntries();
      el.empty.textContent = entries.length ? '' : '文件夹是空的，可以在此新建文档或文件夹。';
    } catch (error) {
      if (!live() || version !== listVersion) return;
      inform(error.message, true);
      el.empty.textContent = '读取失败，请确认当前飞书账号有权访问此目录，再点击刷新。';
    } finally {
      if (version === listVersion) el.more.hidden = !cursor;
    }
  }
  el.refresh.onclick = () => listFiles();
  el.more.onclick = () => listFiles(true);

  function showCreate(type) {
    if (creating || (type !== createType && !mayCloseCreate())) return;
    if (type !== createType) resetCreate();
    createType = type;
    el.createLabel.textContent = type === 'folder' ? '文件夹名称' : '文档标题';
    el.create.hidden = false;
    el.create.elements.name.focus();
  }
  el.newFolder.onclick = () => showCreate('folder');
  el.newDoc.onclick = () => showCreate('docx');
  el.cancelCreate.onclick = () => { if (!creating) resetCreate(); };
  el.create.onsubmit = async event => {
    event.preventDefault();
    const name = el.create.elements.name.value.trim();
    if (creating || !name) return;
    const connectionVersion = loadVersion;
    creating = true;
    const buttons = el.create.querySelectorAll('input,button');
    buttons.forEach(button => button.disabled = true);
    try {
      const {item} = await request('create', {method:'POST', body:{folder:breadcrumbs.at(-1)?.ref || null,type:createType,name}});
      if (!live() || connectionVersion !== loadVersion) return;
      resetCreate();
      await listFiles();
      if (live() && connectionVersion === loadVersion && item.type === 'docx' && trustedLink(item.url)) openEditor(item);
    } catch (error) { inform(error.message + ' 请先刷新目录，确认创建结果。', true); }
    finally { creating = false; buttons.forEach(button => button.disabled = false); }
  };

  function openEditor(item) {
    closeEditor();
    selected = item;
    el.drive.hidden = true;
    el.editor.hidden = false;
    el.docName.textContent = item.name;
    el.original.href = trustedLink(item.url);
    inform('');
    mountEditor();
  }
  function mountEditor() {
    stopFrame();
    const item = selected;
    const editorUrl = new URL('./feishu-editor.html', location.href).href;
    const frame = document.createElement('iframe');
    frame.title = item.name + ' · 飞书编辑器';
    frame.className = 'fs-frame';
    frame.referrerPolicy = 'no-referrer';
    const frameLife = new AbortController();
    let timer;
    let exportTimer;
    let sent = false;
    const message = (text, failed = false) => {
      el.editorNote.textContent = text;
      el.retry.hidden = !failed;
      if (failed) {
        frame.hidden = true;
        el.download.disabled = true;
      }
    };
    const fail = text => {
      clearTimeout(timer);
      if (!frameLife.signal.aborted) message(text, true);
    };
    const onMessage = async event => {
      if (!live() || event.origin !== location.origin || event.source !== frame.contentWindow) return;
      switch (event.data?.type) {
        case 'qiwu:feishu:ready': {
          if (sent) return;
          sent = true;
          try {
            const {auth} = await request('sdk-auth', {method:'POST', body:{url:editorUrl}, signal:frameLife.signal});
            if (frameLife.signal.aborted || !live()) return;
            if (auth?.url !== editorUrl) throw Error('编辑器地址与飞书应用配置不一致。');
            frame.contentWindow.postMessage({type:'qiwu:feishu:init', src:trustedLink(item.url), auth}, location.origin);
          } catch (error) { fail(error.message); }
          break;
        }
        case 'qiwu:feishu:mounted':
          clearTimeout(timer);
          frame.hidden = false;
          el.download.disabled = false;
          message('');
          break;
        case 'qiwu:feishu:exported':
          clearTimeout(exportTimer);
          el.download.disabled = false;
          message('飞书已受理导出，请查看下载提示。');
          break;
        case 'qiwu:feishu:export-error':
          clearTimeout(exportTimer);
          el.download.disabled = false;
          message('飞书未能导出。请确认下载权限，或在飞书原文中下载。');
          break;
        case 'qiwu:feishu:auth-error':
          fail('飞书未通过身份验证。请重新授权，或在飞书打开原文。');
          break;
        case 'qiwu:feishu:error':
          fail('飞书编辑器未能打开此文档。可重试或在飞书打开原文。');
          break;
      }
    };
    message('正在打开飞书编辑器…');
    el.download.disabled = true;
    el.download.onclick = () => {
      el.download.disabled = true;
      message('正在向飞书请求导出…');
      frame.contentWindow.postMessage({type:'qiwu:feishu:export', format:el.format.value}, location.origin);
      exportTimer = setTimeout(() => {
        el.download.disabled = false;
        message('尚未收到下载结果。电脑端可使用编辑器的「更多 → 导出」，手机端可打开飞书原文查看下载选项。');
      }, 20000);
    };
    window.addEventListener('message', onMessage);
    timer = setTimeout(() => fail('飞书编辑器响应较慢。可重新加载，或在飞书打开原文。'), 30000);
    stopFrame = () => {
      frameLife.abort();
      clearTimeout(timer);
      clearTimeout(exportTimer);
      el.download.onclick = null;
      window.removeEventListener('message', onMessage);
      frame.remove();
    };
    if (status.editorUrl && status.editorUrl !== editorUrl) {
      fail('编辑器地址与当前工作台地址不一致，请从正式网址访问或在飞书打开原文。');
      return;
    }
    frame.src = editorUrl;
    el.frameSlot.replaceChildren(frame);
  }
  el.back.onclick = () => { closeEditor(); void listFiles(); };
  el.retry.onclick = mountEditor;
  void refreshStatus();
}
