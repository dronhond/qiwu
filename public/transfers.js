import { device } from './browser-store.js';
import { bindOrgXhr } from './org-context.js';
import { cosDirect } from './cos-direct.js';

const HISTORY_KEY = 'qiwu.transfer-history.v1';
const MIB = 1024 * 1024;
const SINGLE_LIMIT = 95 * MIB;
const PART_SIZE = 16 * MIB;
const BACKENDS = ['browser', 'local', 'r2', 's3', 'cos'];
const FINISHED = ['done', 'failed', 'cancelled'];

function previousJobs(historyKey) {
  try {
    const entries = JSON.parse(localStorage.getItem(historyKey) || '[]');
    if (!Array.isArray(entries)) return [];
    return entries.slice(0, 80).filter(job => job && typeof job.id === 'string' &&
      typeof job.name === 'string' && BACKENDS.includes(job.backend)).map(job => {
      if (!FINISHED.includes(job.status)) {
        job.status = 'failed';
        job.error = '页面已关闭，传输中断。请检查文件库后重新选择文件。';
      }
      return { ...job, canRetry: false };
    });
  } catch {
    return [];
  }
}

function apiUrl(path, params) {
  return './api/' + path + '?' + new URLSearchParams(params);
}

function request(method, url, { target, body = null, type, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消上传。', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open(method, url);
    bindOrgXhr(xhr);
    xhr.timeout = 15 * 60 * 1000;
    xhr.setRequestHeader('X-Qiwu-Storage-Target', target);
    if (type) xhr.setRequestHeader('Content-Type', type);
    if (onProgress) xhr.upload.onprogress = e => onProgress(e.loaded);
    xhr.onload = () => {
      let json;
      try { json = JSON.parse(xhr.responseText); } catch { /* Empty or non-JSON response */ }
      if (xhr.status >= 200 && xhr.status < 300 && (json || xhr.status === 204)) resolve(json);
      else reject(Error(json?.error || (xhr.status === 401 || xhr.status === 403
        ? '无法访问存储。请检查登录状态及存储权限。'
        : '上传接口未确认请求（HTTP ' + xhr.status + '），请检查文件库后重试。')));
    };
    xhr.onerror = () => reject(Error('连接中断，请检查网络和文件库后重试。'));
    xhr.ontimeout = () => reject(Error('传输超时，请检查文件库后重试。'));
    xhr.onabort = () => reject(new DOMException('已取消上传。', 'AbortError'));
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(body);
  });
}

async function uploadParts(key, file, target, origin, signal, report) {
  // Finish allocation even after cancellation so an allocated upload ID can be released.
  const init = await request('POST', apiUrl('multipart', { key }), {
    target, type: file.type || 'application/octet-stream'
  });
  if (!init?.uploadId) throw Error('未获取分块上传标识，请重新上传。');
  const session = { key, uploadId: init.uploadId };
  const url = apiUrl('multipart', session);
  const parts = [];
  try {
    for (let offset = 0; offset < file.size; offset += PART_SIZE) {
      const number = parts.length + 1;
      const bytes = file.slice(offset, Math.min(offset + PART_SIZE, file.size));
      const etag = await cosDirect.upload(target, origin, key, bytes, {uploadId:init.uploadId, partNumber:number},
        signal, loaded => report(offset + Math.min(bytes.size, loaded)));
      if (!etag) throw Error('无法读取 COS 分块校验值，请在桶的跨域配置中将 ETag 加入暴露的响应头，再重试。');
      parts.push({ number, etag });
      report(offset + bytes.size);
    }
    const confirmation = await request('POST', url, {
      target, body: JSON.stringify({ parts }), type: 'application/json', signal
    });
    if (!confirmation?.ok) throw Error('存储服务未确认合并，请检查文件库后重试。');
  } catch (error) {
    // COS also supports lifecycle expiry if the visitor closes their browser mid-upload.
    try { await request('DELETE', url, { target }); } catch { /* Preserve the transfer failure. */ }
    throw error;
  }
}

