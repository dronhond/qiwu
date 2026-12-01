import { portal } from './portal.mjs';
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
      if(!env.QIWU_SEND_MAIL && url.pathname.startsWith('/api/org/')) {
        const send=relaySender(env);
        if(send) return portal(request,{...env,QIWU_SEND_MAIL:send,QIWU_RELAY_SENDER:true});
      }
      return portal(request, env);
    }
    if (!['GET','HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const entry = assets[url.pathname === '/' ? '/index.html' : url.pathname];
    if (!Array.isArray(entry)) return new Response('未找到文件', {status: 404});
    const [mime,,encoding,digest] = entry;
    const immutable=/^\/vendor\/word\/chunks\/[A-Za-z0-9_-]+-[A-Z0-9a-f]{8,64}\.(?:js|wasm)$/.test(url.pathname);
    const headers={
      'Content-Type': mime, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': immutable?'private, max-age=31536000, immutable':'private, no-cache',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' blob: data:; img-src 'self' blob: data:; connect-src 'self' https://*.myqcloud.com; object-src 'none'; base-uri 'none'; form-action 'self'"
    };
    const callback=url.pathname==='/feishu-callback.html';
    if((url.pathname==='/' || url.pathname==='/index.html') && url.searchParams.has('qiwu_consent')){
      headers['Cache-Control']='no-store';
      headers['Content-Security-Policy']+="; frame-ancestors 'none'";
      headers['X-Frame-Options']='DENY';
    }
    if(callback){
      headers['Cache-Control']='private, no-store';
      headers['Content-Security-Policy']="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    }else if(url.pathname==='/feishu-editor.html'){
      headers['Referrer-Policy']='strict-origin-when-cross-origin';
      headers['Content-Security-Policy']="default-src 'none'; script-src 'self' https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/docComponentSdk/lib/1.0.13.js; style-src 'self' 'unsafe-inline'; frame-src https://*.feishu.cn; connect-src https://*.feishu.cn; img-src 'self' data: https://*.feishucdn.com; base-uri 'none'; object-src 'none'; form-action 'none'";
    }
    if(digest && !callback){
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
