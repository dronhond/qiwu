import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, mkdir, mkdtemp, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { portal } from './portal.mjs';
import { localSettings } from './local-settings.mjs';
import { docPublicEndpoint, portalOriginAllowed } from './doc-endpoints.mjs';
import { httpOptions, HttpInputError, requestURL, requestBody, rejectRequest } from './http-guard.mjs';
import { assetHeaders } from './http-policy.mjs';
import { clientAddress } from './client-address.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = resolve(root, 'public');
const vault = resolve(process.env.LOCAL_BUCKET_DIR || resolve(root, '.local-storage'));
const port = Number(process.env.PORT || 4173);
const localOrigin = 'http://127.0.0.1:' + port;
const hosts = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
const dirFor = key => resolve(vault, createHash('sha256').update(key).digest('hex'));
const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.webp':'image/webp','.png':'image/png','.svg':'image/svg+xml','.jpg':'image/jpeg','.json':'application/json; charset=utf-8'};
await mkdir(vault,{recursive:true});
const settings = await localSettings(vault);

async function readObject(dir) {
  try {
    const meta = JSON.parse(await readFile(resolve(dir,'info.json'),'utf8'));
    return {...meta,uploaded:new Date(meta.uploaded)};
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
const localBucket = {
  async list({cursor='',limit=500}) {
    const names = (await readdir(vault)).filter(n => /^[a-f0-9]{64}$/.test(n) && n > cursor).sort();
    const selected = names.slice(0,limit);
    const objects = (await Promise.all(selected.map(n=>readObject(resolve(vault,n))))).filter(Boolean);
    return {objects,truncated:names.length>limit,cursor:selected.at(-1)};
  },
  async head(key) { return readObject(dirFor(key)); },
  async get(key) {
    const meta = await this.head(key);
    return meta && {...meta,body:Readable.toWeb(createReadStream(resolve(dirFor(key),'data')))};
  },
  async put(key,body,{httpMetadata}) {
    if (await this.head(key)) return null;
    const temp = await mkdtemp(resolve(vault,'upload-'));
    try {
      const file = resolve(temp,'data');
      if (body && typeof body.getReader === 'function') await pipeline(Readable.fromWeb(body),createWriteStream(file));
      else await writeFile(file, body ? new Uint8Array(body) : new Uint8Array());
      const meta = {key,size:(await stat(file)).size,uploaded:new Date(),httpMetadata,httpEtag:'"'+randomUUID()+'"'};
      await writeFile(resolve(temp,'info.json'),JSON.stringify(meta));
      try { await rename(temp,dirFor(key)); }
      catch (err) { if (await this.head(key)) return null; throw err; }
      return meta;
    } finally { await rm(temp,{recursive:true,force:true}); }
  },
  async delete(key) { await rm(dirFor(key),{recursive:true,force:true}); }
};
const server = http.createServer(httpOptions({local:true}),async (req,res) => {
  try {
    if (!hosts.has(req.headers.host)) return rejectRequest(res,403,'工作台访问域名无效。');
    const origin = 'http://' + req.headers.host;
    const url = requestURL(req,origin);
    if (url.origin !== origin) return rejectRequest(res,400,'工作台访问域名无效。');
    if (url.pathname.startsWith('/api/') || docPublicEndpoint(url.pathname)) {
      if (!portalOriginAllowed(req.method,url.pathname,req.headers.origin,origin)) return rejectRequest(res,403,'请从当前工作台操作。');
      const headers=new Headers(req.headers);
      const body=await requestBody(req,url.pathname,headers,{local:true});
      const options={method:req.method,headers,body,duplex:'half'};
      let response = await portal(new Request(url,options),{...process.env,...settings,BUCKET:localBucket,QIWU_CLIENT_ADDRESS:clientAddress(req.socket.remoteAddress)});
      if (url.pathname === '/api/files' && response.ok) {
        const payload = await response.json();
        if(payload.backend === 'r2') payload.backend = 'local';
        response = Response.json(payload,{headers:response.headers});
      }
      res.writeHead(response.status,Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body),res); else res.end();
      return;
    }
    if (!['GET','HEAD'].includes(req.method)) return rejectRequest(res,405,'不支持此请求方法。');
    const path=decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = resolve(publicDir,'.' + path);
    if (!file.startsWith(publicDir+sep)) return rejectRequest(res,403,'访问路径无效。');
    const info = await stat(file);
    if (!info.isFile()) return rejectRequest(res,404,'未找到文件。');
    const type=mime[extname(file)] || 'application/octet-stream';
    res.writeHead(200,{...assetHeaders(path,type),'Content-Length':info.size,'Cache-Control':'no-store'});
    if (req.method === 'HEAD') res.end(); else await pipeline(createReadStream(file),res);
  } catch (err) {
    if (err instanceof HttpInputError) return rejectRequest(res,err.status,err.message);
    if (err.code === 'ENOENT') return rejectRequest(res,404,'未找到文件。');
    rejectRequest(res,500,'工作台请求失败。');
  }
});
server.listen(port,'127.0.0.1',() => console.log('Local: ' + localOrigin));
