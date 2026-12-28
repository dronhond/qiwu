import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {portal} from '../server/portal.mjs';
import {localSettings} from '../server/local-settings.mjs';
import {resolveDocAccessToken} from '../server/doc-oauth.mjs';
import {freshEmail,mailFixture} from './email-fixture.mjs';

test('ChatGPT can discover OAuth from the browser without access to cookie-authenticated routes',async()=>{
  const origin='https://workspace.example',env={QIWU_COOKIE_PATH:'/qiwu/'};
  const browser='https://chatgpt.com';
  const call=(path,method,from=browser,headers={})=>portal(new Request(origin+path,{method,headers:{origin:from,...headers}}),env);
  for(const path of ['/.well-known/oauth-protected-resource/qiwu/mcp','/.well-known/oauth-authorization-server/qiwu',
    '/.well-known/oauth-protected-resource','/.well-known/oauth-authorization-server']){
    for(const method of ['GET','HEAD']){
      const response=await call(path,method);
      assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/application\/json/);
      assert.equal(response.headers.get('access-control-allow-origin'),browser);
      if(method==='HEAD')assert.equal(await response.text(),'');
    }
    const preflight=await call(path,'OPTIONS');
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-methods'),'GET, HEAD');
  }
  for(const path of ['/mcp','/oauth/register','/oauth/token']){
    const preflight=await call(path,'OPTIONS',browser,{'access-control-request-method':'POST','access-control-request-headers':'content-type'});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),browser);
    assert.match(preflight.headers.get('access-control-allow-methods'),/POST/);
    assert.match(preflight.headers.get('access-control-allow-headers'),/Content-Type/i);
    assert.equal(preflight.headers.has('access-control-allow-credentials'),false);
    assert.equal((await call(path,'OPTIONS','https://other.example')).status,403);
  }
  const blocked=await call('/mcp','POST');
  assert.equal(blocked.status,401);
  assert.ok(blocked.headers.get('www-authenticate').includes('resource_metadata="'+origin+'/.well-known/oauth-protected-resource/qiwu/mcp"'));
  assert.equal(blocked.headers.get('access-control-expose-headers'),'WWW-Authenticate');
  assert.equal(blocked.headers.get('access-control-allow-origin'),browser);
  for(const path of ['/api/doc-access/approve','/api/org/session','/oauth/authorize']){
    assert.equal((await call(path,'OPTIONS')).status,403);
    assert.equal((await call(path,'GET')).headers.has('access-control-allow-origin'),false);
  }
});

const nativeClient={client_name:'Codex',application_type:'native',grant_types:['authorization_code','refresh_token'],
  response_types:['code'],token_endpoint_auth_method:'none',scope:'documents.read offline_access'};
test('Codex registers only a single explicit loopback listener and binds its exact port and path',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qiwu-codex-dcr-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...await localSettings(dir),QIWU_COOKIE_PATH:'/qiwu/'};
  const origin='https://workspace.example',callback='http://127.0.0.1:55333/callback';
  const register=(redirect_uris,options={})=>portal(new Request(origin+'/oauth/register',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({...nativeClient,redirect_uris,...options})}),env);
  for(const uri of ['http://localhost:55333/callback','http://127.0.0.2:55333/callback',
    'http://127.0.0.1:65536/callback','http://127.0.0.1:80/callback','http://127.0.0.1/callback',
    'http://127.0.0.1:55333@invalid.example/callback','http://127.0.0.1:55333/other',
    callback+'?redirect=other',callback+'#test',callback+'/foo',callback+'/../callback',callback+'/']){
    const r=await register([uri]);
    assert.equal(r.status,400);
    assert.equal((await r.json()).error,'invalid_redirect_uri');
  }
  assert.equal((await register([callback,'https://chatgpt.com/connector_platform_oauth_redirect'])).status,400);
  assert.equal((await register([callback],{client_name:'ChatGPT'})).status,400);
  assert.equal((await register([callback],{application_type:'web'})).status,400);
  assert.equal((await register([callback],{scope:'documents.read documents.write'})).status,400);
  for(const uri of [callback,callback+'/_-Abc0123456']){
    const response=await register([uri]);assert.equal(response.status,201);
    const client=await response.json();
    assert.equal(client.application_type,'native');assert.equal(client.client_secret,undefined);
    const changed=await portal(new Request(origin+'/oauth/authorize?'+new URLSearchParams({
      client_id:client.client_id,redirect_uri:uri.replace('55333','55334'),state:'test'
    })),env);
    assert.equal(changed.status,400);assert.equal(changed.headers.get('Location'),null);
  }
});

