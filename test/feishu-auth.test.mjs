import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localSettings} from '../server/local-settings.mjs';
import {feishuAuthRoutes,feishuMember} from '../server/feishu-auth.mjs';

const origin='https://workspace.test';
const callbackUrl=origin+'/qiwu/feishu-callback.html';
const editorUrl=origin+'/qiwu/feishu-editor.html';
const appId='cli_atelier',appSecret='example-test-secret';
const folderUrl='https://studio.feishu.cn/drive/folder/FolderToken';
const defaultCookie='__Secure-qiwu_session=test-one';
const accessToken='test-access-token',refreshToken='test-refresh-token',ticket='test-sdk-ticket';

function request(suffix,body,options={}) {
  return new Request(origin+'/api/feishu/'+suffix,{method:options.method||(body===undefined?'GET':'POST'),
    headers:{'oai-authenticated-user-id':options.actor||'member',cookie:options.cookie??defaultCookie,
      'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
}
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'qiwu-feishu-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...await localSettings(dir),QIWU_ORG_ID:'studio',QIWU_COOKIE_PATH:'/qiwu/',QIWU_SESSION_IS_ADMIN:true};
  const calls=[];
  let exchange=()=>({code:0,access_token:accessToken,expires_in:7200,refresh_token:refreshToken,refresh_token_expires_in:1000000});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,options});
    assert.equal(options.redirect,'error');
    if (url==='https://accounts.feishu.cn/oauth/v3/token') return Response.json(await exchange(options.body));
    if (url==='https://open.feishu.cn/open-apis/authen/v1/user_info') {
      assert.equal(options.headers.Authorization,'Bearer '+accessToken);
      return Response.json({code:0,data:{open_id:'ou_artist',name:'美术成员'}});
    }
    assert.equal(url,'https://open.feishu.cn/open-apis/jssdk/ticket/get');
    assert.equal(options.method,'POST');
    assert.equal(options.headers.Authorization,'Bearer '+accessToken);
    return Response.json({code:0,data:{ticket,expire_in:7200}});
  });
  async function call(path,body,options={}) {
    const response=await feishuAuthRoutes(request(path,body,options),{...env,...options.env},'/'+path);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return {status:response.status,body:await response.json()};
  }
  const config=(body={},options={})=>call('config',{appId,appSecret,folderUrl,revision:null,...body},{method:'PUT',...options});
  async function start() {
    const auth=await call('authorize',{});
    assert.equal(auth.status,200);
    return new URL(auth.body.url);
  }
  const complete=(url,options={})=>call('callback',{code:'test-code',state:url.searchParams.get('state')},options);
  return {env,call,config,start,complete,calls,dir,setExchange:fn=>{exchange=fn;}};
}
test('configuration is administrator-only, encrypted, versioned and invalidated on changes',async t=>{
  const f=await fixture(t);
  assert.deepEqual((await f.call('status')).body,{configured:false,connected:false,canManage:true,revision:null,
    appId:'',folderUrl:'',name:'',callbackUrl,editorUrl});
  assert.equal((await f.config({},{env:{QIWU_SESSION_IS_ADMIN:false}})).status,403);
  assert.equal((await f.config({folderUrl:'https://studio.feishu.cn.example.org/drive/folder/Fake'})).status,400);
  assert.equal((await f.config({folderUrl:'https://user:pass@studio.feishu.cn/drive/folder/Fake'})).status,400);
  const saved=await f.config({folderUrl:folderUrl+'?from=share'});
  assert.equal(saved.body.folderUrl,folderUrl);
  assert.equal(saved.body.configured,true);
  assert.ok(!JSON.stringify(saved.body).includes(appSecret));
  assert.equal((await f.config()).status,409);
  assert.equal((await f.config({revision:saved.body.revision,appSecret:'',appId:'cli_other'})).status,400);
  const url=await f.start();
  assert.equal((await f.complete(url)).status,200);
  assert.equal((await f.config({revision:saved.body.revision,appSecret:''})).body.connected,true);
  for (const name of await readdir(join(f.dir,'.settings'))) {
    if (!name.endsWith('.record')) continue;
    const bytes=await readFile(join(f.dir,'.settings',name));
    for (const needle of [appSecret,accessToken,refreshToken,'ou_artist']) assert.equal(bytes.includes(needle),false);
  }
  const moved=await f.config({revision:saved.body.revision,appSecret:'',folderUrl:folderUrl+'New'});
  assert.equal(moved.body.connected,false);
  await assert.rejects(feishuMember(request('files'),f.env),e=>e.status===401);
  const pending=await f.start();
  const stop=options=>f.call('config',{revision:moved.body.revision},{method:'DELETE',...options});
  assert.equal((await stop({env:{QIWU_SESSION_IS_ADMIN:false}})).status,403);
  const off=await stop();
  assert.equal(off.status,200);
  assert.equal(off.body.configured,false);
  assert.equal((await f.complete(pending)).status,409);
  assert.equal((await f.config({revision:off.body.revision})).body.configured,true);
  assert.equal((await f.complete(pending)).status,400);
});
test('OAuth binds S256, callback, actor, session, organization and state before exchanging once',async t=>{
  const f=await fixture(t);
  await f.config();
  const url=await f.start();
  const p=url.searchParams;
  assert.equal(url.origin+url.pathname,'https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  assert.equal(p.get('redirect_uri'),callbackUrl);
  assert.equal(p.get('code_challenge_method'),'S256');
  assert.deepEqual(new Set(p.get('scope').split(' ')),new Set(['docx:document:create','drive:drive','offline_access']));
  assert.ok(!url.href.includes(appSecret));
  assert.equal((await f.complete(url,{actor:'other'})).status,400);
  assert.equal((await f.complete(url,{cookie:'__Secure-qiwu_session=other'})).status,400);
  const other={env:{QIWU_ORG_ID:'another'}};
  await f.config({},other);
  assert.equal((await f.complete(url,other)).status,400);
  assert.equal((await f.call('callback',{state:'x'.repeat(43),code:'test-code'})).status,400);
  assert.equal(f.calls.length,0);
  const results=await Promise.all([f.complete(url),f.complete(url)]);
  assert.equal(results.filter(v=>v.status===200).length,1);
  assert.equal(f.calls.length,2);
  const tokenForm=f.calls[0].options.body;
  assert.equal(tokenForm.get('client_id'),appId);
  assert.equal(tokenForm.get('client_secret'),appSecret);
  assert.equal(tokenForm.get('grant_type'),'authorization_code');
  assert.equal(tokenForm.get('redirect_uri'),callbackUrl);
  assert.equal(createHash('sha256').update(tokenForm.get('code_verifier')).digest('base64url'),p.get('code_challenge'));
  assert.equal((await f.complete(url)).status,400);
  assert.equal((await f.call('status')).body.name,'美术成员');
  assert.equal((await f.call('status',undefined,{actor:'other'})).body.connected,false);
  assert.equal((await f.call('status',undefined,other)).body.connected,false);
  const pending=await f.start();
  await f.call('disconnect',{});
  assert.equal((await f.call('status')).body.connected,false);
  assert.equal((await f.complete(pending)).status,400);
});
test('component ticket uses user identity and signs only the mounted editor page',async t=>{
  const f=await fixture(t);
  await f.config();
  await f.complete(await f.start());
  const start=f.calls.length;
  for (const url of [origin+'/',origin+'/feishu-editor.html',editorUrl+'?q=1',editorUrl+'#test','https://other.test/qiwu/feishu-editor.html']) {
    assert.equal((await f.call('sdk-auth',{url})).status,400);
  }
  assert.equal(f.calls.length,start);
  const {body,status}=await f.call('sdk-auth',{url:editorUrl});
  assert.equal(status,200);
  const {auth}=body;
  assert.equal(auth.appId,appId);
  assert.equal(auth.openId,'ou_artist');
  assert.equal(auth.url,editorUrl);
  assert.deepEqual(auth.jsApiList,['DocsComponent']);
  assert.ok(Math.abs(Date.now()-auth.timestamp)<10000);
  const input='jsapi_ticket='+ticket+'&noncestr='+auth.nonceStr+'&timestamp='+auth.timestamp+'&url='+editorUrl;
  assert.equal(auth.signature,createHash('sha1').update(input).digest('hex'));
  for (const secret of [accessToken,refreshToken,ticket,appSecret]) assert.equal(JSON.stringify(body).includes(secret),false);
});
test('refresh rotates the single-use token and revocation clears a member grant',async t=>{
  const f=await fixture(t);
  await f.config();
  const grant=(access,refresh,ttl)=>({access_token:access,expires_in:ttl,refresh_token:refresh,refresh_token_expires_in:7200});
  f.setExchange(()=>grant(accessToken,refreshToken,1));
  await f.complete(await f.start());
  f.setExchange(body=>{
    assert.equal(body.get('grant_type'),'refresh_token');
    assert.equal(body.get('refresh_token'),refreshToken);
    return grant('new-access','rotated-refresh',1);
  });
  const member=await feishuMember(request('files'),f.env);
  assert.equal(member.accessToken,'new-access');
  assert.equal(member.rootToken,'FolderToken');
  assert.equal(member.folderUrl,folderUrl);
  assert.equal(member.openId,'ou_artist');
  assert.equal(Object.hasOwn(member,'refreshToken'),false);
  f.setExchange(body=>{
    assert.equal(body.get('refresh_token'),'rotated-refresh');
    return {code:20064,error:'invalid_grant',error_description:'never echo '+refreshToken};
  });
  await assert.rejects(feishuMember(request('files'),f.env),e=>e.status===401 && !e.message.includes(refreshToken));
  assert.equal((await f.call('status')).body.connected,false);
});
test('concurrent readers reuse the live token while the provider rotates the refresh token',async t=>{
  const f=await fixture(t);
  await f.config();
  f.setExchange(()=>({access_token:accessToken,expires_in:59,refresh_token:refreshToken,refresh_token_expires_in:7200}));
  await f.complete(await f.start());
  let enter,release;
  const active=new Promise(resolve=>{enter=resolve;});
  const finish=new Promise(resolve=>{release=resolve;});
  f.setExchange(async()=>{
    enter();
    await finish;
    return {access_token:'rotated',expires_in:7200,refresh_token:'next',refresh_token_expires_in:7200};
  });
  const task=feishuMember(request('files'),f.env);
  await active;
  const concurrent=await feishuMember(request('files'),f.env);
  assert.equal(concurrent.accessToken,accessToken);
  assert.equal((await f.call('authorize',{})).status,409);
  release();
  assert.equal((await task).accessToken,'rotated');
  assert.equal((await feishuMember(request('files'),f.env)).accessToken,'rotated');
  assert.equal(f.calls.filter(r=>r.options.body?.get('grant_type')==='refresh_token').length,1);
});
