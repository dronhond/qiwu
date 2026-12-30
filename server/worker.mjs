import { portal } from './portal.mjs';
import { workerAddress } from './client-address.mjs';
import { assetHeaders, protectData } from './http-policy.mjs';
import { assets } from './assets.mjs';
import { relaySender } from './mail-relay.mjs';
import { docPublicEndpoint } from './doc-endpoints.mjs';

const decodedAssets=new WeakMap();

function assetBytes(entry){
  if(decodedAssets.has(entry))return decodedAssets.get(entry);
  let bytes;
  if(typeof Uint8Array.fromBase64==='function')bytes=Uint8Array.fromBase64(entry[1]);
  else {
    const binary=atob(entry[1]);
    bytes=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  }
  decodedAssets.set(entry,bytes);
  return bytes;
}

function acceptsGzip(header){
  let wildcard=false;
  for(const item of (header||'').split(',')){
    const match=/^\s*(gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    if(!match)continue;
    const enabled=match[2]===undefined || Number(match[2])>0;
    if(match[1].toLowerCase()==='gzip')return enabled;
    wildcard=enabled;
  }
  return wildcard;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || docPublicEndpoint(url.pathname)) {
      // Sites enforces its private audience at dispatch. Both deployment modes
      // independently require a verified organization session for business APIs.
      if(url.pathname.startsWith('/api/org/')) {
        const scoped={...env,QIWU_CLIENT_ADDRESS:workerAddress(request,env)};
        const send=!env.QIWU_SEND_MAIL && relaySender(env);
        if(send) Object.assign(scoped,{QIWU_SEND_MAIL:send,QIWU_RELAY_SENDER:true});
        return portal(request,scoped);
      }
      return portal(request, env);
    }
    if (!['GET','HEAD'].includes(request.method)) return protectData(new Response(null, { status: 405 }));
    const entry = assets[url.pathname === '/' ? '/index.html' : url.pathname];
    if (!Array.isArray(entry)) return protectData(new Response('未找到文件', {status: 404}));
    const [mime,,encoding,digest] = entry;
    const immutable=/^\/vendor\/word\/chunks\/[A-Za-z0-9_-]+-[A-Z0-9a-f]{8,64}\.(?:js|wasm)$/.test(url.pathname);
    const headers=assetHeaders(url.pathname+url.search,mime);
    if (immutable) headers['Cache-Control']='private, max-age=31536000, immutable';
    if(digest && !headers['Cache-Control'].includes('no-store')){
      headers.ETag='W/"'+digest+'"';
      if(encoding)headers.Vary='Accept-Encoding';
      const validators=(request.headers.get('If-None-Match')||'').split(',').map(value=>value.trim().replace(/^W\//,''));
      if(validators.includes('"'+digest+'"') || validators.includes('*'))return new Response(null,{status:304,headers});
    }
    const gzip=encoding && acceptsGzip(request.headers.get('Accept-Encoding'));
    if(gzip)headers['Content-Encoding']='gzip';
    let body=null;
    if(request.method!=='HEAD'){
      const bytes=assetBytes(entry);
      body=encoding && !gzip?new Blob([bytes]).stream().pipeThrough(new DecompressionStream(encoding)):bytes;
    }
    return new Response(body,{headers,encodeBody:'manual'});
  }
};