for(const provider of ['codex','chatgpt']){
test('mounted '+provider+' OAuth binds consent, resource and PKCE; refresh rotation and revocation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qiwu-document-oauth-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const mailbox=mailFixture();
  const env={...await localSettings(dir),...mailbox.config,QIWU_COOKIE_PATH:'/qiwu/',QIWU_CLIENT_ADDRESS:'192.0.2.2'};
  const origin='https://workspace.example',issuer=origin+'/qiwu',resource=issuer+'/mcp';
  const codex=provider==='codex';
  const redirect=codex?'http://127.0.0.1:54441/callback':'https://chatgpt.com/connector_platform_oauth_redirect';
  const call=(path,opts)=>portal(new Request(origin+path,opts),env);
  function post(path,data,headers={}){
    return call(path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  }
  const metadata=await (await call('/.well-known/oauth-authorization-server/qiwu')).json();
  assert.equal(metadata.issuer,issuer);
  assert.equal(metadata.authorization_response_iss_parameter_supported,true);
  const protectedResource=await (await call('/.well-known/oauth-protected-resource/qiwu/mcp')).json();
  assert.deepEqual(protectedResource.authorization_servers,[issuer]);assert.equal(protectedResource.resource,resource);
  for(const uri of [redirect+'?other=1','https://invalid.example/callback','https://chatgpt.com.evil.example/connector_platform_oauth_redirect']){
    assert.equal((await post('/oauth/register',{redirect_uris:[uri]})).status,400);
  }
  const registered=await post('/oauth/register',{client_name:'Document test',redirect_uris:[redirect],token_endpoint_auth_method:'none',...(codex?nativeClient:{})});
  assert.equal(registered.status,201);
  const {client_id}=await registered.json(),verifier=randomBytes(48).toString('base64url');
  const authParams={response_type:'code',scope:'documents.read offline_access',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),client_id,redirect_uri:redirect,resource,state:randomUUID()};
  const authorize=(overrides={})=>call('/oauth/authorize?'+new URLSearchParams({...authParams,...overrides}));
  assert.equal((await authorize({redirect_uri:redirect+'/'})).status,400);
  const badResource=new URL((await authorize({resource:origin+'/other'})).headers.get('location'));
  assert.equal(badResource.searchParams.get('iss'),issuer);assert.equal(badResource.searchParams.get('error'),'invalid_target');
  assert.equal(new URL((await authorize({code_challenge_method:'plain'})).headers.get('location')).searchParams.get('error'),'invalid_request');

  const email=freshEmail(),password=randomUUID(),username='oauth-member';
  const challenge=await (await post('/api/org/email/code',{email,purpose:'register'},{origin})).json();
  const reg=await post('/api/org/register',{email,username,displayName:username,password,challengeId:challenge.challengeId,code:mailbox.code(email)},{origin});
  assert.equal(reg.status,201);
  const cookie=reg.headers.get('set-cookie').split(';')[0];
  const team=await (await post('/api/org/organizations',{name:'文档组'},{origin,cookie})).json();
  const org=team.user.activeOrganization.id;
  const headers={origin,cookie,'X-Qiwu-Organization':org};
  const doc=randomUUID();
  assert.equal((await post('/api/workspace-documents',{id:doc,title:'策划',format:'text',content:'文档正文'},headers)).status,201);
  const session2=await post('/api/org/login',{username,password},{origin});
  const cookie2=session2.headers.get('set-cookie').split(';')[0];
  const start=async()=>{
    const begin=await authorize();
    assert.equal(begin.status,302);
    const page=new URL(begin.headers.get('location'));
    assert.equal(page.pathname,'/qiwu/');assert.equal(page.hash,codex?'#codex-access':'#documents');
    const request=page.searchParams.get('qiwu_consent');
    const infoPath='/api/doc-access/consent-info?request='+encodeURIComponent(request);
    assert.equal((await call(infoPath)).status,401);
    const result=await (await call(infoPath,{headers})).json();
    assert.equal(result.redirectOrigin,new URL(redirect).origin);assert.equal(result.provider,provider);
    return {request,proof:result.proof,documentIds:[doc],folderIds:[]};
  };
  const approve=async data=>{
    const result=await post('/api/doc-access/approve',data,headers);
    assert.equal(result.status,200);
    const callback=new URL((await result.json()).redirect);
    assert.equal(callback.origin+callback.pathname,redirect);
    assert.equal(callback.searchParams.get('iss'),issuer);assert.equal(callback.searchParams.get('state'),authParams.state);
    return callback.searchParams;
  };
  assert.equal((await approve({...await start(),deny:true})).get('error'),'access_denied');
  const data=await start();
  assert.equal((await post('/api/doc-access/approve',data,{...headers,origin:'https://invalid.example'})).status,403);
  assert.equal((await post('/api/doc-access/approve',data,{...headers,cookie:cookie2})).status,403);
  assert.equal((await post('/api/doc-access/approve',{...data,proof:''},headers)).status,403);
  const code=(await approve(data)).get('code');
  assert.ok(code);
  assert.equal((await post('/api/doc-access/approve',data,headers)).status,409);
  const connections=async id=>{
    const response=await call('/api/doc-access'+(id?'?document='+id:''),{headers});
    assert.equal(response.status,200);
    assert.match(response.headers.get('cache-control'),/no-store/);
    return (await response.json()).grants;
  };
  const [pending]=await connections(doc);
  assert.equal(pending.status,'pending');
  assert.equal(pending.includesDocument,true);
  const timedOut=Date.now()+121_000;
  const delayed=t.mock.method(Date,'now',()=>timedOut);
  assert.equal((await connections())[0].status,'expired');
  delayed.mock.restore();
  function token(fields){
    return call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({resource,client_id,...fields})});
  }
  const fields={code,grant_type:'authorization_code',code_verifier:verifier,redirect_uri:redirect};
  assert.equal((await token({...fields,code_verifier:'x'.repeat(48)})).status,400);
  assert.equal((await token({...fields,redirect_uri:redirect+'/'})).status,400);
  assert.equal((await token({...fields,resource:origin})).status,400);
  const tokens=await (await token(fields)).json();
  assert.equal(tokens.token_type,'Bearer');assert.equal(tokens.expires_in,600);
  const [active]=await connections();
  assert.equal(active.status,'active');
  assert.equal(active.provider,provider);
  assert.deepEqual(Object.keys(active).sort(),['id','label','provider','documentIds','folderIds','revision','status','createdAt','updatedAt'].sort());
  assert.equal(active.revision,pending.revision);
  const read=async(docId,token=tokens.access_token)=>{
    const response=await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'fetch',arguments:{id:docId}}},{Authorization:'Bearer '+token});
    assert.equal(response.status,200);
    return (await response.json()).result;
  };
  const folder=randomUUID(),child=randomUUID(),next=randomUUID();
  for(const [id,parentId] of [[folder,null],[child,folder]]){
    assert.equal((await post('/api/workspace-documents/folders',{id,parentId,name:id},headers)).status,201);
  }
  assert.equal((await post('/api/workspace-documents',{id:next,title:'新范围',folderId:child,format:'text',content:'新正文'},headers)).status,201);
  assert.equal((await connections(next))[0].includesDocument,false);
  assert.equal(JSON.parse((await read(doc)).content[0].text).text,'文档正文');
  assert.equal((await read(next)).isError,true);
  const edit=(h=headers)=>call('/api/doc-access/'+active.id,{method:'PATCH',headers:{...h,'Content-Type':'application/json'},
    body:JSON.stringify({revision:active.revision,documentIds:[],folderIds:[folder]})});
  assert.equal((await edit({...headers,origin:'https://other.example'})).status,403);
  assert.equal((await edit({...headers,'X-Qiwu-Organization':randomUUID()})).status,409);
  const changed=await edit();
  assert.equal(changed.status,200);
  const {grant}=await changed.json();
  assert.equal(grant.id,active.id);
  assert.notEqual(grant.revision,active.revision);
  assert.equal(grant.status,'active');
  assert.equal((await edit()).status,409);
  assert.equal((await connections(doc))[0].includesDocument,false);
  assert.equal((await connections(next))[0].includesDocument,true);
  assert.equal((await read(doc)).isError,true);
  assert.equal(JSON.parse((await read(next)).content[0].text).text,'新正文');
  const verify=(access_token,environment=env)=>resolveDocAccessToken(new Request(origin+'/mcp',{headers:{Authorization:'Bearer '+access_token}}),environment);
  assert.equal((await verify(tokens.access_token)).organizationId,org);
  assert.equal(await verify(tokens.access_token,{...env,QIWU_COOKIE_PATH:'/'}),null);
  const afterExpiry=Date.now()+601_000;
  const clock=t.mock.method(Date,'now',()=>afterExpiry);
  assert.equal(await verify(tokens.access_token),null);
  // Access tokens can still be refreshed without another consent prompt.
  assert.equal((await connections())[0].status,'active');
  clock.mock.restore();
  const expiredAt=Date.now()+31*86_400_000;
  const expired=t.mock.method(Date,'now',()=>expiredAt);
  assert.equal(await verify(tokens.access_token),null);
  expired.mock.restore();
  const refresh=refresh_token=>token({grant_type:'refresh_token',refresh_token});
  const rotated=await (await refresh(tokens.refresh_token)).json();
  assert.ok(rotated.refresh_token);assert.notEqual(rotated.refresh_token,tokens.refresh_token);
  assert.equal((await read(doc,rotated.access_token)).isError,true);
  assert.equal(JSON.parse((await read(next,rotated.access_token)).content[0].text).text,'新正文');
  assert.equal((await refresh(tokens.refresh_token)).status,400);
  assert.equal(await verify(rotated.access_token),null);
  assert.equal((await refresh(rotated.refresh_token)).status,400);
  assert.equal((await connections())[0].status,'expired');

  const secondCode=(await approve(await start())).get('code');
  const second=await (await token({...fields,code:secondCode})).json();
  const id=(await verify(second.access_token)).grantId;
  const revoked=await call('/api/doc-access/'+id,{method:'DELETE',headers});
  assert.ok(revoked.ok);
  assert.equal((await refresh(second.refresh_token)).status,400);
});
}
