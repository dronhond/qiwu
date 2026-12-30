import { orgFetch } from './org-context.js';

const services = [
  ['百度网盘', ['pan.baidu.com', 'yun.baidu.com']],
  ['阿里云盘', ['alipan.com', 'aliyundrive.com']],
  ['夸克网盘', ['pan.quark.cn']],
  ['OneDrive', ['1drv.ms', 'onedrive.live.com', 'sharepoint.com']],
  ['Google Drive', ['drive.google.com', 'docs.google.com']],
  ['腾讯微云', ['weiyun.com']],
  ['Dropbox', ['dropbox.com']]
];

function shareURL(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/]/i.test(value) || /[\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password && url.href.length <= 2048 ? url : null;
  } catch { return null; }
}

function serviceName(url) {
  if (!url) return '网盘';
  for (const [name, domains] of services) {
    if (domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) return name;
  }
  return url.host;
}

function icon(name) {
  return '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
}

async function request(method = 'GET', id = '', payload) {
  const endpoint = './api/drives' + (id ? '/' + encodeURIComponent(id) : '');
  const response = await orgFetch(endpoint, {
    method, cache: 'no-store',
    headers: payload ? {'Content-Type': 'application/json'} : {},
    body: payload ? JSON.stringify(payload) : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(data.drives)) {
    const error = Error(data.error || '网盘链接读取失败，请重试。');
    error.status = response.status;
    throw error;
  }
  return data;
}

function driveCard(drive, canManage) {
  const url = shareURL(drive.url);
  const folder = drive.kind === 'folder';
  const card = document.createElement('article');
  card.className = 'panel drive-card';
  card.dataset.driveId = drive.id;
  card.innerHTML = '<header><span class="drive-mark">' + icon(folder ? 'folder' : 'file') + '</span>' +
    '<div><div class="drive-service"></div><h2></h2></div></header>' +
    '<p class="drive-note"></p><div class="drive-code"><span>提取码</span><code tabindex="-1"></code>' +
    '<button type="button" class="text-button" data-drive-action="copy">复制提取码</button></div>' +
    '<footer><a class="drive-open" target="_blank" rel="noopener noreferrer">打开链接' + icon('chevron') + '</a>' +
    (canManage ? '<div><button type="button" data-drive-action="edit">编辑</button>' +
      '<button type="button" data-drive-action="delete">删除</button></div>' : '') + '</footer>';
  card.querySelector('h2').textContent = drive.title;
  card.querySelector('.drive-service').textContent = serviceName(url) + ' / ' + (folder ? '文件夹' : '文件');
  const note = card.querySelector('.drive-note');
  note.textContent = drive.note;
  note.hidden = !drive.note;
  const code = card.querySelector('.drive-code');
  code.hidden = !drive.accessCode;
  code.querySelector('code').textContent = drive.accessCode;
  const link = card.querySelector('a');
  if (url) {
    link.href = url.href;
    link.title = '在新窗口打开 ' + url.host;
  } else {
    link.replaceWith(document.createTextNode('链接无效'));
  }
  return card;
}

export function renderDrives(host, {toast}) {
  let snapshot;
  let busy = false;
  let dirty = false;
  let editedId = '';
  let stale = false;
  host.innerHTML = '<div class="drive-page"><header class="v-heading"><h1>团队网盘</h1>' +
    '<div class="v-heading-tools"><button type="button" class="secondary-button" data-drive-action="refresh">' +
    icon('refresh') + '刷新</button><button hidden type="button" class="primary-button" data-drive-action="add">添加链接</button>' +
    '</div></header><p class="drive-message" role="status" aria-live="polite"></p><div class="drive-body"></div></div>';
  const page = host.querySelector('.drive-page');
  const body = page.querySelector('.drive-body');
  const notice = page.querySelector('.drive-message');
  const tools = page.querySelector('.v-heading-tools');
  const addButton = tools.querySelector('[data-drive-action="add"]');
  const refreshButton = tools.querySelector('[data-drive-action="refresh"]');

  function list(next) {
    snapshot = next;
    dirty = stale = false;
    editedId = '';
    notice.textContent = '';
    tools.hidden = false;
    addButton.hidden = !snapshot.canManage;
    body.replaceChildren();
    if (snapshot.drives.length) {
      const grid = document.createElement('div');
      grid.className = 'drive-grid';
      for (const drive of snapshot.drives) grid.append(driveCard(drive, snapshot.canManage));
      body.append(grid);
    } else {
      body.innerHTML = '<div class="panel v-empty"><span class="v-empty-icon">' + icon('folder') + '</span>' +
        '<strong>还没有共享链接</strong><p>' + (snapshot.canManage ? '添加一个网盘文件或文件夹，让团队成员在这里打开。' : '团队共享的网盘文件和文件夹会显示在这里。') + '</p></div>';
    }
  }

  async function load() {
    refreshButton.disabled = true;
    notice.textContent = '正在读取网盘链接…';
    try {
      const next = await request();
      if (page.isConnected) list(next);
    } catch (error) {
      notice.textContent = error.message;
      if (error.status === 401 || error.status === 403) {
        snapshot = undefined;
        addButton.hidden = true;
        body.replaceChildren();
      }
    } finally {
      refreshButton.disabled = false;
    }
  }

  function edit(drive) {
    if (!snapshot?.canManage) return;
    tools.hidden = true;
    notice.textContent = '';
    editedId = drive?.id || '';
    dirty = stale = false;
    body.innerHTML = '<section class="panel drive-editor"><h2>' + (drive ? '编辑链接' : '添加链接') + '</h2>' +
      '<form data-drive-form><fieldset><label>名称<input name="title" maxlength="80" required autocomplete="off"></label>' +
      '<label>共享链接<input type="url" name="url" maxlength="2048" required placeholder="https://" autocomplete="off" spellcheck="false"></label>' +
      '<div class="drive-field-pair"><label>链接类型<select name="kind"><option value="folder">文件夹</option><option value="file">文件</option></select></label>' +
      '<label>提取码（选填）<input name="accessCode" maxlength="64" autocomplete="off" spellcheck="false"></label></div>' +
      '<label>备注（选填）<textarea name="note" rows="3" maxlength="500"></textarea></label>' +
      '<p class="drive-form-error" role="status"></p><div class="drive-form-actions">' +
      '<button type="submit" class="primary-button">保存链接</button><button type="button" class="secondary-button" data-drive-action="cancel">取消</button>' +
      '</div></fieldset></form></section>';
    const form = body.querySelector('form');
    if (drive) {
      for (const key of ['title', 'url', 'kind', 'accessCode', 'note']) form.elements[key].value = drive[key] || '';
    }
    form.elements.title.focus();
  }

  function mayLeave() { return !busy && (!dirty || confirm('网盘链接有未保存的修改，确认离开？')); }
  host.addEventListener('qiwu:beforeleave', event => {
    if (!mayLeave()) event.preventDefault();
  });
  body.addEventListener('input', event => {
    if (event.target.form) {
      dirty = true;
      event.target.setCustomValidity?.('');
    }
  });
  host.addEventListener('submit', async event => {
    const form = event.target.closest('[data-drive-form]');
    if (!form) return;
    event.preventDefault();
    if (busy || stale || !snapshot?.canManage) return;
    const fields = Object.fromEntries(new FormData(form));
    for (const key of Object.keys(fields)) fields[key] = fields[key].trim();
    if (!fields.title || !shareURL(fields.url)) {
      const invalid = !fields.title ? form.elements.title : form.elements.url;
      invalid.setCustomValidity(!fields.title ? '请输入名称。' : '请输入有效的 HTTPS 共享链接。');
      invalid.reportValidity();
      return;
    }
    const fieldset = form.querySelector('fieldset');
    const errorBox = form.querySelector('.drive-form-error');
    busy = fieldset.disabled = true;
    errorBox.textContent = '正在保存…';
    try {
      const next = await request(editedId ? 'PATCH' : 'POST', editedId, {...fields, revision: snapshot.revision});
      if (!page.isConnected) return;
      list(next);
      addButton.focus();
      toast?.('网盘链接已保存');
    } catch (error) {
      errorBox.textContent = error.message;
      if (error.status === 409) {
        stale = true;
        errorBox.textContent += ' 请保留需要的内容，返回列表刷新后再编辑。';
        form.querySelector('[type="submit"]').disabled = true;
        form.querySelector('[data-drive-action="cancel"]').textContent = '返回并刷新';
      }
    } finally {
      busy = fieldset.disabled = false;
    }
  });
  host.addEventListener('click', async event => {
    const button = event.target.closest('[data-drive-action]');
    if (!button || busy || refreshButton.disabled) return;
    const action = button.dataset.driveAction;
    const card = button.closest('.drive-card');
    const drive = card && snapshot.drives.find(item => item.id === card.dataset.driveId);
    if (action === 'refresh') return load();
    if (action === 'copy' && drive?.accessCode) {
      try {
        await navigator.clipboard.writeText(drive.accessCode);
        toast?.('提取码已复制');
      } catch {
        const code = card.querySelector('code');
        code.focus();
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        toast?.('提取码已选中，请手动复制');
      }
      return;
    }
    if (!snapshot?.canManage) return;
    if (action === 'add' || action === 'edit') return edit(drive);
    if (action === 'cancel' && mayLeave()) {
      const reload = stale;
      list(snapshot);
      addButton.focus();
      if (reload) await load();
    }
    if (action === 'delete' && drive && confirm('从团队网盘移除「' + drive.title + '」的共享链接？')) {
      busy = button.disabled = true;
      let conflict = false;
      try {
        const next = await request('DELETE', drive.id, {revision: snapshot.revision});
        if (!page.isConnected) return;
        list(next);
        addButton.focus();
        toast?.('网盘链接已删除');
      } catch (error) {
        conflict = error.status === 409;
        notice.textContent = error.message;
        if (conflict) toast?.('列表已更新，请核对后再删除。');
      } finally {
        busy = button.disabled = false;
      }
      if (conflict) await load();
    }
  });
  void load();
}
