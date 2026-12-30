import { parseRequestJSON } from './input.mjs';
import {readSetting,writeSetting,settingKey,SettingError} from './configuration.mjs';
import {documentAccessMember} from './organization.mjs';
import {createDocumentGrant,getDocumentGrant,familyKey} from './doc-access.mjs';

const scopeName='documents.read';
const scopes=[scopeName,'offline_access'];
const minute=60_000;
const accessLifetime=10*minute;
const refreshLifetime=30*24*60*minute;
const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
const noStore={'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
const json=(body,status=200)=>Response.json(body,{status,headers:noStore});
class OAuthError extends Error {
  constructor(code,description,status=400){super(description);this.code=code;this.status=status;}
}
function fail(code='invalid_request',description='请求无效或已过期，请重新连接。',status=400){throw new OAuthError(code,description,status);}
function issuer(request,env){
  const origin=new URL(env.QIWU_ORIGIN||request.url).origin;
  const mount=env.QIWU_COOKIE_PATH||'/';
  if(!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(mount))throw new SettingError(503,'服务挂载路径无效。');
  return origin+mount.slice(0,-1);
}
export function docProtectedMetadataURL(request,env){
  // RFC 9728 places the well-known prefix before the full resource path.
  const resource=new URL(issuer(request,env)+'/mcp');
  return resource.origin+'/.well-known/oauth-protected-resource'+resource.pathname;
}
function base64url(bytes){
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
async function hash(text){return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(text))));}

