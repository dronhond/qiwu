import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {cosConfig,cosRequest,storage} from '../server/storage.mjs';

const env={COS_BUCKET:'assets-1234567890',COS_REGION:'ap-beijing',COS_SECRET_ID:'fixture-id',COS_SECRET_KEY:'fixture-secret',COS_SESSION_TOKEN:'fixture+a/b==&x'};
const app='https://example.test', key="美术/😀 /a%2F+&?#'().png", host=env.COS_BUCKET+'.cos.ap-beijing.myqcloud.com';
const bytes=Array.from({length:6},()=>0);
const call=(path,method='GET',body,headers={})=>storage(new Request(app+path,{method,body,headers}),env);
const sign=(op,params={})=>call('/api/cos/sign','POST',JSON.stringify({operation:op,key,...params}),{'Content-Type':'application/json'});
const nativeFetch=globalThis.fetch;
const seen=[];
globalThis.fetch=async(url,init)=>{
  seen.push([url,init]);
  if(init.method==='HEAD') return new Response(null,{status:404});
  if(init.method==='GET') return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
  throw Error('unexpected origin payload');
};
// Independently reconstruct the request using the URL and real wire fields, not implementation helpers.
const encode=s=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
const hash=s=>createHash('sha1').update(s).digest('hex');
const mac=(key,s)=>createHmac('sha1',key).update(s).digest('hex');
function verify(data,wire={}){
  const u=new URL(data.url),q=u.searchParams;
  assert.equal(u.origin,'https://'+host);
  assert.equal(decodeURIComponent(u.pathname),'/'+key);
  assert.equal(q.get('q-ak'),env.COS_SECRET_ID);
  assert.equal(q.get('x-cos-security-token'),env.COS_SESSION_TOKEN);
  assert.ok(!data.url.includes(env.COS_SECRET_KEY));
  const names=s=>s?s.split(';'):[];
  const headers={host:u.host,...data.headers,...wire};
  const canonicalHeaders=names(q.get('q-header-list')).map(k=>{
    assert.notEqual(headers[k],undefined,k+' missing');
    return k+'='+encode(headers[k]);
  }).join('&');
  const query=Object.fromEntries(Array.from(q,([k,v])=>[k.toLowerCase(),v]));
  const canonicalQuery=names(q.get('q-url-param-list')).map(k=>k+'='+encode(query[k])).join('&');
  const payload=[data.method.toLowerCase(),decodeURIComponent(u.pathname),canonicalQuery,canonicalHeaders,''].join('\n');
  const kt=q.get('q-key-time');
  assert.equal(kt,q.get('q-sign-time'));
  const [start,end]=kt.split(';').map(Number);
  assert.equal(end-start,600);
  assert.equal(new Date(data.expiresAt).getTime()/1000,end);
  assert.equal(q.get('q-signature'),mac(mac(env.COS_SECRET_KEY,kt),['sha1',kt,hash(payload),''].join('\n')));
  return q;
}
try{
  const list=await call('/api/files');
  assert.equal((await list.json()).cosOrigin,'https://'+host);
  for(const operation of ['download','preview']){
    const res=await sign(operation);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const data=await res.json(),q=verify(data);
    assert.deepEqual(data.headers,{});
    assert.equal(data.method,'GET');
    assert.equal(q.get('response-content-type'),operation==='preview'?'image/png':'application/octet-stream');
    assert.match(q.get('response-content-disposition'),/filename\*=UTF-8''a%252F%2B%26%3F%23%27%28%29\.png/);
  }
  for (const size of [0,6,95*1024*1024]){
    const res=await sign('upload',{size,contentType:'image/png'});
    assert.equal(res.status,200);
    const data=await res.json();
    const q=verify(data,{'content-length':String(size)});
    assert.match(q.get('q-header-list'),/content-length/);
    assert.equal(data.headers['x-cos-forbid-overwrite'],'true');
  }
  const part=await (await sign('part',{size:bytes.length,partNumber:1,uploadId:'upload+/=42'})).json();
  const pq=verify(part,{'content-length':String(bytes.length)});
  assert.equal(pq.get('uploadId'),'upload+/=42');
  assert.equal(pq.get('partNumber'),'1');
  assert.equal((await sign('part',{size:17*1024*1024,partNumber:1280,uploadId:'id'})).status,413);
  assert.equal((await sign('part',{size:1,partNumber:1281,uploadId:'id'})).status,400);
  assert.equal((await sign('part',{size:1,partNumber:1,uploadId:''})).status,400);
  assert.equal((await sign('upload',{size:96*1024*1024,contentType:'image/png'})).status,413);
  assert.equal((await sign('upload',{size:4,contentType:'text/plain\r\nnext:header'})).status,400);
  assert.equal((await sign('preview',{key:'../root.png'})).status,400);
  assert.equal((await sign('preview',{key:'a.html'})).status,400);
  assert.equal((await sign('delete')).status,400);
  assert.equal((await call('/api/cos/sign','POST',JSON.stringify({key}))).status,415);
  const before=seen.length;
  for(const [path,method] of [['/api/object?key=A','PUT'],['/api/object?key=A','GET'],['/api/multipart?key=A&uploadId=t&partNumber=1','PUT']]){
    assert.equal((await call(path,method)).status,405);
  }
  assert.equal(seen.length,before);
  globalThis.fetch=async()=>new Response(null,{status:200});
  const exists=await sign('upload',{size:1,contentType:'application/octet-stream'});
  assert.equal(exists.status,409);
  // Derive a multipart-copy signature from the captured HTTP URL and headers.
  // The copy-source header is already escaped on the wire, then escaped again for signing.
  let capture;
  globalThis.fetch=async(url,init)=>{
    capture={url:new URL(url),headers:init.headers};
    return new Response(null);
  };
  const sourcePath = host + '/' + key.split('/').map(encode).join('/');
  await cosRequest(cosConfig(env),'PUT','成品/B%2F+.png',{uploadId:'id+/=',partNumber:'2'},{
    headers:{'x-cos-copy-source':sourcePath,'x-cos-copy-source-if-match':'"src-etag"','x-cos-copy-source-range':'bytes=128-255'}
  });
  const wire=capture.headers, auth = new URLSearchParams(wire.get('authorization'));
  const time=auth.get('q-key-time');
  assert.equal(wire.get('x-cos-security-token'),env.COS_SESSION_TOKEN);
  assert.equal(auth.get('q-header-list'),'host;x-cos-copy-source;x-cos-copy-source-if-match;x-cos-copy-source-range;x-cos-security-token');
  assert.equal(auth.get('q-url-param-list'),'partnumber;uploadid');
  const signedHeaders=auth.get('q-header-list').split(';').map(k=>k+'='+encode(k==='host'?capture.url.host:wire.get(k))).join('&');
  const canonicalQuery='partnumber='+encode(capture.url.searchParams.get('partNumber'))+'&uploadid='+encode(capture.url.searchParams.get('uploadId'));
  const requestString=['put',decodeURIComponent(capture.url.pathname),canonicalQuery,signedHeaders,''].join('\n');
  assert.equal(auth.get('q-signature'),mac(mac(env.COS_SECRET_KEY,time),['sha1',time,hash(requestString),''].join('\n')));
  console.log('PASS: direct COS signatures, STS, expiry, UTF-8 paths, GET dispositions, 0B/95MiB PUT, part bounds, no proxy, conflicts');
}finally{globalThis.fetch=nativeFetch;}
