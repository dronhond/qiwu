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
const server = http.createServer(async (req,res) => {
  try {
    if (!hosts.has(req.headers.host)) { res.writeHead(403).end(); return; }
    const origin = 'http://' + req.headers.host;
    const url = new URL(req.url,origin);
    if (url.origin !== origin) { res.writeHead(400).end(); return; }
    if (url.pathname.startsWith('/api/') || docPublicEndpoint(url.pathname)) {
      if (!portalOriginAllowed(req.method,url.pathname,req.headers.origin,origin)) { res.writeHead(403).end(); return; }
      const options = {method:req.method,headers:req.headers};
      const deleteHasBody = req.method === 'DELETE' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']);
      if (['PUT','POST','PATCH'].includes(req.method) || deleteHasBody) {
        Object.assign(options,{body:Readable.toWeb(req),duplex:'half'});
      }
      let response = await portal(new Request(url,options),{...process.env,...settings,BUCKET:localBucket,QIWU_CLIENT_ADDRESS:req.socket.remoteAddress});
      if (url.pathname === '/api/files' && response.ok) {
        const payload = await response.json();
        if(payload.backend === 'r2') payload.backend = 'local';
        response = Response.json(payload,{headers:response.headers});
      }
      res.writeHead(response.status,Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body),res); else res.end();
      return;
    }
    if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
    const file = resolve(publicDir,'.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(publicDir+sep)) { res.writeHead(403).end(); return; }
    const info = await stat(file);
    if (!info.isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200,{'Content-Type':mime[extname(file)] || 'application/octet-stream','Content-Length':info.size,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
    if (req.method === 'HEAD') res.end(); else await pipeline(createReadStream(file),res);
  } catch (err) {
    if (!res.headersSent) res.writeHead(err.code === 'ENOENT' ? 404 : 500);
    res.end();
  }
});
server.listen(port,'127.0.0.1',() => console.log('Local: ' + localOrigin));