export function makeTransfers({ notifyChange = () => {}, onUploaded = () => {}, getBackend, getTarget, getCosOrigin, historyScope } = {}) {
  const historyKey = historyScope ? HISTORY_KEY + '.' + encodeURIComponent(historyScope) : HISTORY_KEY;
  const jobs = previousJobs(historyKey);
  const sources = new Map();
  const pending = [];
  let active;
  let running = false;

  function changed(save = true) {
    if (save) {
      try { localStorage.setItem(historyKey, JSON.stringify(jobs.slice(0, 80))); } catch { /* Storage is optional. */ }
    }
    notifyChange();
  }

  function progress(job, loaded) {
    // Reserve completion for the server acknowledgement.
    const next = Math.min(99, Math.floor(loaded / Math.max(1, job.size) * 100));
    if (next !== job.progress) {
      job.progress = next;
      changed(false);
    }
  }

  function matchesBackend(job) {
    return (!getBackend || getBackend() === job.backend) && job.target === getTarget?.();
  }

  async function upload(job) {
    if (!matchesBackend(job)) throw Error('目标存储已切换。请切回原存储后重试。');
    const { file, key } = sources.get(job.id);
    if (job.backend === 'browser') {
      await device.put({ key, name: file.name, size: file.size, type: file.type || 'application/octet-stream',
        modified: new Date().toISOString() }, file);
      return;
    }
    const signal = active.controller.signal;
    const report = loaded => progress(job, loaded);
    if (job.backend === 'cos') {
      const origin = getCosOrigin?.();
      if (!origin) throw Error('无法确认 COS 域名，请刷新工作台后重试。');
      if (file.size > SINGLE_LIMIT) await uploadParts(key, file, job.target, origin, signal, report);
      else await cosDirect.upload(job.target, origin, key, file, null, signal, report);
      return;
    }
    await request('PUT', apiUrl('object', { key }), {
      target: job.target, body: file, type: file.type || 'application/octet-stream', signal, onProgress: report
    });
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.length) {
        const job = pending.shift();
        if (job.status !== 'waiting') continue;
        active = { job, controller: new AbortController() };
        job.status = 'active';
        changed();
        try {
          await upload(job);
          job.status = 'done';
          job.progress = 100;
          sources.delete(job.id);
        } catch (error) {
          job.status = error.name === 'AbortError' ? 'cancelled' : 'failed';
          job.error = error.message || '传输失败，请检查文件后重试。';
          job.canRetry = true;
        }
        active = undefined;
        changed();
        if (job.status === 'done') {
          try { await onUploaded(job); } catch { /* Refresh is independent of a committed upload. */ }
        }
      }
    } finally {
      running = false;
    }
  }

  function add(files, folder = '', backend = getBackend?.(), target = getTarget?.()) {
    if (!BACKENDS.includes(backend)) throw Error('请选择可用的目标存储。');
    if (!target) throw Error('无法确认上传目标，请刷新文件库后重试。');
    const base = String(folder || '').replace(/^\/+|\/+$/g, '');
    const added = [];
    for (const file of files) {
      const key = base ? base + '/' + file.name : file.name;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const job = { id, name: file.name, key, size: file.size, status: 'waiting',
        progress: 0, error: '', date: new Date().toISOString(), canRetry: false, backend, target };
      const limit = backend === 'cos' ? 20 * 1024 * MIB : SINGLE_LIMIT;
      if (file.size > limit) {
        job.status = 'failed';
        job.error = '此存储的单文件上限为 ' + (backend === 'cos' ? '20 GiB。' : '95 MiB。');
      } else {
        sources.set(job.id, { file, key });
        pending.push(job);
      }
      added.push(job);
    }
    jobs.unshift(...added);
    changed();
    void drain();
    return added;
  }

  function cancel(id) {
    const job = jobs.find(item => item.id === id);
    if (job?.status === 'waiting') {
      const i = pending.indexOf(job);
      if (i >= 0) pending.splice(i, 1);
      job.status = 'cancelled';
      job.canRetry = true;
      changed();
      return true;
    }
    // An IndexedDB transaction that has already started commits atomically.
    if (active?.job.id === id && job.backend !== 'browser') {
      active.controller.abort();
      return true;
    }
    return false;
  }

  function retry(id) {
    const job = jobs.find(item => item.id === id);
    if (!job?.canRetry || !sources.has(id)) return false;
    if (!matchesBackend(job)) {
      job.error = '目标存储已切换。请切回原存储后重试。';
      changed();
      return false;
    }
    Object.assign(job, { status: 'waiting', error: '', progress: 0, canRetry: false, date: new Date().toISOString() });
    pending.push(job);
    changed();
    void drain();
    return true;
  }
  return { jobs, add, cancel, retry };
}
