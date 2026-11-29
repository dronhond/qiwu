import { orgFetch } from './org-context.js';
// The site signs individual operations. Only the bound COS origin receives file contents.
const networkMessage = '连接腾讯云 COS 失败。请检查网络，并在桶的跨域设置中允许当前工作台来源、GET、PUT 和上传请求头。';

async function sign(target, origin, operation, key, details, signal) {
  let response;
  try {
    response = await orgFetch('./api/cos/sign', {
      method: 'POST', signal, cache: 'no-store', redirect: 'error',
      headers: {'Content-Type':'application/json', 'X-Qiwu-Storage-Target':target},
      body: JSON.stringify({operation, key, ...details})
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error('无法连接栖物签名服务，请检查工作台连接后重试。');
  }
  const ticket = await response.json().catch(() => null);
  if (!response.ok) throw Error(ticket?.error || '获取 COS 访问授权失败，请检查连接后重试。');
  const invalid = 'COS 授权响应无效。请刷新工作台并检查存储连接。';
  let url;
  try {url = new URL(ticket?.url);} catch {throw Error(invalid);}
  const expectedMethod = ['upload', 'part'].includes(operation) ? 'PUT' : 'GET';
  const expires = Date.parse(ticket?.expiresAt);
  if (!url || url.protocol !== 'https:' || url.origin !== origin || url.username || url.password || url.hash ||
      !Number.isFinite(expires) || expires <= Date.now() || ticket.method !== expectedMethod) throw Error(invalid);
  const headers = new Headers(ticket.headers);
  for (const name of headers.keys()) {
    if (!['content-type', 'x-cos-forbid-overwrite'].includes(name) || expectedMethod !== 'PUT') throw Error(invalid);
  }
  if (operation === 'upload' && headers.get('x-cos-forbid-overwrite') !== 'true') throw Error(invalid);
  return {url:url.href, headers, expires};
}

function cosError(status) {
  let message;
  if (status === 403 || status === 401) message = 'COS 拒绝了文件请求，请检查密钥和桶的读写权限。';
  else if (status === 409 || status === 412) message = '存在同名文件，请更改文件名或目标目录后上传。';
  else if (status === 404) message = 'COS 未找到文件或分块上传任务，请刷新后重试。';
  else message = 'COS 文件请求失败（HTTP ' + status + '）。请检查文件库后重试。';
  return Object.assign(Error(message), {status});
}

async function useTicket(target, origin, operation, key, details, signal, send) {
  for (let attempt=0; ; attempt++) {
    const ticket = await sign(target, origin, operation, key, details, signal);
    try { return await send(ticket); }
    catch (error) {
      if (attempt || signal?.aborted || ![401,403].includes(error.status)) throw error;
    }
  }
}

function put(ticket, file, signal, onProgress, needEtag) {
  return new Promise((resolve,reject) => {
    if (signal?.aborted) {reject(new DOMException('已取消上传。','AbortError'));return;}
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', ticket.url);
    xhr.timeout = 15 * 60 * 1000;
    for (const [name,value] of ticket.headers) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(needEtag ? xhr.getResponseHeader('ETag') : undefined);
      else reject(cosError(xhr.status));
    };
    xhr.onerror = () => reject(Error(networkMessage));
    xhr.ontimeout = () => reject(Error('连接 COS 超时，请检查文件库并重试。'));
    xhr.onabort = () => reject(new DOMException('已取消上传。','AbortError'));
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, {once:true});
    xhr.send(file);
  });
}

export const cosDirect = {
  upload(target, origin, key, file, part, signal, onProgress) {
    const operation = part ? 'part' : 'upload';
    const details = {size:file.size, ...(part || {contentType:file.type || 'application/octet-stream'})};
    return useTicket(target,origin,operation,key,details,signal,ticket => put(ticket,file,signal,onProgress,Boolean(part)));
  },
  preview(target, origin, key, signal) {
    return useTicket(target,origin,'preview',key,{},signal,async ticket => {
      try {
        const response = await fetch(ticket.url,{signal,credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
        if (!response.ok) throw cosError(response.status);
        return await response.blob();
      } catch (error) {
        if (error.name==='AbortError' || error.status) throw error;
        throw Error(networkMessage);
      }
    });
  },
  download(target, origin, key, signal) {
    return sign(target,origin,'download',key,{},signal);
  }
};
