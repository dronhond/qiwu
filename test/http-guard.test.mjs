import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { httpOptions, HttpInputError, requestURL, requestBody, rejectRequest } from '../server/http-guard.mjs';

const origin='https://portal.example.test';
const rejected=status=>error=>error instanceof HttpInputError && error.status===status;
function input({method='POST',url='/api/org/login',headers={},chunks=[]}={}){
  const entries=Object.entries(headers);
  return Object.assign(Readable.from(chunks),{
    method,url,
    rawHeaders:entries.flat(),
    headersDistinct:Object.fromEntries(entries.map(([k,v])=>[k,[v].flat()])),
    headers:Object.fromEntries(entries.map(([k,v])=>[k,[v].flat().join(', ')]))
  });
}

test('HTTP header and request deadlines are separate from response processing',()=>{
  for(const local of [false,true]){
    const server=http.createServer(httpOptions({local}));
    assert.equal(server.maxHeaderSize,16384);
    assert.equal(server.headersTimeout,10_000);
    assert.equal(server.requestTimeout,local?300_000:60_000);
    assert.equal(server.timeout,0);
  }
});

test('validate raw paths, singleton headers and request framing before forwarding',()=>{
  for(const url of ['//other.test/',origin+'/', '/bad%','/a/../b','/a%2Fb','/a%5Cb','/a%00b']){
    assert.throws(()=>requestURL(input({url}),origin),rejected(400));
  }
  for(const name of ['host','origin','content-type','authorization','x-qiwu-organization','x-qiwu-relay-time']){
    assert.throws(()=>requestURL(input({headers:{[name]:['one','two']}}),origin),rejected(400));
  }
  const headers=Object.fromEntries(Array.from({length:101},(_,i)=>['x-field-'+i,'a']));
  assert.throws(()=>requestURL(input({headers}),origin),rejected(431));
  assert.throws(()=>requestURL(input({method:'GET',headers:{'content-length':'1'}}),origin),rejected(400));
  assert.throws(()=>requestURL(input({headers:{'content-length':'1','transfer-encoding':'chunked'}}),origin),rejected(400));
  assert.throws(()=>requestURL(input({headers:{'content-encoding':'gzip'}}),origin),rejected(415));
  assert.equal(requestURL(input({url:'/api/object?key=a%2Fb%23x'}),origin).searchParams.get('key'),'a/b#x');
  const callback='http://localhost:9000/callback';
  assert.equal(requestURL(input({url:'/oauth/authorize?redirect_uri='+encodeURIComponent(callback)}),origin).searchParams.get('redirect_uri'),callback);
  assert.equal(requestURL(input({url:'/mcp',method:'OPTIONS'}),origin).pathname,'/mcp');
});

test('declared and streamed sizes use the same route limits on both servers',async()=>{
  for(const [url,limit] of [
    ['/api/internal/verification-email',1024],['/api/org/login',8192],['/mcp',32768],
    ['/oauth/register',32768],['/oauth/token',32768],['/api/repos/save',2*1024*1024]
  ]){
    for(const local of [false,true]){
      const declared=input({url,headers:{'content-length':String(limit+1)}});
      await assert.rejects(requestBody(declared,url,new Headers(),{local}),rejected(413));
      const streamed=input({url,chunks:[Buffer.alloc(limit),Buffer.alloc(1)]});
      await assert.rejects(requestBody(streamed,url,new Headers(),{local}),rejected(413));
    }
  }
  const req=input({headers:{'content-length':'5'},chunks:[Buffer.alloc(4)]});
  await assert.rejects(requestBody(req,req.url,new Headers()),rejected(400));
});

test('Word chunks and small DELETE bodies survive conversion; local files remain streams',async()=>{
  for(const [method,url,bytes] of [
    ['PUT','/api/workspace-documents/item/uploads/doc/1',Buffer.alloc(512*1024,11)],
    ['DELETE','/api/workspace-documents/item',Buffer.from('{"version":1}')]
  ]){
    const req=input({method,url,headers:{'transfer-encoding':'chunked'},chunks:[bytes.subarray(0,5),bytes.subarray(5)]});
    const headers=new Headers(req.headers);
    assert.deepEqual(await requestBody(req,url,headers),bytes);
    assert.equal(headers.get('content-length'),String(bytes.length));
    assert.equal(headers.has('transfer-encoding'),false);
  }
  const file={method:'PUT',url:'/api/object'};
  const stream=(headers,chunks)=>requestBody(input({...file,headers,chunks}),file.url,new Headers(),{local:true});
  await assert.rejects(stream({}),rejected(411));
  await assert.rejects(stream({'content-length':String(95*1024*1024+1)}),rejected(413));
  const size=2*1024*1024+1;
  const body=await stream({'content-length':String(size)},[Buffer.alloc(size)]);
  assert.equal(typeof body.getReader,'function');
  assert.equal((await new Response(body).arrayBuffer()).byteLength,size);
});

test('loopback server returns an actionable 413 even when the length was unknown',async t=>{
  const server=http.createServer(httpOptions(),async(req,res)=>{
    try{
      const url=requestURL(req,origin);
      await requestBody(req,url.pathname,new Headers());
      res.writeHead(204).end();
    }catch(error){rejectRequest(res,error.status || 500,'请求正文过大。');}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const req=http.request({host:'127.0.0.1',port:server.address().port,method:'POST',path:'/api/org/login',agent:false});
  const reply=once(req,'response');
  req.write(Buffer.alloc(4096));
  req.end(Buffer.alloc(4097));
  const [res]=await reply;
  assert.equal(res.statusCode,413);
  assert.equal(res.headers['cache-control'],'no-store');
  assert.equal(res.headers.connection,'close');
  assert.equal(res.headers['x-content-type-options'],'nosniff');
  res.resume();
});
