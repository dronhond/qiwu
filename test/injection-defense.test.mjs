import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequestJSON } from '../server/input.mjs';
import { assetHeaders, protectData } from '../server/http-policy.mjs';
import { jsonBody } from '../server/storage.mjs';
import { portal } from '../server/portal.mjs';

test('JSON envelopes accept source code and prose as text and reject ambiguous field names at any level',()=>{
  const data={text:"中文 <b>原样</b> & O'Neil\n",source:'if (a < b) return "constructor";',items:[null,1,true]};
  assert.deepEqual(parseRequestJSON(JSON.stringify(data)),data);
  for(const key of ['__proto__','constructor','prototype','invalid\rname','\0']){
    const body=JSON.stringify({items:[{[key]:0}]});
    assert.throws(()=>parseRequestJSON(body),SyntaxError);
  }
  for(const invalid of ['null','true','1','"a"','[]','{"n":1e999}',String.raw`{"\u005f_proto__":1}`]){
    assert.throws(()=>parseRequestJSON(invalid),SyntaxError);
  }
  // JSON-RPC decides how to report an invalid batch at the protocol layer.
  assert.deepEqual(parseRequestJSON('[]',{objectRoot:false}),[]);
  const nested=n=>'{"items":'+'['.repeat(n)+'0'+']'.repeat(n)+'}';
  assert.doesNotThrow(()=>parseRequestJSON(nested(31)));
  assert.throws(()=>parseRequestJSON(nested(32)),SyntaxError);
});

test('shared JSON reader enforces wire bytes, UTF-8, content type and object structure',async()=>{
  const read=(body,max=128,type='application/json; charset=utf-8')=>jsonBody(
    new Request('https://example.test/api/chat/messages',{method:'POST',body,headers:{'content-type':type}}),max
  );
  const data='{"name":"栖物"}';
  const size=Buffer.byteLength(data);
  assert.deepEqual(await read(data,size),{name:'栖物'});
  await assert.rejects(read(data,size-1),{status:413});
  await assert.rejects(read(data,size,'text/plain'),{status:415});
  await assert.rejects(read(Buffer.from('{"name":"\xff"}','latin1')),{status:400});
  await assert.rejects(read('{"nested":[{"prototype":0}]}'),{status:400});
});

test('document and consent entries are not cached and only the Feishu editor is frameable',()=>{
  const html=path=>new Headers(assetHeaders(path,'text/html; charset=utf-8'));
  for(const path of ['/','/index.html','/?document=d','/?qiwu_consent=c','/feishu-callback.html']){
    const headers=html(path);
    const policy=headers.get('content-security-policy');
    assert.match(policy,/frame-ancestors 'none'/);
    assert.match(policy,/script-src-attr 'none'/);
    assert.match(policy,/base-uri 'none'/);
    assert.doesNotMatch(policy,/script-src [^;]*'unsafe-(inline|eval)'|feishucdn/);
    assert.equal(headers.get('x-content-type-options'),'nosniff');
    assert.equal(headers.get('referrer-policy'),'no-referrer');
    if(path.includes('?')||path.includes('callback'))assert.match(headers.get('cache-control'),/no-store/);
  }
  const editor=html('/feishu-editor.html');
  assert.equal(editor.get('x-frame-options'),'SAMEORIGIN');
  assert.match(editor.get('content-security-policy'),/frame-ancestors 'self'/);
  assert.match(editor.get('content-security-policy'),/docComponentSdk/);
  assert.match(html('/').get('content-security-policy'),/connect-src 'self' https:\/\/\*\.myqcloud\.com/);
});

test('data response policy covers denied requests without dropping OAuth, cookie or download headers',async()=>{
  const denied=await portal(new Request('https://example.test/api/projects',{
    method:'POST',headers:{Origin:'https://other.test'}
  }),{});
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('x-content-type-options'),'nosniff');
  assert.match(denied.headers.get('content-security-policy'),/default-src 'none'/);
  const headers={'WWW-Authenticate':'Bearer','Set-Cookie':'a=b; HttpOnly','Content-Disposition':'attachment'};
  const response=protectData(new Response('中文',{headers}));
  for(const [key,value] of Object.entries(headers)) assert.equal(response.headers.get(key),value);
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.equal(await response.text(),'中文');
});