// Separate authenticated envelopes by deployment and use. Anonymous registration
// and authorization requests consume no records in the server's persistent store.
async function seal(env,iss,kind,claims){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode('qiwu-doc-oauth-v1\n'+iss+'\n'+kind)},
    await settingKey(env),encoder.encode(JSON.stringify(claims)));
  return base64url(iv)+'.'+base64url(new Uint8Array(encrypted));
}
async function unseal(env,iss,kind,value){
  if(typeof value!=='string'||value.length>8192||!/^[a-zA-Z0-9_-]{16}\.[a-zA-Z0-9_-]+$/.test(value))return null;
  const key=await settingKey(env);
  try{
    const [iv,bytes]=value.split('.').map(s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0)));
    const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:encoder.encode('qiwu-doc-oauth-v1\n'+iss+'\n'+kind)},key,bytes);
    const claims=JSON.parse(decoder.decode(raw));
    if(claims.exp!==undefined && claims.exp<=Date.now())return null;
    return claims;
  }catch{return null;}
}
async function body(request,type){
  if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!==type || !request.body)
    fail('invalid_request','请求的编码格式无效。',415);
  const reader=request.body.getReader();
  const parts=[];let size=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.length;
    if(size>32*1024){await reader.cancel();fail('invalid_request','请求过大。',413);}
    parts.push(value);
  }
  try{
    const text=decoder.decode(await new Blob(parts).arrayBuffer());
    if(type!=='application/json')return params(new URLSearchParams(text));
    const data=parseRequestJSON(text);
    if(!data||typeof data!=='object'||Array.isArray(data))fail();
    return data;
  }catch{fail();}
}
function params(search){
  const obj=Object.create(null);
  for(const [key,value] of search){if(Object.hasOwn(obj,key))fail();obj[key]=value;}
  return obj;
}
function requestedScopes(value){
  if(value===undefined)return scopeName;
  if(typeof value!=='string')fail('invalid_scope');
  const list=[...new Set(value.split(' ').filter(Boolean))];
  if(!list.includes(scopeName)||list.some(s=>!scopes.includes(s)))fail('invalid_scope','栖物连接仅支持已选文档的只读权限。');
  return list.join(' ');
}
function chatGPTCallback(s){
  return typeof s==='string'&&/^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,160})$/.test(s)&&new URL(s).href===s;
}
// Codex registers its active loopback listener via DCR. Do not accept aliases,
// arbitrary local routes, port substitution, or a mixed web/native client.
function codexCallback(s){
  if(typeof s!=='string')return false;
  const match=/^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback(?:\/[A-Za-z0-9_-]{12})?$/.exec(s);
  return !!match && Number(match[1])>=1024 && Number(match[1])<=65535 && new URL(s).href===s;
}
function safeName(s){
  return typeof s==='string'&&s.length<=60&&s.trim()&&!/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s);
}
async function register(request,env,iss){
  const data=await body(request,'application/json');
  const redirects=data.redirect_uris;
  const native=data.application_type==='native' && data.client_name==='Codex' &&
    Array.isArray(redirects) && redirects.length===1 && codexCallback(redirects[0]);
  if(!native && (!Array.isArray(redirects)||!redirects.length||redirects.length>4||!redirects.every(chatGPTCallback)))
    fail('invalid_redirect_uri','请使用 ChatGPT 官方回调或 Codex 本机登录回调。');
  const auth=data.token_endpoint_auth_method??'none';
  const grants=data.grant_types??['authorization_code','refresh_token'];
  if(auth!=='none'||!Array.isArray(grants)||grants.length>2||!grants.includes('authorization_code')||grants.some(g=>!['authorization_code','refresh_token'].includes(g))||
    (data.response_types!==undefined&&(!Array.isArray(data.response_types)||data.response_types.length!==1||data.response_types[0]!=='code')))
    fail('invalid_client_metadata','仅支持 PKCE 授权码和公开客户端。');
  if(data.client_name!==undefined&&!safeName(data.client_name))fail('invalid_client_metadata');
  const clientName=data.client_name?.trim()||'ChatGPT';
  const allowed=requestedScopes(data.scope??scopes.join(' '));
  const client_id=await seal(env,iss,'client',{clientName,redirects,grants,allowed,provider:native?'codex':'chatgpt'});
  return json({client_id,client_id_issued_at:Math.floor(Date.now()/1000),client_name:clientName,
    ...(native?{application_type:'native'}:{}),redirect_uris:redirects,token_endpoint_auth_method:auth,response_types:['code'],grant_types:grants,scope:allowed},201);
}
function redirected(url){return new Response(null,{status:302,headers:{...noStore,Location:url.href}});}
function callback(flow,iss,fields){
  const url=new URL(flow.redirect);
  for(const [k,v] of Object.entries({...fields,state:flow.state,iss})){if(v!==undefined)url.searchParams.set(k,v);}
  return url;
}
async function authorize(request,env,iss){
  const p=params(new URL(request.url).searchParams);
  const client=await unseal(env,iss,'client',p.client_id);
  if(!client||!client.redirects.includes(p.redirect_uri))fail('invalid_client','客户端或回调地址不匹配。');
  if(typeof p.state!=='string'||!p.state.length||p.state.length>1024||/[\x00-\x1f\x7f]/.test(p.state))fail();
  const flow={sid:crypto.randomUUID(),client:await hash(p.client_id),clientName:client.clientName,redirect:p.redirect_uri,provider:client.provider??'chatgpt',
    state:p.state,challenge:p.code_challenge,refresh:client.grants.includes('refresh_token'),exp:Date.now()+15*minute};
  try{
    if(p.response_type!=='code')fail('unsupported_response_type');
    if((p.response_mode&&p.response_mode!=='query') || p.code_challenge_method!=='S256'||!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge||''))fail();
    if(p.resource!==iss+'/mcp')fail('invalid_target');
    flow.scope=requestedScopes(p.scope);
    if(flow.scope.split(' ').some(s=>!client.allowed.split(' ').includes(s)))fail('invalid_scope');
  }catch(e){
    if(!(e instanceof OAuthError))throw e;
    return redirected(callback(flow,iss,{error:e.code}));
  }
  const landing=new URL(iss+'/');
  landing.searchParams.set('qiwu_consent',await seal(env,iss,'request',flow));landing.hash=flow.provider==='codex'?'codex-access':'documents';
  return redirected(landing);
}
function metadata(iss,resource){
  if(resource)return {resource:iss+'/mcp',authorization_servers:[iss],scopes_supported:scopes,bearer_methods_supported:['header'],resource_name:'栖物云文档'};
  return {issuer:iss,registration_endpoint:iss+'/oauth/register',authorization_endpoint:iss+'/oauth/authorize',token_endpoint:iss+'/oauth/token',
    response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:['none'],
    scopes_supported:scopes,code_challenge_methods_supported:['S256'],authorization_response_iss_parameter_supported:true};
}
function scopeEnv(env,member){return {...env,QIWU_ORG_ID:member.orgId,QIWU_LEGACY_ORG:member.legacy===true};}
async function checkGrant(env,identity){
  const member=await documentAccessMember(env,identity.accountId,identity.organizationId);
  if(!member || member.epoch!==identity.epoch || !await getDocumentGrant(scopeEnv(env,member),member.id,identity.grantId))fail('invalid_grant');
}
function oauthError(error){
  if(error instanceof OAuthError)return json({error:error.code,error_description:error.message},error.status);
  return json({error:'temporarily_unavailable'},503);
}
export async function docOAuthRoutes(request,env){
  try{
    const iss=issuer(request,env),p=new URL(request.url).pathname,mount=new URL(iss).pathname.replace(/\/$/,'');
    if(request.method==='GET'||request.method==='HEAD'){
      const discovery=data=> request.method==='HEAD'
        ? new Response(null,{headers:{...noStore,'Content-Type':'application/json'}})
        : json(data);
      if(p==='/.well-known/oauth-protected-resource'||p==='/.well-known/oauth-protected-resource'+mount+'/mcp'||p==='/.well-known/oauth-protected-resource/mcp')
        return discovery(metadata(iss,true));
      if(p==='/.well-known/oauth-authorization-server'||p==='/.well-known/oauth-authorization-server'+mount)
        return discovery(metadata(iss,false));
      if(p==='/oauth/authorize' && request.method==='GET')return await authorize(request,env,iss);
    }else if(request.method==='POST'){
      if(p==='/oauth/register')return await register(request,env,iss);
      if(p==='/oauth/token')return await token(request,env,iss);
    }
    return json({error:'invalid_request'},405);
  }catch(error){return oauthError(error);}
}

