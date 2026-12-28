import test from 'node:test';
import assert from 'node:assert/strict';
import {checkChatGPT} from '../public/chatgpt-discovery.js';

function fixture(issuer,patch={}){
  const server=issuer+'/mcp',metadata=patch.legacy?issuer+'/.well-known/oauth-protected-resource':
    new URL(server).origin+'/.well-known/oauth-protected-resource'+new URL(server).pathname;
  const discovery=new URL(issuer).origin+'/.well-known/oauth-authorization-server'+new URL(server).pathname.slice(0,-4);
  const calls=[];
  async function request(url,options){
    calls.push([url,options]);
    if(url===server)return new Response(null,{status:patch.status??401,headers:{
      'WWW-Authenticate':'Bearer resource_metadata="'+(patch.url||metadata)+'", scope="documents.read"'}});
    if(url===metadata)return Response.json({resource:server,authorization_servers:[issuer],...patch.resource});
    if(url===discovery)return Response.json({issuer,authorization_endpoint:issuer+'/oauth/authorize',
      token_endpoint:issuer+'/oauth/token',registration_endpoint:issuer+'/oauth/register',
      code_challenge_methods_supported:['S256'],scopes_supported:['documents.read','offline_access'],...patch.oauth});
    throw Error('Unexpected URL');
  }
  return {request,calls};
}

test('ChatGPT checks use the mounted issuer and omit cookies, document IDs and consent details',async()=>{
  for(const issuer of ['https://work.test','https://work.test/qiwu']){
    const {request,calls}=fixture(issuer);
    const result=await checkChatGPT(issuer+'/?document=private&qiwu_consent=secret#doc-access',request);
    assert.equal(result.server,issuer+'/mcp');
    assert.equal(calls.length,3);
    for(const [url,options] of calls){
      assert.equal(options.credentials,'omit');
      assert.equal(options.referrerPolicy,'no-referrer');
      assert.equal(options.redirect,'error');
      assert.doesNotMatch(url,/private|secret|#/);
      if(options.method==='POST')assert.equal(JSON.parse(options.body).method,'tools/list');
    }
  }
});

test('older Qiwu discovery links stay usable without following untrusted metadata URLs',async()=>{
  const issuer='https://work.test/qiwu';
  await checkChatGPT(issuer+'/',fixture(issuer,{legacy:true}).request);
  const {request,calls}=fixture(issuer,{url:issuer+'/other'});
  await assert.rejects(checkChatGPT(issuer+'/',request),/OAuth/);
  assert.equal(calls.some(([url])=>url===issuer+'/other'),false);
});

test('ChatGPT checks reject unprotected endpoints, foreign metadata and incomplete OAuth discovery',async()=>{
  const base='https://work.test/qiwu';
  for(const patch of [{status:200},{url:'https://elsewhere.test/config'},{resource:{resource:'https://elsewhere.test/mcp'}},
    {oauth:{issuer:'https://elsewhere.test'}},{oauth:{code_challenge_methods_supported:[]}},
    {oauth:{scopes_supported:['documents.read']}},{oauth:{registration_endpoint:undefined}}]){
    const {request,calls}=fixture(base,patch);
    await assert.rejects(checkChatGPT(base+'/',request),/OAuth|地址/);
    assert.ok(calls.every(([url])=>new URL(url).origin==='https://work.test'));
  }
});
