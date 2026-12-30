import { parseRequestJSON } from './input.mjs';
import { readConnection, writeConnection, isConfigAdmin } from './configuration.mjs';

const repoApi = (() => {
  const vendors = {
    github: { api:'https://api.github.com', host:'github.com' },
    gitee: { api:'https://gitee.com/api/v5', host:'gitee.com' }
  };
  const editLimit = 256 * 1024;
  const jsonLimit = 2 * 1024 * 1024;
  const encoder = new TextEncoder();
  class Fault extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const reply = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  async function readJson(source, limit, fromVendor = false) {
    if (!fromVendor && source.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json') throw new Fault(415,'请使用 JSON 提交仓库信息。');
    const large = () => new Fault(fromVendor ? 413 : 400, fromVendor ? '此文件或目录过大，请到原仓库打开。' : '提交的数据超过大小限制。');
    if (Number(source.headers.get('content-length') || 0) > limit) { await source.body?.cancel(); throw large(); }
    const reader = source.body?.getReader();
    if (!reader) throw new Fault(400, '缺少请求内容。');
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.byteLength;
        if (length > limit) { await reader.cancel(); throw large(); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    const buf = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.length; }
    try {
      const text = new TextDecoder('utf-8',{fatal:true}).decode(buf);
      return fromVendor ? JSON.parse(text) : parseRequestJSON(text);
    }
    catch { throw new Fault(fromVendor ? 502 : 400, fromVendor ? '代码托管平台返回了异常响应。' : '请求格式有误。'); }
  }
  function splitSlug(input, provider) {
    if (typeof input !== 'string') throw new Fault(400, '请填写仓库地址。');
    let value = input.trim();
    if (value.startsWith('https://')) {
      let url;
      try { url = new URL(value); } catch { throw new Fault(400, '仓库地址格式有误。'); }
      if (url.host !== vendors[provider].host || url.username || url.password || url.search || url.hash) throw new Fault(400, '请使用所选平台的仓库主页地址。');
      value = url.pathname.slice(1);
    }
    value = value.replace(/\/$/, '').replace(/\.git$/, '');
    const bits = value.split('/');
    if (bits.length !== 2 || bits.some(bit => !/^[\p{L}\p{N}_.-]{1,128}$/u.test(bit) || bit === '.' || bit === '..')) {
      throw new Fault(400, '请填写「所有者/仓库名」或仓库主页地址。');
    }
    return bits;
  }
  function filePath(value, requireFile = false) {
    if (typeof value !== 'string' || value.length > 2000 || (requireFile && !value) || /[\\\u0000-\u001f\u007f]/.test(value) ||
      (value && value.split('/').some(s => !s || s === '.' || s === '..'))) throw new Fault(400, '请使用相对仓库根目录的有效文件路径。');
    return value;
  }
  function branchName(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x20\x7f]/.test(value)) throw new Fault(400, '请选择有效分支。');
    return value;
  }
  function bytes64(bytes) {
    let raw = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) raw += String.fromCharCode(...bytes.subarray(offset, offset+8192));
    return btoa(raw);
  }
  function configInfo(config, rev, admin) {
    return {configured:!!config, slug:config ? config.owner + '/' + config.repo : '', branch:config?.branch || '', allowWrite:config?.allowWrite === true, revision:rev ?? null, canManage:admin};
  }
  async function vendor(provider, config, suffix, query = {}, method = 'GET', body) {
    const base = vendors[provider].api;
    const address = new URL(base + '/repos/' + encodeURIComponent(config.owner) + '/' + encodeURIComponent(config.repo) + suffix);
    for (const [k,v] of Object.entries(query)) address.searchParams.set(k,v);
    const headers = {Accept:'application/json', 'User-Agent':'Qiwu-Studio-Console'};
    if (config.token) headers.Authorization = (provider === 'github' ? 'Bearer ' : 'token ') + config.token;
    if (provider === 'github') headers['X-GitHub-Api-Version'] = '2022-11-28';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let resp;
    try { resp = await fetch(address,{method,headers,body:body === undefined ? undefined : JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(20000)}); }
    catch { throw new Fault(502,'代码托管平台未响应，请稍后重试。'); }
    if (!resp.ok) {
      await resp.body?.cancel();
      const status = resp.status;
      if (status === 401 || status === 403) throw new Fault(403, '平台拒绝了请求，请检查令牌权限、分支保护和接口配额。');
      if (status === 404) throw new Fault(404, '未找到仓库、分支或路径，请检查地址和访问权限。');
      if (status === 409 || status === 422 || status === 400 && method !== 'GET') throw new Fault(409, '提交未获接受。请核对分支保护、文件是否已存在，以及原版本是否已变更。');
      if (status === 429) throw new Fault(429, '请求过于频繁，请稍后再试。');
      throw new Fault(502,'代码托管平台返回错误，请检查仓库地址或稍后重试。');
    }
    return readJson(resp,jsonLimit,true);
  }
  async function configRoute(req,env,provider,state,admin) {
    if (req.method === 'GET') return reply(configInfo(state.value,state.revision,admin));
    if (req.method !== 'PUT') throw new Fault(405,'请求方式有误。');
    if (!admin) throw new Fault(403,'仅工作台管理员可以设置仓库。');
    const data = await readJson(req,10000);
    const [owner, repo] = splitSlug(data.slug,provider);
    const token = typeof data.token === 'string' ? data.token.trim() : '';
    if (token.length > 2048 || /[^\x21-\x7e]/.test(token)) throw new Fault(400,'访问令牌格式有误。');
    if (data.allowWrite === true && !token) throw new Fault(400,'开启团队提交需要具有写入权限的访问令牌。');
    if (data.revision !== state.revision) throw new Fault(409,'仓库配置已更新，请刷新后重试。');
    const config = {owner,repo,token,allowWrite:data.allowWrite === true};
    const info = await vendor(provider,config,'');
    if (!info || typeof info !== 'object' || !info.full_name) throw new Fault(502,'平台未确认仓库身份。');
    if (info.full_name.toLowerCase() !== (owner + '/' + repo).toLowerCase()) throw new Fault(409,'仓库地址已变化，请填写平台显示的最新地址。');
    if (config.allowWrite && info.permissions?.push === false) throw new Fault(403,'令牌所属账号没有该仓库的写入权限。');
    config.branch = info.default_branch || (provider === 'github' ? 'main' : 'master');
    await writeConnection(env,'repo-'+provider,config,state.revision);
    const saved = await readConnection(env,'repo-'+provider);
    return reply(configInfo(saved.value,saved.revision,true));
  }
  async function content(provider,config,path,branch) {
    const suffix = '/contents' + (path ? '/' + path.split('/').map(encodeURIComponent).join('/') : '');
    const data = await vendor(provider,config,suffix,{ref:branch});
    if (Array.isArray(data)) {
      return {kind:'directory',limited:data.length >= 1000, entries:data.map(x=>({name:x.name,path:x.path,type:x.type,size:x.size}))};
    }
    const meta = {kind:'file',path,name:data.name,sha:data.sha,size:data.size};
    if (data.type !== 'file' || data.submodule_git_url || data.target || !data.sha || !Number.isInteger(data.size) ||
      data.size > editLimit || data.encoding !== 'base64' || typeof data.content !== 'string') return {...meta,editable:false};
    try {
      const bytes = Uint8Array.from(atob(data.content.replace(/\s/g,'')),c=>c.charCodeAt(0));
      if (bytes.length !== data.size) return {...meta,editable:false};
      const value = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
      if (/[\x00-\x08\x0b\x0e-\x1f]/.test(value)) return {...meta,editable:false};
      return {...meta,editable:true,text:value};
    } catch { return {...meta,editable:false}; }
  }
  async function commit(req,provider,config,revision) {
    if (!config.allowWrite || !config.token) throw new Fault(403,'当前仓库为只读连接。');
    const body = await readJson(req,editLimit * 6 + 8192);
    if (body.revision !== revision) throw new Fault(409,'仓库连接已变化，请重新打开文件。');
    const path = filePath(body.path,true), branch = branchName(body.branch);
    if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 1024) throw new Fault(400,'请填写不超过 1024 字符的提交说明。');
    if (typeof body.text !== 'string' || /[\x00-\x08\x0b\x0e-\x1f]/.test(body.text)) throw new Fault(400,'只能提交 UTF-8 文本文件。');
    const bytes = encoder.encode(body.text);
    if (bytes.length > editLimit) throw new Fault(413,'单个文本文件上限为 256 KiB。');
    const create = body.sha === null;
    if (!create && !/^[a-f0-9]{40,64}$/.test(body.sha || '')) throw new Fault(400,'文件版本信息无效，请重新载入。');
    const payload = {message:body.message.trim(),branch,content:bytes64(bytes)};
    if (!create) payload.sha = body.sha;
    const result = await vendor(provider,config,'/contents/'+path.split('/').map(encodeURIComponent).join('/'),{},provider === 'gitee' && create ? 'POST' : 'PUT',payload);
    if (!result?.commit?.sha || !result?.content?.sha) throw new Fault(502,'平台未返回完整的提交结果，请查看分支历史后再操作。');
    return reply({commit:result.commit.sha,sha:result.content.sha});
  }
  async function handle(req,env) {
    const url = new URL(req.url);
    const match = /^\/api\/repos\/(github|gitee)\/(config|branches|contents|commit)$/.exec(url.pathname);
    if (!match) throw new Fault(404,'未找到仓库接口。');
    const [,provider,op] = match;
    const admin = isConfigAdmin(req,env);
    if (op === 'config' && req.method !== 'GET' && !admin) throw new Fault(403,'仅工作台管理员可以设置仓库。');
    const state = await readConnection(env,'repo-'+provider);
    if (op === 'config') return configRoute(req,env,provider,state,admin);
    if (!state.value) throw new Fault(409,'尚未连接这个平台的仓库。');
    if (op === 'commit' && req.method === 'POST') return commit(req,provider,state.value,state.revision);
    if (req.method !== 'GET' || op === 'commit') throw new Fault(405,'请求方式有误。');
    if (op === 'branches') {
      const page = Number(url.searchParams.get('page') || 1);
      if (!Number.isInteger(page) || page < 1 || page > 1000) throw new Fault(400,'页码无效。');
      const items = await vendor(provider,state.value,'/branches',{per_page:'100',page:String(page)});
      if (!Array.isArray(items)) throw new Fault(502,'分支列表格式有误。');
      return reply({branches:items.map(x=>x.name).filter(x=>typeof x==='string'),more:items.length===100,revision:state.revision});
    }
    return reply({...await content(provider,state.value,filePath(url.searchParams.get('path') || ''),branchName(url.searchParams.get('branch'))),revision:state.revision});
  }
  return async (req,env) => {
    try { return await handle(req,env); }
    catch (e) {
      if (e instanceof Fault) return reply({error:e.message},e.status);
      if (e.status === 409) return reply({error:'配置已被更新，请刷新后重试。'},409);
      return reply({error:'仓库连接暂时不可用，请检查工作台配置。'},503);
    }
  };
})();
export async function integrationRoutes(request,env) { return repoApi(request,env); }