// The normal portal authenticates the browser, enforces membership, and checks
// the active organization header before invoking this consent-only handler.
export async function docConsentRoutes(request,env,member){
  try{
    const url=new URL(request.url),iss=issuer(request,env);
    const info=url.pathname==='/api/doc-access/consent-info'&&request.method==='GET';
    if(!info && (url.pathname!=='/api/doc-access/approve'||request.method!=='POST'))return json({error:'授权操作不存在。'},404);
    if(!info && request.headers.get('Origin')!==url.origin)fail('access_denied','请从当前工作台操作。',403);
    const data=info?params(url.searchParams):await body(request,'application/json');
    const flow=await unseal(env,iss,'request',data.request);
    if(!flow)fail('invalid_request','授权请求已过期，请从原客户端重新连接。');
    const person=await documentAccessMember(env,member.id,env.QIWU_ORG_ID);
    if(!person)fail('access_denied','当前账号无法授权组织文档。',403);
    const cookiePrefix=url.protocol!=='https:'?'':(env.QIWU_COOKIE_PATH||'/')==='/'?'__Host-':'__Secure-';
    const cookie=(request.headers.get('Cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookiePrefix+'qiwu_session='));
    if(!cookie)fail('access_denied','请先登录栖物。',401);
    const binding=await hash(JSON.stringify([flow.sid,person.orgId,person.id,person.epoch,cookie]));
    if(info)return json({clientName:flow.clientName,provider:flow.provider??'chatgpt',resource:iss+'/mcp',scope:flow.scope,redirectOrigin:new URL(flow.redirect).origin,
      redirectHost:new URL(flow.redirect).host,proof:await seal(env,iss,'consent',{binding,exp:flow.exp})});
    const proof=await unseal(env,iss,'consent',data.proof);
    if(!proof || proof.binding!==binding)fail('access_denied','账号、组织或登录状态已变化，请重新打开授权。',403);
    if(data.deny===true)return json({redirect:callback(flow,iss,{error:'access_denied'}).href});
    const key=familyKey(flow.sid);
    const existing=await readSetting(env,key);
    if(existing.value && (existing.value.phase!=='retry'||existing.value.binding!==binding))fail('invalid_request','这次授权已提交，请从原客户端重新连接。',409);
    // Reserve this interaction before creating its grant. One user click cannot
    // create two authorizations, even when two approval requests race.
    const reserved=await writeSetting(env,key,{phase:'pending',binding},existing.revision);
    let grant;
    try{
      grant=await createDocumentGrant(env,person.id,{label:flow.clientName,documentIds:data.documentIds,folderIds:data.folderIds},flow.sid,flow.provider);
    }catch(error){
      await writeSetting(env,key,{phase:'retry',binding},reserved);
      throw error;
    }
    const identity={accountId:person.id,organizationId:person.orgId,grantId:grant.id,epoch:person.epoch};
    const expiresAt=Date.now()+2*minute;
    const row={phase:'code',identity,client:flow.client,redirect:flow.redirect,challenge:flow.challenge,scope:flow.scope,refresh:flow.refresh,expiresAt};
    await writeSetting(env,key,row,reserved);
    const code=await seal(env,iss,'code',{sid:flow.sid,exp:expiresAt});
    return json({redirect:callback(flow,iss,{code}).href});
  }catch(error){
    if(error instanceof OAuthError||error instanceof SettingError)return json({error:error.message},error.status);
    return json({error:'授权服务暂时不可用。'},503);
  }
}

async function token(request,env,iss){
  const p=await body(request,'application/x-www-form-urlencoded');
  if(request.headers.has('Authorization')||p.client_secret!==undefined||!await unseal(env,iss,'client',p.client_id))fail('invalid_client');
  if(p.resource!==undefined && p.resource!==iss+'/mcp')fail('invalid_target');
  const fresh=p.grant_type==='authorization_code';
  if(!fresh && p.grant_type!=='refresh_token')fail('unsupported_grant_type');
  if(fresh && p.resource!==iss+'/mcp')fail('invalid_target');
  const claims=await unseal(env,iss,fresh?'code':'refresh',fresh?p.code:p.refresh_token);
  if(!claims)fail('invalid_grant');
  const key=familyKey(claims.sid),record=await readSetting(env,key),row=record.value;
  if(!row || row.client!==await hash(p.client_id))fail('invalid_grant');
  if(fresh){
    if(row.redirect!==p.redirect_uri || !/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier||'') || row.challenge!==await hash(p.code_verifier))fail('invalid_grant');
  }
  if(p.scope!==undefined && requestedScopes(p.scope)!==row.scope)fail('invalid_scope');
  const replay=(fresh && row.phase==='active')||(!fresh && row.phase==='active'&&claims.generation<row.generation);
  if(replay){
    await writeSetting(env,key,{phase:'revoked'},record.revision);
    fail('invalid_grant');
  }
  if((fresh && row.phase!=='code') || (!fresh && (row.phase!=='active'||!row.refresh||claims.generation!==row.generation)))fail('invalid_grant');
  await checkGrant(env,row.identity);
  const generation=(row.generation||0)+1;
  const now=Date.now();
  const expiresAt=now+(row.refresh?refreshLifetime:accessLifetime);
  try{await writeSetting(env,key,{...row,phase:'active',generation,expiresAt},record.revision);}
  catch(error){if(error.status===409)fail('invalid_grant');throw error;}
  const access=await seal(env,iss,'access',{sid:claims.sid,aud:iss+'/mcp',scope:scopeName,exp:now+accessLifetime});
  const refresh=row.refresh?await seal(env,iss,'refresh',{sid:claims.sid,generation,exp:now+refreshLifetime}):undefined;
  return json({access_token:access,token_type:'Bearer',expires_in:accessLifetime/1000,scope:row.scope,refresh_token:refresh});
}
export async function resolveDocAccessToken(request,env){
  const match=/^Bearer ([\w.-]+)$/i.exec(request.headers.get('Authorization')||'');
  if(!match)return null;
  const iss=issuer(request,env),claims=await unseal(env,iss,'access',match[1]);
  if(!claims||claims.aud!==iss+'/mcp'||claims.scope!==scopeName)return null;
  const {value}=await readSetting(env,familyKey(claims.sid));
  return value?.phase==='active'?value.identity:null;
}
