import { parseRequestJSON } from './input.mjs';
import { storage } from './storage.mjs';

const settingEncoder = new TextEncoder();
const cosSettingName = 'cos';
const configPayloadLimit = 16 * 1024;
const recordPayloadLimit = 64 * 1024;
const cosTestTimeoutMs = 12000;

export class SettingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function settingPath(name) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new SettingError(400, '配置类型无效。');
  return 'configuration/v1/' + name;
}

// readSetting/writeSetting are used for the global identity directory and sessions.
// Business connections receive an explicit organization from the authenticated portal.
export function connectionOrg(env) {
  const id = env.QIWU_ORG_ID;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new SettingError(403, '请先选择组织。');
  }
  return id;
}

function legacyOrg(env) {
  return connectionOrg(env) === 'legacy' && env.QIWU_LEGACY_ORG === true;
}

function connectionPath(env, name) {
  const oldPath = settingPath(name);
  if (legacyOrg(env)) return oldPath;
  return 'organizations/' + connectionOrg(env) + '/' + oldPath;
}

function settingStore(env) {
  if (!env.SETTINGS?.get || !env.SETTINGS?.put) throw new SettingError(503, '服务端配置存储尚未就绪。');
  return env.SETTINGS;
}

export async function settingKey(env) {
  try {
    const bytes = Uint8Array.from(atob(env.QIWU_CONFIG_KEY), c => c.charCodeAt(0));
    if (bytes.byteLength !== 32) throw new Error();
    return await crypto.subtle.importKey('raw', bytes, {name:'AES-GCM'}, false, ['encrypt','decrypt']);
  } catch {
    throw new SettingError(503, '服务端配置加密密钥尚未就绪。');
  }
}

function recordAlgorithm(path, iv) {
  // Binding the record path prevents ciphertext from being moved between settings.
  return {name:'AES-GCM', iv, additionalData:settingEncoder.encode(path), tagLength:128};
}

function checkRevision(revision) {
  if (revision !== null && (typeof revision !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(revision))) {
    throw new SettingError(400, '配置版本无效，请刷新设置页后重试。');
  }
}

export async function readSetting(env, name) {
  return readPath(env, settingPath(name));
}

export async function readConnection(env, name) {
  return readPath(env, connectionPath(env, name));
}

async function readPath(env, path) {
  const bucket = settingStore(env);
  try {
    const item = await bucket.get(path);
    if (!item) return {value:null, revision:null};
    if (item.size > recordPayloadLimit + 29) throw new Error();
    const packed = new Uint8Array(await new Response(item.body).arrayBuffer());
    if (packed.length < 29 || packed.length > recordPayloadLimit + 29 || packed[0] !== 1) throw new Error();
    const plaintext = await crypto.subtle.decrypt(
      recordAlgorithm(path, packed.subarray(1,13)), await settingKey(env), packed.subarray(13)
    );
    return {value:JSON.parse(new TextDecoder().decode(plaintext)), revision:item.etag};
  } catch (error) {
    if (error instanceof SettingError) throw error;
    throw new SettingError(503, '无法读取已保存的连接配置，请检查配置存储与加密密钥。');
  }
}

export async function writeSetting(env, name, value, revision) {
  return writePath(env, settingPath(name), value, revision);
}

export async function writeConnection(env, name, value, revision) {
  return writePath(env, connectionPath(env, name), value, revision);
}

// Only for immutable records that have already been unlinked from their parent.
export async function discardConnections(env,names) {
  if(names.length)await settingStore(env).delete(names.map(name=>connectionPath(env,name)));
}

async function writePath(env, path, value, revision) {
  const bucket = settingStore(env);
  checkRevision(revision);
  const plaintext = settingEncoder.encode(JSON.stringify(value));
  if (plaintext.length > recordPayloadLimit) throw new SettingError(413, '配置内容过大。');
  const key = await settingKey(env);
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(recordAlgorithm(path, iv), key, plaintext);
    // Format version, random 96-bit nonce, then ciphertext and GCM tag.
    const packed = new Uint8Array(13 + encrypted.byteLength);
    packed[0] = 1;
    packed.set(iv, 1);
    packed.set(new Uint8Array(encrypted), 13);
    const onlyIf = new Headers(revision === null ? {'If-None-Match':'*'} : {'If-Match':'"'+revision+'"'});
    const result = await bucket.put(path, packed, {onlyIf});
    if (!result) throw new SettingError(409, '配置已被更新，请刷新设置页后重新确认。');
    return result.etag;
  } catch (error) {
    if (error instanceof SettingError) throw error;
    throw new SettingError(503, '配置保存未获确认，请刷新设置页检查当前连接。');
  }
}

export function isConfigAdmin(request, env) {
  return Boolean(request.headers.get('oai-authenticated-user-id') && env.QIWU_SESSION_IS_ADMIN === true);
}

function cosEnvironment(values) {
  return {
    COS_BUCKET:values.bucket, COS_REGION:values.region,
    COS_SECRET_ID:values.secretId, COS_SECRET_KEY:values.secretKey,
    COS_SESSION_TOKEN:values.sessionToken || ''
  };
}

export async function effectiveStorageEnv(env) {
  const inherited = legacyOrg(env) ? env : {QIWU_ORG_ID:connectionOrg(env)};
  if (!env.SETTINGS) return inherited;
  const {value} = await readConnection(env, cosSettingName);
  return value ? {...inherited, ...cosEnvironment(value)} : inherited;
}

