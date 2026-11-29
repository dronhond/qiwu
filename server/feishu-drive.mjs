import { connectionOrg, settingKey, SettingError } from './configuration.mjs';
import { ApiError, jsonBody } from './storage.mjs';
import { feishuMember } from './feishu-auth.mjs';

const driveEncoder = new TextEncoder();
const driveTokenPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const drivePaths = new Map(Object.entries({
  folder: 'drive/folder', docx: 'docx', doc: 'docs', sheet: 'sheets',
  bitable: 'base', file: 'file', slides: 'slides', mindnote: 'mindnotes'
}));
const driveResponseHeaders = {
  'Cache-Control':'private, no-store', 'Vary':'Cookie, X-Qiwu-Organization',
  'X-Content-Type-Options':'nosniff'
};

function driveContext(env, request, member) {
  const actor = request.headers.get('oai-authenticated-user-id');
  if (!actor || !member.openId || !member.bindingId || !member.appId) {
    throw new SettingError(403, '请重新连接飞书账号。');
  }
  if (!driveTokenPattern.test(member.rootToken || '')) throw new SettingError(409, '请配置组织的飞书文件夹。');
  const origin = new URL(member.folderUrl);
  if (origin.protocol !== 'https:' || !/(^|\.)feishu\.cn$/.test(origin.hostname) || origin.port || origin.username || origin.password) {
    throw new SettingError(409, '请检查组织的飞书文件夹地址。');
  }
  return {
    member, origin:origin.origin, signal:AbortSignal.timeout(15000),
    scope:[connectionOrg(env), actor, member.openId, member.appId, member.bindingId, member.rootToken],
    key:settingKey(env)
  };
}

function driveRefAlgorithm(ctx, purpose, iv) {
  const data = JSON.stringify(['qiwu.feishu.drive.v1', purpose, ...ctx.scope]);
  return {name:'AES-GCM', iv, additionalData:driveEncoder.encode(data)};
}

