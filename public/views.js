import { mountCosForm } from './cos-form.js';

const pageSize = 20;
const views = new WeakMap();
const collator = new Intl.Collator('zh-CN', { numeric: true });
const kinds = { all: '全部类型', source: '设计源文件', image: '图像', other: '其他' };
const statuses = { waiting: '等待上传', active: '上传中', done: '已完成', failed: '上传失败', cancelled: '已取消' };
const clouds = new Set(['cos', 'r2', 's3']);

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function icon(name) {
  return '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}

function button(action, label, symbol, primary = false) {
  return '<button type="button" class="' + (primary ? 'primary-button' : 'secondary-button') + '" data-v-action="' + action + '">' + (symbol ? icon(symbol) : '') + label + '</button>';
}

function heading(name, controls = '') {
  return '<div class="v-heading"><h1>' + name + '</h1><div class="v-heading-tools">' + controls + '</div></div>';
}

function emptyState(symbol, title, detail, action = '') {
  return '<div class="v-empty"><span class="v-empty-icon">' + icon(symbol) + '</span><strong>' + title + '</strong>' +
    (detail ? '<p>' + detail + '</p>' : '') + action + '</div>';
}

function directory(file) {
  const key = String(file.key || '');
  return key.slice(0, key.lastIndexOf('/') + 1);
}

function fileKind(file) {
  if (/\.(?:svg|psd|psb|ai|blend|fbx|glb|gltf|kra|clip|aseprite|sketch|fig|xd|c4d)$/i.test(file.name)) return 'source';
  if (String(file.type).startsWith('image/') || /\.(?:tiff?|jpe?g|png|gif|webp|bmp|avif|svg|exr|dds|tga|hdr)$/i.test(file.name)) return 'image';
  return 'other';
}

function options(choices) {
  return Object.entries(choices).map(([value, label]) => '<option value="' + escapeText(value) + '">' + escapeText(label) + '</option>').join('');
}

function initLibrary(host, state) {
  host.innerHTML = heading('文件库', (state.ctx.canUseDrives ? button('drives','团队网盘','cloud') : '') + button('refresh', '刷新', 'refresh') + button('upload', '上传文件', 'upload', true)) +
    '<section class="panel cos-pending-panel" data-cos-queue hidden><h2>待完成的文件操作</h2><div data-cos-queue-items></div></section>'+
    '<section class="panel v-library">' +
    '<div class="v-filters"><label class="search-field">' + icon('search') + '<input type="search" data-v-query placeholder="搜索文件名或路径" aria-label="搜索文件名或路径"></label>' +
    '<label class="v-select"><select data-v-dir aria-label="目录"></select>' + icon('down') + '</label>' +
    '<label class="v-select"><select data-v-kind aria-label="文件类型">' + options(kinds) + '</select>' + icon('down') + '</label>' +
    '<label class="v-select"><select data-v-sort aria-label="排序方式">' + options({ modified: '最近更新', name: '名称顺序', size: '大小降序' }) + '</select>' + icon('down') + '</label></div>' +
    '<div data-v-results></div><div class="v-paging" data-v-paging></div></section>';
  state.query ||= '';
  state.kind ||= 'all';
  state.sort ||= 'modified';
  state.dir ||= '*';
  state.page ||= 1;
  for (const name of ['query', 'kind', 'sort']) {
    const field = host.querySelector('[data-v-' + name + ']');
    field.value = state[name];
    field.addEventListener(name === 'query' ? 'input' : 'change', () => {
      state[name] = field.value;
      state.page = 1;
      updateLibrary(host, state);
    });
  }
  host.querySelector('[data-v-dir]').onchange = event => {
    state.dir = event.target.value;
    state.page = 1;
    updateLibrary(host, state);
  };
}

function updateLibrary(host, state) {
  const { ctx } = state;
  const files = ctx.files;
  const pending=ctx.fileActions?.pending()||[],queue=host.querySelector('[data-cos-queue]');
  queue.hidden=!pending.length;
  const items=queue.querySelector('[data-cos-queue-items]');
  items.replaceChildren(...pending.map(task=>{
    const row=document.createElement('div'),copy=document.createElement('span'),button=document.createElement('button');
    copy.textContent=task.source+' → '+task.destination;
    button.type='button';button.className='secondary-button';button.dataset.cosPending='';
    button.textContent=task.phase==='cleanup'?'确认原文件处理':'继续复制';
    button.onclick=()=>ctx.fileActions.resume(task);
    row.append(copy,button);return row;
  }));
  const useDrives=ctx.backend==='unconfigured';
  host.querySelector('.v-heading-tools [data-v-action="upload"]').hidden=useDrives;
  host.querySelector('.v-filters').hidden=useDrives;
  const dirs = [...new Set(files.map(directory))].sort(collator.compare);
  const dirSelect = host.querySelector('[data-v-dir]');
  const chosen = dirs.includes(state.dir) ? state.dir : '*';
  dirSelect.innerHTML = '<option value="*">全部目录</option>' + dirs.map(dir => '<option value="' + escapeText(dir) + '">' + escapeText(dir || '根目录') + '</option>').join('');
  dirSelect.value = chosen;

  const query = state.query.trim().toLocaleLowerCase('zh-CN');
  const matches = files.filter(file => (chosen === '*' || directory(file) === chosen) &&
    (state.kind === 'all' || fileKind(file) === state.kind) &&
    [file.name, file.key].some(value => String(value || '').toLocaleLowerCase('zh-CN').includes(query)));
  matches.sort((a, b) => {
    if (state.sort === 'name') return collator.compare(a.name, b.name);
    if (state.sort === 'size') return b.size - a.size || collator.compare(a.name, b.name);
    return (Date.parse(b.modified) || 0) - (Date.parse(a.modified) || 0) || collator.compare(a.name, b.name);
  });
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  state.page = Math.max(1, Math.min(state.page, pages));
  const result = host.querySelector('[data-v-results]');
  if (matches.length) {
    const visible = matches.slice((state.page - 1) * pageSize, state.page * pageSize);
    result.innerHTML = '<div class="table-wrap"><table class="file-table"><thead><tr><th>文件名称</th><th>类型</th><th>大小</th><th>更新时间</th><th aria-label="文件操作"></th></tr></thead><tbody></tbody></table></div>';
    result.querySelector('tbody').append(ctx.rows(visible));
  } else if (ctx.backend === 'loading') {
    result.innerHTML = emptyState('folder', '正在读取文件…', '');
  } else if (useDrives) {
    result.innerHTML = emptyState('cloud', '使用网盘共享团队文件', '打开组织的共享文件夹，即可按网盘授权预览、上传或下载。', button('drives','打开团队网盘','cloud',true));
  } else if (ctx.loadError) {
    result.innerHTML = emptyState('cloud', '文件列表暂时不可用', escapeText(ctx.loadError), button('refresh', '重新连接', 'refresh'));
  } else if (!files.length) {
    result.innerHTML = emptyState('folder', '还没有文件', '选择设备中的素材，上传后即可在这里管理。', button('upload', '选择文件', 'upload', true));
  } else {
    result.innerHTML = emptyState('search', '没有找到匹配的文件', '试试其他关键词，或调整筛选条件。', button('reset-filters', '清除筛选'));
  }
  const paging = host.querySelector('[data-v-paging]');
  paging.hidden = useDrives || ctx.backend === 'loading' || Boolean(ctx.loadError);
  paging.innerHTML = '<span>共 ' + matches.length + ' 个文件</span>' + (pages > 1
    ? '<div><button type="button" data-v-action="prev" ' + (state.page === 1 ? 'disabled' : '') + '>上一页</button><span>' + state.page + ' / ' + pages + '</span><button type="button" data-v-action="next" ' + (state.page === pages ? 'disabled' : '') + '>下一页</button></div>'
    : '');
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function transferRow(job, index, ctx) {
  const status = Object.hasOwn(statuses, job.status) ? job.status : 'waiting';
  const progress = Math.round(Math.max(0, Math.min(100, Number(job.progress) || 0)));
  const date = new Date(job.date);
  const time = Number.isFinite(date.getTime()) ? ' · ' + dateFormatter.format(date) : '';
  const action = (status === 'active' && job.backend !== 'browser') || status === 'waiting' ? ['cancel', '取消'] :
    ((status === 'failed' || status === 'cancelled') && job.canRetry ? ['retry', '重试'] : null);
  return '<li class="v-job" data-job-row="' + index + '"><span class="v-job-icon">' + icon('file') + '</span><div class="v-job-info"><strong>' + escapeText(job.name) + '</strong>' +
    '<small>' + escapeText(ctx.formatSize(job.size)) + escapeText(time) + '</small>' +
    (status === 'active' ? '<progress value="' + progress + '" max="100" aria-label="上传进度">' + progress + '%</progress>' : '') +
    (status === 'failed' && job.error ? '<p>' + escapeText(job.error) + '</p>' : '') +
    '</div><div class="v-job-right"><span class="v-job-status v-status-' + status + '">' + statuses[status] + (status === 'active' ? ' ' + progress + '%' : '') + '</span>' +
    (action ? '<button type="button" class="text-button" data-job-index="' + index + '" data-job-action="' + action[0] + '">' + action[1] + '</button>' : '') + '</div></li>';
}

function updateTransfers(host, state) {
  const { ctx } = state;
  const renderKey = ctx.backend+JSON.stringify(ctx.jobs.map(job => [job.id, job.status, job.error, job.canRetry, job.date]));
  if (renderKey === state.jobsKey && host.querySelector('.v-transfers')) {
    for (const row of host.querySelectorAll('[data-job-row]')) {
      const job = ctx.jobs[Number(row.dataset.jobRow)];
      if (job.status !== 'active') continue;
      const progress = Math.round(Math.max(0, Math.min(100, Number(job.progress) || 0)));
      row.querySelector('progress').value = progress;
      row.querySelector('.v-job-status').textContent = statuses.active + ' ' + progress + '%';
    }
    return;
  }
  state.jobsKey = renderKey;
  host.innerHTML = heading('传输记录', ctx.backend==='unconfigured'?button('drives','打开团队网盘','cloud'):button('upload', '上传文件', 'upload', true)) +
    '<section class="panel v-transfers"><div class="v-section-title">' + icon('transfer') + '<h2>本机上传记录</h2><span>' + ctx.jobs.length + ' 条</span></div>' +
    (ctx.jobs.length ? '<ul class="v-jobs">' + ctx.jobs.map((job, i) => transferRow(job, i, ctx)).join('') + '</ul>'
      : emptyState('transfer', '暂无传输记录', ctx.backend==='unconfigured'?'网盘文件的传输进度可在对应网盘中查看。':'上传文件后，可以在这里查看进度和结果。')) + '</section>';
}

function initSettings(host) {
  host.innerHTML = heading('存储设置') + '<div class="v-settings-grid"><section class="panel v-setting">' +
    '<div class="v-section-title">' + icon('database') + '<h2>存储连接</h2></div><div class="v-setting-body" data-v-connection></div></section>' +
    '<section class="panel v-setting"><div class="v-section-title">' + icon('folder') + '<h2>上传目录</h2></div>' +
    '<form class="v-setting-body" data-v-folder-form><label for="v-folder">默认上传目录</label><input type="text" id="v-folder" placeholder="例如 美术/角色" autocomplete="off" spellcheck="false"><p>在此设备上生效。留空时上传到根目录。</p>' +
    '<div class="v-save-row"><button type="submit" class="secondary-button">保存目录</button><span data-v-notice role="status"></span></div></form></section>' +
    '<section class="panel v-setting v-cloud-guide"><div class="v-section-title">' + icon('cloud') + '<h2>腾讯云 COS 配置</h2></div>' +
    '<div class="v-setting-body" data-cos-config></div></section></div>';
}

function updateSettings(host, state) {
  const { ctx } = state;
  const error = ctx.loadError || ctx.backend === 'offline';
  const loading = ctx.backend === 'loading';
  const useDrives=ctx.backend==='unconfigured';
  const status = error ? '连接失败' : loading ? '正在读取' : useDrives ? '可使用网盘' : clouds.has(ctx.backend) ? '云端已连接' : '本地模式';
  const localDescription = ctx.backend === 'browser' ? '文件保存在当前浏览器，清理站点数据会移除已存素材。' : '文件保存在工作台所在的设备中。';
  host.querySelector('[data-v-connection]').innerHTML = '<div class="v-connection-line"><strong>' + escapeText(ctx.provider) + '</strong><span class="v-pill">' + status + '</span></div>' +
    '<p>' + (error ? escapeText(ctx.loadError || '未能读取存储服务，请检查服务端配置。') : loading ? '正在读取文件列表。' : useDrives ? '此组织尚未连接对象存储，可通过团队网盘共享文件。' : clouds.has(ctx.backend) ? '文件库显示当前连接的存储桶中的素材。' : localDescription) + '</p>' +
    (ctx.canUseDrives?button('drives','团队网盘','cloud'):'') +
    '<button type="button" class="secondary-button" data-v-action="check"' + (state.checking ? ' disabled' : '') + '>' + icon('refresh') + (state.checking ? '正在检查…' : '检查连接') + '</button>' +
    '<small class="v-check-result" role="status">' + escapeText(state.checkResult) + '</small>';
  const input = host.querySelector('#v-folder');
  if (!state.editingFolder) input.value = ctx.defaults || '';
  mountCosForm(host.querySelector('[data-cos-config]'), () => state.ctx.refresh());
}

function validateFolder(value) {
  if (value.split('/').some(part => part === '..' || part === '.') || /[\\\u0000-\u001f\u007f]/.test(value)) return '请使用 / 分隔目录，并移除独立的 . 或 .. 路径段。';
  if (new TextEncoder().encode(value).length >= 1024) return '目录路径过长，请缩短后重试。';
  return '';
}

export function renderView(view, host, ctx) {
  let state = views.get(host);
  if (!state) {
    state = {};
    views.set(host, state);
    host.addEventListener('click', async event => {
      const target = event.target.closest('button');
      if (!target || !host.contains(target) || target.disabled) return;
      const current = state.ctx;
      if (target.dataset.jobAction) {
        const job = current.jobs[Number(target.dataset.jobIndex)];
        if (job) (target.dataset.jobAction === 'retry' ? current.retryJob : current.confirmCancel)(job.id);
        return;
      }
      switch (target.dataset.vAction) {
        case 'drives': current.go('drives'); break;
        case 'upload': current.openUpload(); break;
        case 'refresh': await current.refresh(); break;
        case 'check':
          state.checking = true;
          state.checkResult = '';
          updateSettings(host, state);
          try {
            await current.refresh();
            state.checkResult = state.ctx.loadError || state.ctx.backend === 'offline' ? '请检查连接配置。' :
              clouds.has(state.ctx.backend) ? '已读取云端文件列表。' : state.ctx.backend==='unconfigured' ? '尚未配置对象存储，可使用团队网盘。' : '当前使用本地存储。';
          } catch (error) {
            state.checkResult = error.message || '无法读取存储服务。';
          } finally {
            state.checking = false;
            if (state.view === 'settings') updateSettings(host, state);
          }
          break;
        case 'next': state.page++; updateLibrary(host, state); break;
        case 'prev': state.page--; updateLibrary(host, state); break;
        case 'reset-filters':
          Object.assign(state, { query: '', kind: 'all', dir: '*', page: 1 });
          initLibrary(host, state);
          updateLibrary(host, state);
          break;
      }
    });
    host.addEventListener('input', event => {
      if (event.target.id === 'v-folder') {
        state.editingFolder = true;
        host.querySelector('[data-v-notice]').textContent = '';
      }
    });
    host.addEventListener('submit', async event => {
      if (!event.target.matches('[data-v-folder-form]')) return;
      event.preventDefault();
      const input = host.querySelector('#v-folder');
      const notice = host.querySelector('[data-v-notice]');
      const value = input.value.trim().replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
      const error = validateFolder(value);
      if (error) {
        notice.textContent = error;
        input.focus();
        return;
      }
      try {
        await state.ctx.saveFolder(value);
        state.editingFolder = false;
        input.value = value;
        notice.textContent = '已保存';
      } catch (error) {
        notice.textContent = error.message || '未能保存目录。';
      }
    });
  }
  const changed = state.view !== view || !host.firstElementChild;
  state.ctx = ctx;
  state.view = view;
  if (changed) state.editingFolder = false;
  if (view === 'library') {
    if (changed) initLibrary(host, state);
    updateLibrary(host, state);
  } else if (view === 'transfers') {
    updateTransfers(host, state);
  } else if (view === 'settings') {
    if (changed) initSettings(host);
    updateSettings(host, state);
  }
}