function cosSummary(request, env, record) {
  const native = legacyOrg(env) ? env : {};
  const nativeReady = Boolean(native.COS_BUCKET && native.COS_REGION && native.COS_SECRET_ID && native.COS_SECRET_KEY);
  const hasNativeConfig = Boolean(native.COS_BUCKET || native.COS_REGION || native.COS_SECRET_ID || native.COS_SECRET_KEY);
  const fallbackSource = hasNativeConfig ? 'environment' : 'none';
  return {
    canManage:isConfigAdmin(request,env),
    configured:Boolean(record.value || nativeReady),
    bucket:record.value?.bucket || native.COS_BUCKET || '',
    region:record.value?.region || native.COS_REGION || '',
    revision:record.revision,
    source:record.value ? 'saved' : fallbackSource
  };
}

async function cosForm(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new SettingError(415, '请以 JSON 提交连接配置。');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > configPayloadLimit)) {
    throw new SettingError(413, '配置内容过大。');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SettingError(400, '请填写连接信息。');
  const bytes = new Uint8Array(configPayloadLimit);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (length + part.value.byteLength > bytes.byteLength) {
        void reader.cancel().catch(() => {});
        throw new SettingError(413, '配置内容过大。');
      }
      bytes.set(part.value, length);
      length += part.value.byteLength;
    }
    const body = parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch (error) {
    if (error instanceof SettingError) throw error;
    throw new SettingError(400, '无法读取配置内容，请重新填写。');
  } finally {
    reader.releaseLock();
  }
}

function cosValues(body) {
  const text = v => typeof v === 'string' ? v.trim() : '';
  const bucket = text(body.bucket), region = text(body.region);
  if (bucket.length > 63 || !/^[a-z0-9][a-z0-9-]*-[0-9]+$/.test(bucket)) {
    throw new SettingError(400, '请填写包含 APPID 后缀的完整存储桶名称。');
  }
  if (region.length > 63 || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) {
    throw new SettingError(400, '请填写地域代码，例如 ap-beijing。');
  }
  const secretId = text(body.secretId), secretKey = text(body.secretKey);
  const sessionToken = text(body.sessionToken);
  if (!/^[A-Za-z0-9]{1,256}$/.test(secretId) || !/^[\x21-\x7e]{1,512}$/.test(secretKey)) {
    throw new SettingError(400, '请重新填写完整的 SecretId 和 SecretKey。');
  }
  if ((body.sessionToken != null && typeof body.sessionToken !== 'string') ||
      (sessionToken && !/^[\x21-\x7e]{1,12288}$/.test(sessionToken))) {
    throw new SettingError(400, '临时凭据的安全令牌格式无效。');
  }
  return {bucket,region,secretId,secretKey,sessionToken};
}

async function testCosAccess(request, values) {
  const abort = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new SettingError(504, '腾讯云连接测试超时，请稍后重试。'));
    }, cosTestTimeoutMs);
  });
  try {
    const list = new Request(new URL('/api/files', request.url), {signal:abort.signal});
    const result = await Promise.race([storage(list, cosEnvironment(values)), deadline]);
    await result.body?.cancel();
    if (result.ok) return;
    if (result.status === 401 || result.status === 403) {
      throw new SettingError(422, '腾讯云拒绝读取文件列表，请核对桶名、地域、凭据及 cos:GetBucket 权限。');
    }
    throw new SettingError(502, '未能读取腾讯云文件列表，请检查桶名、地域和连接后重试。');
  } finally {
    clearTimeout(timer);
  }
}

function settingResponse(value, status = 200) {
  return Response.json(value,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
}

export async function configCOS(request, env) {
  try {
    connectionOrg(env);
    if (!request.headers.get('oai-authenticated-user-id')?.trim()) throw new SettingError(401,'请先登录工作台。');
    const url = new URL(request.url);
    const base = url.pathname === '/api/config/cos';
    const test = url.pathname === '/api/config/cos/test';
    if (!base && !test) throw new SettingError(404,'配置接口不存在。');
    if (base && request.method === 'GET') {
      const record = env.SETTINGS ? await readConnection(env,cosSettingName) : {value:null,revision:null};
      return settingResponse(cosSummary(request,env,record));
    }
    if (!(base && request.method === 'PUT' || test && request.method === 'POST')) {
      throw new SettingError(405,'此配置接口不支持该操作。');
    }
    if (!isConfigAdmin(request,env)) throw new SettingError(403,'仅工作台管理员可以配置连接。');
    if (request.headers.get('origin') !== url.origin) throw new SettingError(403,'请在当前工作台内配置连接。');
    settingStore(env);
    await settingKey(env);
    const form = await cosForm(request);
    const values = cosValues(form);
    if (base) checkRevision(form.revision);
    await testCosAccess(request,values);
    if (test) return settingResponse({ok:true});
    const revision = await writeConnection(env,cosSettingName,values,form.revision);
    return settingResponse(cosSummary(request,env,{value:values,revision}));
  } catch (error) {
    if (error instanceof SettingError) return settingResponse({error:error.message},error.status);
    return settingResponse({error:'连接配置操作未完成，请重试。'},503);
  }
}