async function driveSeal(ctx, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = driveEncoder.encode(JSON.stringify({until:Date.now() + 4*60*60*1000, value}));
  const cipher = await crypto.subtle.encrypt(driveRefAlgorithm(ctx, purpose, iv), await ctx.key, payload);
  const bytes = new Uint8Array(12 + cipher.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(cipher), 12);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function driveUnseal(ctx, purpose, ref) {
  const key = await ctx.key;
  try {
    if (typeof ref !== 'string' || ref.length > 16384 || !/^[\w-]+$/.test(ref)) throw new Error();
    const bytes = Uint8Array.from(atob(ref.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt(driveRefAlgorithm(ctx, purpose, bytes.slice(0, 12)), key, bytes.slice(12));
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (payload.until <= Date.now()) throw new Error();
    return payload.value;
  } catch {
    throw new SettingError(409, '飞书目录引用已失效，请从团队根目录重新打开。');
  }
}

async function driveApi(ctx, path, body) {
  let response, result;
  try {
    response = await fetch('https://open.feishu.cn/open-apis/' + path, {
      method:body ? 'POST' : 'GET', redirect:'error', signal:ctx.signal,
      headers:{Authorization:'Bearer ' + ctx.member.accessToken, ...(body ? {'Content-Type':'application/json; charset=utf-8'} : {})},
      body:body ? JSON.stringify(body) : undefined
    });
    result = await response.json();
  } catch {
    throw new SettingError(502, body ? '未收到飞书的创建结果，请先刷新目录确认。' : '飞书云空间暂时无法连接，请稍后刷新。');
  }
  if (response.ok && result?.code === 0 && result.data) return result.data;
  const code = result?.code;
  if (code === 99991401) {
    throw new SettingError(403, '飞书应用的 IP 白名单已拦截栖物服务器，请联系组织管理员检查出口 IP。');
  }
  if (response.status === 429 || [99991400,1061045,1770036].includes(code)) {
    throw new SettingError(429, '飞书当前请求较多，请稍后重试。');
  }
  if (response.status === 401 || [1061005,99991663,99991664,99991668,99991671,99991677].includes(code)) {
    throw new SettingError(403, '飞书登录授权已失效，请重新授权。');
  }
  if (response.status === 403 || [1061004,1770032,1770040,99991672,99991679].includes(code)) {
    throw new SettingError(403, '飞书未授予此操作权限，请检查目录共享权限与应用权限。');
  }
  if (response.status === 404 || [1061003,1061007,1770002,1770003,1770039].includes(code)) {
    throw new SettingError(404, '飞书文件夹已移除或当前账号无法访问。');
  }
  if ([1062507,1770037].includes(code)) throw new SettingError(409, '飞书文件夹已满，请选择其他目录。');
  if (response.status === 400) throw new SettingError(400, '飞书未接受本次请求，请刷新目录后重试。');
  throw new SettingError(502, body ? '飞书未能确认创建结果，请先刷新目录。' : '飞书暂时无法读取此目录。');
}

async function driveListPage(ctx, parent, pageToken) {
  const params = new URLSearchParams({folder_token:parent, page_size:'100', order_by:'CreatedTime', direction:'DESC'});
  if (pageToken) params.set('page_token', pageToken);
  const data = await driveApi(ctx, 'drive/v1/files?' + params);
  if (!Array.isArray(data.files) || (data.has_more && !data.next_page_token)) {
    throw new SettingError(502, '飞书目录响应不完整，请稍后刷新。');
  }
  const files = data.files.filter(file => file?.parent_token === parent && drivePaths.has(file.type) &&
    !file.shortcut_info?.target_token && typeof file.token === 'string' && driveTokenPattern.test(file.token));
  return {files, next:data.has_more ? data.next_page_token : null};
}

async function driveFolder(ctx, ref) {
  let parent = ctx.member.rootToken;
  const path = ref == null ? [] : await driveUnseal(ctx, 'folder', ref);
  // Feishu users can move entire subtrees in the native editor. Verify every edge
  // against the provider before using an otherwise valid navigation reference.
  for (const [child, pageHint] of path) {
    const page = await driveListPage(ctx, parent, pageHint);
    if (!page.files.some(f => f.type === 'folder' && f.token === child)) {
      throw new SettingError(409, '飞书目录位置已变化，请从团队根目录重新打开。');
    }
    parent = child;
  }
  return {parent, path};
}

async function driveItem(ctx, file, path, pageHint) {
  const {type,name,token} = file;
  const resourcePath = '/' + drivePaths.get(type) + '/' + token;
  let origin = ctx.origin;
  // A shared resource may have a different tenant host from the organization folder.
  // Accept only Feishu's exact resource location, discarding all query and fragment data.
  const provider = typeof file.url === 'string' && file.url.match(/^(https:\/\/[a-z0-9-]+\.feishu\.cn)(\/[^?#]*)(?:[?#].*)?$/i);
  if (provider && provider[2] === resourcePath) origin = provider[1].toLowerCase();
  const url = origin + resourcePath;
  const ref = type === 'folder' ? await driveSeal(ctx, 'folder', [...path, [token,pageHint]]) : type + ':' + token;
  return {type, name, ref, url};
}

async function driveList(ctx, params) {
  const {parent,path} = await driveFolder(ctx, params.get('folder'));
  let pageHint = null;
  if (params.has('cursor')) {
    const cursor = await driveUnseal(ctx, 'page', params.get('cursor'));
    if (cursor.parent !== parent) throw new SettingError(409, '分页位置与当前目录不符，请刷新目录。');
    pageHint = cursor.token;
  }
  const {files,next} = await driveListPage(ctx,parent,pageHint);
  const items = await Promise.all(files.map(file => driveItem(ctx,file,path,pageHint)));
  const nextCursor = next ? await driveSeal(ctx, 'page', {parent,token:next}) : null;
  return {items,nextCursor};
}

async function driveCreate(ctx, body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const type = body?.type;
  if (type !== 'folder' && type !== 'docx') throw new SettingError(400, '请选择新建文档或文件夹。');
  if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new SettingError(400, '请输入有效的名称。');
  if (type === 'folder' && driveEncoder.encode(name).length > 256) throw new SettingError(400, '文件夹名称最多 256 个 UTF-8 字节。');
  if (type === 'docx' && Array.from(name).length > 800) throw new SettingError(400, '文档标题最多 800 个字符。');
  const {parent,path} = await driveFolder(ctx, body.folder);
  const result = type === 'folder'
    ? await driveApi(ctx, 'drive/v1/files/create_folder', {folder_token:parent, name})
    : await driveApi(ctx, 'docx/v1/documents', {folder_token:parent, title:name});
  const token = type === 'folder' ? result.token : result.document?.document_id;
  if (typeof token !== 'string' || !driveTokenPattern.test(token)) throw new SettingError(502, '飞书未返回新建项目的位置，请刷新目录。');
  return {item:await driveItem(ctx,{type,name,token,url:result.url},path,null)};
}

export async function feishuDriveRoutes(request, env, suffix, memberResolver = feishuMember) {
  const respond = (payload,status) => Response.json(payload,{status,headers:driveResponseHeaders});
  try {
    if (suffix !== '/files' && suffix !== '/create') return respond({error:'未找到飞书云空间接口。'},404);
    if (request.method !== (suffix === '/files' ? 'GET' : 'POST')) return respond({error:'请求方式无效。'},405);
    const member = await memberResolver(request,env);
    const ctx = driveContext(env, request, member);
    await ctx.key;
    if (suffix === '/files') return respond(await driveList(ctx,new URL(request.url).searchParams),200);
    return respond(await driveCreate(ctx,await jsonBody(request,24*1024)),201);
  } catch (error) {
    if (error instanceof SettingError || error instanceof ApiError) return respond({error:error.message},error.status);
    return respond({error:'飞书云空间暂时不可用。'},503);
  }
}
