import { Readable } from 'node:stream';
import { docMachineEndpoint } from './doc-endpoints.mjs';
import { protectData } from './http-policy.mjs';

// These deadlines bound receipt of requests, not processing or streaming responses.
export function httpOptions({local=false}={}) {
  return {
    insecureHTTPParser:false, requireHostHeader:true, maxHeaderSize:16*1024,
    headersTimeout:10_000, requestTimeout:local?300_000:60_000,
    connectionsCheckingInterval:2_000, keepAliveTimeout:5_000
  };
}

export class HttpInputError extends Error {
  constructor(status=400,message='请求格式无效。') { super(message); this.status=status; }
}

// Check the uncombined HTTP fields before Node or the Fetch API can pick a value.
const singleton=/^(?:host|origin|authorization|content-length|content-type|content-encoding|transfer-encoding|x-qiwu-.+|mcp-.+)$/i;
const methods=new Set(['GET','HEAD','OPTIONS','POST','PATCH','PUT','DELETE']);
const noBody=new Set(['GET','HEAD','OPTIONS']);
export function requestURL(req,origin) {
  if(!methods.has(req.method))throw new HttpInputError(405,'不支持此请求方法。');
  if(req.rawHeaders.length>200)throw new HttpInputError(431,'请求头过多。');
  for(const [name,values] of Object.entries(req.headersDistinct)){
    if(values.length>1 && singleton.test(name))throw new HttpInputError();
  }
  const length=req.headers['content-length'],encoding=req.headers['transfer-encoding'];
  if(length!==undefined && (!/^\d+$/.test(length)||!Number.isSafeInteger(Number(length))))throw new HttpInputError();
  if(encoding!==undefined && (length!==undefined||encoding.toLowerCase()!=='chunked'))throw new HttpInputError();
  if(noBody.has(req.method) && (encoding!==undefined||Number(length)>0))throw new HttpInputError();
  if(req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase()!=='identity'){
    throw new HttpInputError(415,'不支持压缩的请求正文。');
  }

  // Only accept origin-form targets. Validate path segments before URL normalization.
  // Encoded slashes in query values (e.g. object keys, OAuth callbacks) remain valid.
  const rawPath=req.url.split('?',1)[0];
  if(!rawPath.startsWith('/') || rawPath.startsWith('//') || req.url.includes('#') ||
     /%2f/i.test(rawPath))throw new HttpInputError();
  let path;
  try {path=decodeURIComponent(rawPath);} catch {throw new HttpInputError();}
  if(/[\\:\x00-\x1f\x7f]/.test(path) || path.split('/').some(s=>s==='.'||s==='..'))throw new HttpInputError();
  return new URL(req.url,origin);
}

function bodyLimit(path){
  if(path==='/api/internal/verification-email')return 1024;
  if(path.startsWith('/api/org/'))return 8192;
  if(docMachineEndpoint(path))return 32*1024;
  return 2*1024*1024;
}

export async function requestBody(req,path,headers,{local=false}={}){
  if(noBody.has(req.method))return;
  const declared=req.headers['content-length'];
  // Local storage streams whole objects. The Node gateway never proxies COS file bytes.
  if(local && path==='/api/object' && req.method==='PUT'){
    if(declared===undefined)throw new HttpInputError(411,'上传请求缺少文件大小。');
    if(Number(declared)>95*1024*1024)throw new HttpInputError(413,'单个文件最大支持 95 MiB。');
    return Readable.toWeb(req);
  }
  const limit=bodyLimit(path);
  if(Number(declared)>limit)throw new HttpInputError(413,'请求正文过大。');
  let bytes=Buffer.alloc(0),size=0;
  // Grow with actual input. Keep a bounded allocation even for many tiny chunks.
  // Preserve the socket on early return so the caller can deliver a 413 before closing.
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    const next=size+chunk.length;
    if(next>limit)throw new HttpInputError(413,'请求正文过大。');
    if(next>bytes.length){
      const grown=Buffer.alloc(Math.min(limit,Math.max(next,bytes.length*2,1024)));
      bytes.copy(grown,0,0,size);
      bytes=grown;
    }
    bytes.set(chunk,size);
    size=next;
  }
  if(declared!==undefined && Number(declared)!==size)throw new HttpInputError();
  headers.delete('transfer-encoding');
  headers.set('content-length',String(size));
  if(size)return bytes.subarray(0,size);
}

export function rejectRequest(res,status,message){
  if(res.destroyed || res.headersSent){res.destroy();return;}
  const policy=protectData(new Response(null,{status})).headers;
  res.writeHead(status,{...Object.fromEntries(policy),'Content-Type':'application/json; charset=utf-8','Connection':'close'});
  res.end(JSON.stringify({error:message}));
}
