import {ApiError,jsonBody} from './storage.mjs';
import {SettingError,readConnection,writeConnection,isConfigAdmin} from './configuration.mjs';

const appKey='feishu-app';
const authorizeEndpoint='https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const tokenEndpoint='https://accounts.feishu.cn/oauth/v3/token';
const infoEndpoint='https://open.feishu.cn/open-apis/authen/v1/user_info';
const ticketEndpoint='https://open.feishu.cn/open-apis/jssdk/ticket/get';
const requiredScopes='drive:drive docx:document:create offline_access';
const expiredMessage='请重新连接你的飞书账号。';

function fail(status,message) { throw new SettingError(status,message); }
function randomBytes(length) { return crypto.getRandomValues(new Uint8Array(length)); }
function hex(bytes) { return Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join(''); }
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
async function digest(text,algorithm='SHA-256') {
  return new Uint8Array(await crypto.subtle.digest(algorithm,new TextEncoder().encode(text)));
}
function publicUrls(request,env) {
  const mount=env.QIWU_COOKIE_PATH||'/';
  const prefix=new URL(request.url).origin+mount.replace(/\/?$/,'/');
  return {callbackUrl:prefix+'feishu-callback.html',editorUrl:prefix+'feishu-editor.html'};
}
async function sessionHash(request,env) {
  const secure=new URL(request.url).protocol==='https:';
  const root=!env.QIWU_COOKIE_PATH||env.QIWU_COOKIE_PATH==='/';
  const prefix=(secure?(root?'__Host-qiwu_session':'__Secure-qiwu_session'):'qiwu_session')+'=';
  const part=(request.headers.get('cookie')||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(prefix));
  if (!part||part.length<=prefix.length) fail(401,'请重新登录栖物。');
  return hex(await digest(part));
}
async function memberKey(request) {
  const id=request.headers.get('oai-authenticated-user-id');
  if (!id) fail(401,'请登录栖物。');
  return 'feishu-user-'+hex(await digest(id)).slice(0,40);
}
function folderData(value) {
  let url;
  try {url=new URL(value);} catch {}
  const token=url?.pathname.match(/^\/drive\/folder\/([A-Za-z0-9]{1,128})\/?$/)?.[1];
  if (!token || url.protocol!=='https:' || !/^[a-z0-9-]+\.feishu\.cn$/.test(url.hostname) ||
      url.username||url.password||url.port) fail(400,'请填写飞书云盘团队文件夹的 HTTPS 链接。');
  return {rootToken:token,folderUrl:url.origin+'/drive/folder/'+token};
}
async function readContext(request,env) {
  const key=await memberKey(request);
  const [config,member]=await Promise.all([readConnection(env,appKey),readConnection(env,key)]);
  const app=config.value;
  const value=app && member.value?.bindingId===app.bindingId ? member.value : {};
  return {key,config,app,member,value};
}
function usable(auth) {
  return Boolean(auth && (auth.accessUntil>Date.now() || (auth.refreshToken && auth.refreshUntil>Date.now())));
}
function status(request,env,ctx) {
  const {app,config,value}=ctx;
  const connected=usable(value.auth);
  return {configured:Boolean(app),connected,canManage:isConfigAdmin(request,env),revision:config.revision,
    appId:app?.appId||'',folderUrl:app?.folderUrl||'',name:connected?value.auth.name:'',
    ...publicUrls(request,env)};
}
async function saveConfig(request,env,body,ctx) {
  if (!isConfigAdmin(request,env)) fail(403,'只有组织管理员可以配置飞书。');
  if (body.revision!==ctx.config.revision) fail(409,'连接配置已变化，请刷新后再保存。');
  if (request.method==='DELETE') {
    const revision=ctx.app?await writeConnection(env,appKey,null,body.revision):ctx.config.revision;
    return status(request,env,{app:null,config:{revision},value:{}});
  }
  const appId=typeof body.appId==='string'?body.appId.trim():'';
  if (!/^cli_[A-Za-z0-9]{4,64}$/.test(appId)) fail(400,'请填写飞书自建应用的 App ID。');
  const appSecret=(typeof body.appSecret==='string' && body.appSecret.trim()) ||
    (appId===ctx.app?.appId && ctx.app.appSecret);
  if (!appSecret || !/^[\x21-\x7e]{8,256}$/.test(appSecret)) fail(400,'请填写该应用的 App Secret。');
  const {rootToken,folderUrl}=folderData(body.folderUrl);
  if (appId===ctx.app?.appId && appSecret===ctx.app.appSecret && folderUrl===ctx.app.folderUrl) {
    return status(request,env,ctx);
  }
  const app={appId,appSecret,rootToken,folderUrl,bindingId:crypto.randomUUID()};
  const revision=await writeConnection(env,appKey,app,body.revision);
  return status(request,env,{app,config:{revision},value:{}});
}
async function provider(url,options,operation) {
  let response,data;
  try {
    response=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
    data=await response.json();
  } catch {fail(502,'飞书暂时无法连接，请稍后重试。');}
  if (response.ok && data && (data.code===undefined || data.code===0) && !data.error) return data;
  if (response.status===429 || response.status>=500) fail(503,'飞书服务繁忙，请稍后重试。');
  if (data?.error==='invalid_grant'||[20024,20026,20037,20064,20073,99991668,99991677,99991679].includes(data?.code)) {
    fail(401,expiredMessage);
  }
  if (data?.error==='invalid_client'||[20002,20009,20048,20069].includes(data?.code)) {
    fail(422,'请管理员核对飞书应用凭据、发布状态及可用范围。');
  }
  fail(403,operation+'失败，请核对飞书应用的用户身份权限及可用范围。');
}
function seconds(value) { return Number.isSafeInteger(value)&&value>0?value:0; }
async function tokenGrant(app,parameters) {
  const body=new URLSearchParams({client_id:app.appId,client_secret:app.appSecret,...parameters});
  const data=await provider(tokenEndpoint,{method:'POST',body},'飞书授权');
  if (!validCredential(data.access_token)||!seconds(data.expires_in)) fail(502,'飞书返回的登录凭据无效。');
  const refreshToken=validCredential(data.refresh_token)?data.refresh_token:'';
  return {accessToken:data.access_token,accessUntil:Date.now()+seconds(data.expires_in)*1000,
    refreshToken,refreshUntil:Date.now()+seconds(data.refresh_token_expires_in)*1000};
}
function validCredential(value) {return typeof value==='string' && /^[\x21-\x7e]{1,16384}$/.test(value);}
async function authorize(request,env,ctx) {
  const {app,value,key,member}=ctx;
  if (value.refreshLease>Date.now()) fail(409,'正在更新飞书登录状态，请稍后重试。');
  const verifier=base64url(randomBytes(48)),state=base64url(randomBytes(32));
  const {callbackUrl}=publicUrls(request,env);
  const pending={verifier,stateHash:hex(await digest(state)),sessionHash:await sessionHash(request,env),
    callbackUrl,until:Date.now()+10*60*1000};
  const url=new URL(authorizeEndpoint);
  url.search=new URLSearchParams({client_id:app.appId,redirect_uri:callbackUrl,response_type:'code',
    scope:requiredScopes,state,code_challenge_method:'S256',code_challenge:base64url(await digest(verifier))});
  await writeConnection(env,key,{...value,bindingId:app.bindingId,pending},member.revision);
  return {url:url.href};
}
async function callback(request,env,body,ctx) {
  const {app,value,key,member}=ctx;
  const pending=value.pending;
  if (value.refreshLease>Date.now()) fail(409,'正在更新飞书登录状态，请稍后重试。');
  if (!pending || typeof body.state!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(body.state) ||
      !validCredential(body.code) || body.code.length>2048 || pending.until<=Date.now() ||
      pending.callbackUrl!==publicUrls(request,env).callbackUrl ||
      pending.sessionHash!==await sessionHash(request,env) || pending.stateHash!==hex(await digest(body.state))) {
    fail(400,'授权请求已过期或与当前账号、组织不符，请重新连接飞书。');
  }
  // Claim the single-use state before making any external request.
  const revision=await writeConnection(env,key,{...value,pending:null,exchangeUntil:Date.now()+30000},member.revision);
  const tokens=await tokenGrant(app,{grant_type:'authorization_code',code:body.code,code_verifier:pending.verifier,
    redirect_uri:pending.callbackUrl});
  const user=await provider(infoEndpoint,{headers:{Authorization:'Bearer '+tokens.accessToken}},'读取飞书身份');
  const openId=user.data?.open_id;
  if (typeof openId!=='string'||!/^ou_[A-Za-z0-9_-]{1,128}$/.test(openId)) fail(502,'飞书未返回有效的用户身份。');
  const name=typeof user.data.name==='string'?user.data.name.slice(0,160):'';
  if ((await readConnection(env,appKey)).value?.bindingId!==app.bindingId) fail(409,'组织的飞书连接已更换，请重新授权。');
  await writeConnection(env,key,{bindingId:app.bindingId,auth:{...tokens,openId,name}},revision);
  return {ok:true};
}
async function freshAuth(env,ctx) {
  const {key,member,value,app}=ctx;
  const auth=value.auth,now=Date.now();
  if (!usable(auth)) fail(401,expiredMessage);
  if (auth.accessUntil>now+60000) return auth;
  const busy=value.refreshLease>now||value.exchangeUntil>now;
  if (!auth.refreshToken || auth.refreshUntil<=now || busy) {
    if (auth.accessUntil>now) return auth;
    if (busy) fail(409,'正在更新飞书登录状态，请稍后重试。');
    fail(401,expiredMessage);
  }
  // A refresh token can be used once. Reserve the exchange across worker instances.
  let revision;
  try {revision=await writeConnection(env,key,{...value,refreshLease:now+25000},member.revision);}
  catch (error) {
    if (error.status!==409) throw error;
    const current=(await readConnection(env,key)).value;
    if (current?.bindingId===app.bindingId && current.auth?.accessUntil>Date.now()) return current.auth;
    fail(409,'飞书登录状态已更新，请重试。');
  }
  let tokens;
  try {tokens=await tokenGrant(app,{grant_type:'refresh_token',refresh_token:auth.refreshToken});}
  catch (error) {
    await writeConnection(env,key,{...value,auth:error.status===401?null:auth,refreshLease:0},revision);
    throw error;
  }
  const updated={...auth,...tokens};
  await writeConnection(env,key,{...value,auth:updated,refreshLease:0},revision);
  return updated;
}
async function memberFromContext(env,ctx) {
  if (!ctx.app) fail(409,'请先由组织管理员配置飞书云文档。');
  const {appId,rootToken,folderUrl,bindingId}=ctx.app;
  const {accessToken,openId}=await freshAuth(env,ctx);
  return {accessToken,openId,rootToken,folderUrl,appId,bindingId};
}
export async function feishuMember(request,env) {
  return memberFromContext(env,await readContext(request,env));
}
async function sdkAuth(request,env,body,ctx) {
  const {editorUrl:url}=publicUrls(request,env);
  if (body.url!==url) fail(400,'请从当前工作台打开飞书编辑器。');
  const {accessToken,appId,openId}=await memberFromContext(env,ctx);
  const result=await provider(ticketEndpoint,{method:'POST',headers:{Authorization:'Bearer '+accessToken}},'打开飞书编辑器');
  if (!validCredential(result.data?.ticket)) fail(502,'飞书未返回有效的组件票据。');
  const timestamp=Date.now(),nonceStr=hex(randomBytes(16));
  const input='jsapi_ticket='+result.data.ticket+'&noncestr='+nonceStr+'&timestamp='+timestamp+'&url='+url;
  const signature=hex(await digest(input,'SHA-1'));
  return {auth:{appId,openId,timestamp,nonceStr,url,signature,jsApiList:['DocsComponent']}};
}
async function route(request,env,suffix) {
  const ctx=await readContext(request,env);
  if (suffix==='/status' && request.method==='GET') return status(request,env,ctx);
  if (suffix==='/config' && ['PUT','DELETE'].includes(request.method)) return saveConfig(request,env,await form(request),ctx);
  if (request.method!=='POST') fail(405,'请求方式无效。');
  const body=await form(request);
  if (suffix==='/disconnect') {
    if (ctx.member.value) await writeConnection(env,ctx.key,null,ctx.member.revision);
    return {ok:true};
  }
  if (!ctx.app) fail(409,'请先由组织管理员配置飞书云文档。');
  if (suffix==='/authorize') return authorize(request,env,ctx);
  if (suffix==='/callback') return callback(request,env,body,ctx);
  if (suffix==='/sdk-auth') return sdkAuth(request,env,body,ctx);
  fail(404,'飞书接口不存在。');
}
async function form(request) {
  const body=await jsonBody(request,8192);
  if (!body || typeof body!=='object' || Array.isArray(body)) fail(400,'请求参数无效。');
  return body;
}
export async function feishuAuthRoutes(request,env,suffix) {
  const headers={'Cache-Control':'no-store'};
  try {return Response.json(await route(request,env,suffix),{headers});}
  catch (error) {
    const known=error instanceof SettingError||error instanceof ApiError;
    return Response.json({error:known?error.message:'飞书连接暂时不可用。'},{status:known?error.status:503,headers});
  }
}
