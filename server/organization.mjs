import { readSetting, writeSetting, SettingError } from './configuration.mjs';
import { parseRequestJSON } from './input.mjs';
import { requestEmailCode, verifyEmailCode, emailOwner, claimEmail, mailboxLimitKey } from './email.mjs';
import { clientAddress } from './client-address.mjs';

const directoryKey = 'organization-v1';
const defaultPermissions = ['files', 'repositories', 'documents'];
const features = [...defaultPermissions, 'projects.publish', 'projects.accept'];
const encoder = new TextEncoder();
const sessionSeconds = 12 * 60 * 60;
const rememberedSessionSeconds = 30 * 24 * 60 * 60;
const presenceLeaseMs = 90_000;
const presenceWriteGapMs = 20_000;
const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ticketPattern = new RegExp('^(' + uuidPattern + ')\\.([A-Za-z0-9_-]{43})$');
const hashIterations = 100000;

function invalid(message, status = 400) { throw new SettingError(status, message); }
function reply(data, status = 200, cookie) {
  const headers = { 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff', 'Vary':'Cookie' };
  if (cookie) headers['Set-Cookie'] = cookie;
  if (status===429 && Number.isSafeInteger(data.retryAfter)) headers['Retry-After']=String(data.retryAfter);
  return Response.json(data, {status, headers});
}

async function payload(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') invalid('请以 JSON 提交账号信息。',415);
  const limit = 8192;
  if (Number(request.headers.get('Content-Length')) > limit) invalid('提交的账号信息过大。',413);
  const reader = request.body?.getReader();
  if (!reader) invalid('缺少账号信息。');
  const buffer = new Uint8Array(limit);
  let offset = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      if (offset + value.length > limit) {
        void reader.cancel().catch(()=>{});
        invalid('提交的账号信息过大。',413);
      }
      buffer.set(value,offset); offset += value.length;
    }
    return parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,offset)));
  } catch (error) {
    if (error instanceof SettingError) throw error;
  } finally { reader.releaseLock(); }
  invalid('提交的账号信息格式无效。');
}

function username(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(name)) invalid('登录名须为 3 至 40 位，可使用英文字母、数字、点、下划线和短横线。');
  return name;
}
function label(value,max,title,required) {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) invalid(title+'格式无效。');
  return value.trim();
}
function strongPassword(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || !value.trim()) invalid('密码须为 12 至 128 个字符。');
  return value;
}
function grants(value) {
  if (!Array.isArray(value) || value.some(item=>!features.includes(item))) invalid('功能权限无效。');
  return features.filter(item=>value.includes(item));
}
// Account fields are single-line text unless their route explicitly accepts
// another type. Validate before trimming. Passwords remain opaque strings.
const invalidAccountText = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}\u200B\uFEFF]/u;
function checkFields(body, allowed) {
  for (const [key,value] of Object.entries(body)) {
    if (!allowed.includes(key)) invalid('提交了不支持的账号字段。');
    // These have route-specific boolean or array validators.
    if (['rememberMe','isAdmin','allowDirectJoin','permissions','memberIds'].includes(key)) continue;
    if (key==='organizationId' && value===null) continue; // Switch to personal space.
    if (typeof value!=='string') invalid('账号字段类型无效。');
    if (!['password','newPassword','currentPassword'].includes(key) && invalidAccountText.test(value))
      invalid('账号信息请使用单行文字，避免控制字符。');
  }
}
function b64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))); }
function bytes(text) { return Uint8Array.from(atob(text), c=>c.charCodeAt(0)); }
async function digest(text) { return b64(await crypto.subtle.digest('SHA-256',encoder.encode(text))); }
async function derive(password,salt) {
  const key = await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',iterations:hashIterations,salt},key,256));
}
async function verifier(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return {salt:b64(salt),hash:b64(await derive(strongPassword(password),salt))};
}
async function matches(password,hash) {
  if (typeof password !== 'string' || !password.length || password.length > 128) return false;
  const actual = await derive(password,hash ? bytes(hash.salt) : new Uint8Array(16));
  const expected = hash ? bytes(hash.hash) : new Uint8Array(32);
  let mismatch = 0;
  for (let i=0;i<32;i++) mismatch |= actual[i] ^ expected[i];
  return Boolean(hash) && mismatch === 0;
}

const platformKey='org-platform-v2';
const legacyKey='legacy';
const uuidRE=new RegExp('^'+uuidPattern+'$');
function accountKey(id) { return 'org-account-'+id; }
function groupKey(id) {
  if (id===legacyKey) return 'org-team-legacy';
  if (typeof id!=='string' || !uuidRE.test(id)) invalid('组织编号无效。');
  return 'org-team-'+id.slice(-12);
}
function memberRecord(id,status='active',position='',isAdmin=false,permissions=defaultPermissions) {
  return {id,status,position,isAdmin,permissions:[...permissions]};
}
async function loginId(env,name) {
  const input=encoder.encode('qiwu.account.v2\0'+env.QIWU_CONFIG_KEY+'\0'+name);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',input)),v=>v.toString(16).padStart(2,'0')).join('');
  return [hash.slice(0,8),hash.slice(8,12),'4'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
}
async function ensureRecord(env,key,value) {
  try { await writeSetting(env,key,value,null);return value; }
  catch(error) { if(error.status!==409) throw error;return (await readSetting(env,key)).value; }
}
async function platform(env) {
  const existing=await readSetting(env,platformKey);
  if(existing.value)return existing.value;
  const old=(await readSetting(env,directoryKey)).value||[];
  const stagedLegacy=(await readSetting(env,groupKey(legacyKey))).value;
  const saved=await Promise.all(['cos','repo-github','repo-gitee','tencent-documents'].map(k=>readSetting(env,k)));
  const configured=Boolean(env.COS_BUCKET || env.S3_BUCKET || saved[0].value || saved[1].value || saved[2].value || saved[3].value?.items?.length);
  let hasLegacy=Boolean(stagedLegacy?.legacy && stagedLegacy.id===legacyKey) || configured || old.length>1 || old.some(u=>u.username!=='admin'||!u.mustChangePassword);
  if(!hasLegacy && env.BUCKET?.list) {
    const first=await env.BUCKET.list({limit:1});
    hasLegacy=Boolean(first.objects?.length);
  }
  if(hasLegacy) {
    const adminId=old.find(u=>u.username==='admin')?.id||await loginId(env,'admin');
    const members=old.map(u=>memberRecord(u.id,u.status,u.position,Boolean(u.isAdmin),u.permissions||defaultPermissions));
    // A deployment with only pre-account data needs a trusted custodian. An
    // existing membership list always retains its original administrators.
    if(!members.length)members.push(memberRecord(adminId,'active','',true));
    const ownerId=members.find(m=>m.status==='active'&&m.isAdmin)?.id || adminId;
    await ensureRecord(env,groupKey(legacyKey),{id:legacyKey,name:'原工作台组织',code:crypto.randomUUID().slice(-12).toUpperCase(),
      legacy:true,allowDirectJoin:false,ownerId,members});
  }
  return ensureRecord(env,platformKey,{hasLegacy,oldAccounts:old.length>0});
}
async function originalAccount(env,id,name) {
  const meta=await platform(env);
  if(!meta.oldAccounts)return null;
  const old=(await readSetting(env,directoryKey)).value||[];
  return old.find(u=>id?u.id===id:u.username===name)||null;
}
async function legacyAccount(env,old) {
  const {hasLegacy}=await platform(env);
  const {id,username,displayName,createdAt,epoch,verifier,mustChangePassword}=old;
  // The old account status described access to the single studio. Keep pending
  // or suspended access isolated there, without granting a platform-wide role.
  return ensureRecord(env,accountKey(id),{id,username,displayName,createdAt,epoch:old.status==='active'?epoch:crypto.randomUUID(),verifier,mustChangePassword,
    groups:hasLegacy?[legacyKey]:[],legacyHome:hasLegacy});
}
async function byId(env,id) {
  const value=(await readSetting(env,accountKey(id))).value;
  if(value){
    if(value.id!==id)invalid('账户记录无法验证，请联系部署管理员。',503);
    return settleEmail(env,value);
  }
  const old=await originalAccount(env,id,null);
  return old?legacyAccount(env,old):null;
}
async function byName(env,name) {
  const id=await loginId(env,name);
  const fresh=(await readSetting(env,accountKey(id))).value;
  if(fresh){
    if(fresh.id!==id||fresh.username!==name)invalid('账户记录无法验证，请联系部署管理员。',503);
    return settleEmail(env,fresh);
  }
  const old=await originalAccount(env,null,name);
  if(old)return byId(env,old.id);
  if(name!=='admin')return null;
  const pw=env.QIWU_BOOTSTRAP_PASSWORD;
  if(typeof pw!=='string'||pw.length<12||pw.length>128||!pw.trim())invalid('服务端尚未配置初始管理员凭据。',503);
  const {hasLegacy}=await platform(env);
  return ensureRecord(env,accountKey(id),{id,username:'admin',displayName:'管理员',verifier:await verifier(pw),
    mustChangePassword:true,epoch:crypto.randomUUID(),createdAt:new Date().toISOString(),groups:hasLegacy?[legacyKey]:[],legacyHome:hasLegacy});
}
function groupSummary(group) {
  const {id,name,code,legacy,allowDirectJoin}=group;
  return {id,name,code,legacy:legacy===true,allowDirectJoin};
}
function matchesGroup(group,id) {
  return group?.id===id && (id===legacyKey ? group.legacy===true :
    !group.legacy && uuidRE.test(id) && group.code===id.slice(-12).toUpperCase());
}
export async function getGroup(env,id) {
  const group=(await readSetting(env,groupKey(id))).value;
  return matchesGroup(group,id)?group:null;
}
export async function documentAccessMember(env,accountId,organizationId) {
  const [account,group]=await Promise.all([byId(env,accountId),getGroup(env,organizationId)]);
  if(!account || account.disabled || account.mustChangePassword)return null;
  const member=group?.members.find(row=>row.id===accountId && row.status==='active');
  if(!member || !(member.isAdmin || member.permissions.includes('documents')))return null;
  return {id:account.id,orgId:group.id,isAdmin:member.isAdmin,legacy:group.legacy===true,epoch:account.epoch};
}
export async function activeOrganizationMembers(env,orgId,ids) {
  const group=await getGroup(env,orgId);
  if(!group)invalid('组织不存在。',404);
  const requested=ids===undefined?null:new Set(Array.isArray(ids)?ids:[ids]);
  const active=group.members.filter(m=>m.status==='active' && (!requested || requested.has(m.id)));
  const members=await Promise.all(active.map(async member=>{
    const account=await byId(env,member.id);
    return account?{id:member.id,displayName:account.displayName,position:member.position}:null;
  }));
  return members.filter(Boolean);
}
async function groupByCode(env,input) {
  const code=typeof input==='string'?input.trim().toUpperCase():'';
  if(uuidRE.test(code.toLowerCase()))return getGroup(env,code.toLowerCase());
  if(!/^[A-F0-9]{12}$/.test(code))invalid('请输入完整组织号或邀请码。');
  const group=(await readSetting(env,'org-team-'+code.toLowerCase())).value;
  if(group && !group.legacy && group.code===code && matchesGroup(group,group.id))return group;
  if((await platform(env)).hasLegacy) {
    const legacy=await getGroup(env,legacyKey);
    if(legacy?.code===code)return legacy;
  }
  return null;
}
function publicMember(account,member) {
  const {id,username,displayName,createdAt}=account;
  return {id,username,displayName,createdAt,status:member.status,isAdmin:member.isAdmin,
    permissions:member.isAdmin?[...features]:member.permissions,position:member.position};
}
async function memberships(env,account,ids) {
  const choices=await Promise.all(ids.map(async id=>{
    const group=await getGroup(env,id);
    const member=group?.members.find(m=>m.id===account.id);
    return member?{...groupSummary(group),...member,id:group.id,isOwner:group.ownerId===account.id}:null;
  }));
  return choices.filter(Boolean);
}
function userView(account,organizations,selected) {
  const active=organizations.find(g=>g.id===selected && g.status==='active')||null;
  const shell=publicMember(account,active||memberRecord(account.id,'active','',false,[]));
  return {...shell,id:account.id,status:'active',mustChangePassword:account.mustChangePassword,emailMasked:account.emailMasked||null,
    activeOrganization:active?groupSummary(active):null,organizations,
    isOwner:active?.isOwner||false};
}
async function view(env,account,selected,includeGroups=true) {
  const ids=includeGroups ? account.groups : (selected?[selected]:[]);
  return userView(account,await memberships(env,account,ids),selected);
}

async function update(env,key,read,change) {
  for (let attempt=0;attempt<6;attempt++) {
    const {value,revision} = await read();
    const next = change(value);
    try { await writeSetting(env,key,next,revision); return next; }
    catch (error) {
      if (error.status!==409) throw error;
    }
  }
  invalid('其他请求正在处理相同记录，请稍后重试。',409);
}
function readRecord(env,key) { return ()=>readSetting(env,key); }
// A verified intent is durable before claiming the unique email index. Both
// halves can finish on a retry after a lost write acknowledgement. A failed
// claim never changes an existing password or makes a new account usable.
async function settleEmail(env,account) {
  const stage=account?.emailStage;
  if(!stage)return account;
  let claimed=true;
  try{await claimEmail(env,stage.emailKey,account.id);}
  catch(error){if(error.status!==409)throw error;claimed=false;}
  const key=accountKey(account.id);
  return update(env,key,readRecord(env,key),current=>{
    if(current?.emailStage?.attempt!==stage.attempt)return current;
    if(!claimed && current.registrationPending)return null;
    const {emailStage,registrationPending,...ready}=current;
    if(claimed){ready.emailKey=stage.emailKey;ready.emailMasked=stage.emailMasked;}
    return ready;
  });
}
async function throttle(env,subject,limit,windowMs) {
  // Hash into a fixed number of slots so arbitrary usernames cannot grow storage
  // without bound. Count an attempt before checking its password, including races.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(subject)));
  const slot = 'org-limit-'+hash[0].toString(16).padStart(2,'0')+(hash[1]>>4).toString(16);
  const now = Date.now();
  await update(env,slot,readRecord(env,slot),value=>{
    const counters = (value || []).filter(row=>row.until>now);
    const id = b64(hash);
    const row = counters.find(item=>item.id===id);
    if (row && row.count>=limit) {
      const retryAfter=Math.max(1,Math.ceil((row.until-now)/1000));
      throw Object.assign(new SettingError(429,'尝试过于频繁，请稍后再试。'),{retryAfter});
    }
    if (row) row.count++;
    else counters.push({id,count:1,until:now+windowMs});
    return counters;
  });
}

function cookieScope(env) {
  const path = env.QIWU_COOKIE_PATH || '/';
  if (typeof path!=='string' || path.length>256 || !/^\/[A-Za-z0-9._~%/-]*$/.test(path)) invalid('服务端 Cookie 路径配置无效。',503);
  return path;
}
function cookieName(request,env) {
  if (new URL(request.url).protocol!=='https:') return 'qiwu_session';
  return cookieScope(env)==='/' ? '__Host-qiwu_session' : '__Secure-qiwu_session';
}
function cookie(request,env,value,age) {
  const secure = new URL(request.url).protocol==='https:' ? '; Secure' : '';
  return cookieName(request,env)+'='+value+'; Path='+cookieScope(env)+'; HttpOnly; SameSite=Strict; Max-Age='+age+secure;
}
function ticket(request,env) {
  const prefix = cookieName(request,env)+'=';
  const values = (request.headers.get('Cookie')||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(prefix));
  // The Cookie header does not identify which path or domain supplied each
  // value. Never select a session based on browser ordering.
  return values.length===1 ? values[0].slice(prefix.length).match(ticketPattern) : null;
}

function rememberedLoginDeadline(rememberMe) {
  if(rememberMe!==undefined && typeof rememberMe!=='boolean')invalid('自动登录选项无效。');
  return rememberMe ? Date.now()+rememberedSessionSeconds*1000 : undefined;
}

// Older records contain only session rows, oldest login first. Preserve the
// most recent recorded organization when the next session mutation upgrades one.
function sessionState(value) {
  if(value && !Array.isArray(value))return value;
  const sessions=value||[];
  return {sessions,lastOrganizationId:sessions.findLast(row=>row.organizationId)?.organizationId??null};
}
async function session(request,env,includeRecord=false) {
  const parts=ticket(request,env);
  if(!parts)return null;
  const token=await digest(parts[2]),id=parts[1];
  const [account,list]=await Promise.all([byId(env,id),readSetting(env,'org-sessions-'+id)]);
  if(!account||account.disabled)return null;
  const row=sessionState(list.value).sessions.find(s=>s.token===token&&s.epoch===account.epoch&&s.until>Date.now());
  if(!row)return null;
  return {account,token,selected:row.organizationId===undefined?(account.legacyHome?legacyKey:null):row.organizationId,
    rememberUntil:row.remembered===true?row.until:undefined,
    ...(includeRecord ? {record:list} : {})};
}
export async function authenticatedUser(request,env) {
  const s=await session(request,env);
  return s?view(env,s.account,s.selected,false):null;
}
async function startSession(request,env,account,{organizationId,status=200,rememberUntil}={}) {
  const key='org-sessions-'+account.id;
  const secret=b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  const [token,organizations]=await Promise.all([digest(secret),memberships(env,account,account.groups)]);
  const active=organizations.filter(group=>group.status==='active').map(group=>group.id);
  const now=Date.now();
  const until=rememberUntil ?? now+sessionSeconds*1000;
  const next=await update(env,key,readRecord(env,key),value=>{
    const state=sessionState(value);
    let selected=organizationId;
    if(selected===undefined){
      selected=active.includes(state.lastOrganizationId)?state.lastOrganizationId:(active[0]??null);
      state.lastOrganizationId=selected;
    }else if(!active.includes(selected)){
      selected=null;
    }
    state.sessions=state.sessions.filter(s=>s.epoch===account.epoch&&s.until>now).slice(-15);
    state.sessions.push({token,epoch:account.epoch,until,organizationId:selected,...(rememberUntil!==undefined && {remembered:true})});
    return state;
  });
  const user=userView(account,organizations,next.sessions.at(-1).organizationId);
  const maxAge=Math.max(0,Math.ceil((until-now)/1000));
  return reply({user},status,cookie(request,env,account.id+'.'+secret,maxAge));
}
async function select(env,s,id) {
  const key='org-sessions-'+s.account.id;
  await update(env,key,readRecord(env,key),value=>{
    const state=sessionState(value);
    const entry=state.sessions.find(r=>r.token===s.token&&r.epoch===s.account.epoch&&r.until>Date.now());
    if(!entry)invalid('登录已失效。',401);
    if(entry.organizationId!==id)delete entry.presenceUntil;
    entry.organizationId=id;
    if(id)state.lastOrganizationId=id;
    return state;
  });
  s.selected=id;
}
async function patchAccount(env,s,change) {
  const key=accountKey(s.account.id);
  s.account=await update(env,key,readRecord(env,key),account=>{
    if(!account||account.disabled||account.epoch!==s.account.epoch)invalid('登录已失效。',401);
    change(account);return account;
  });
}
async function remember(env,s,id) {
  if(!s.account.groups.includes(id))await patchAccount(env,s,a=>{
    if(!a.groups.includes(id))a.groups.push(id);
  });
}
function activeMember(group,id,admin=false) {
  const member=group?.members.find(m=>m.id===id);
  if(!member||member.status!=='active')invalid('当前账号没有该组织的访问权限。',403);
  if(admin&&!member.isAdmin)invalid('此操作仅限本组织管理员。',403);
  return member;
}
function requireContext(request,s) {
  if(!s.selected || request.headers.get('X-Qiwu-Organization')!==s.selected)invalid('当前组织已变化，请重新选择组织。',409);
}

async function renewPresence(env,s) {
  const key='org-sessions-'+s.account.id;
  let record=s.record;
  for(let attempt=0;attempt<6;attempt++){
    const now=Date.now();
    const state=sessionState(record.value);
    const entry=state.sessions.find(row=>row.token===s.token && row.epoch===s.account.epoch && row.until>now);
    if(!entry)invalid('登录已失效。',401);
    const org=entry.organizationId===undefined?(s.account.legacyHome?legacyKey:null):entry.organizationId;
    if(org!==s.selected)invalid('当前组织已变化，请重新选择组织。',409);
    // All tabs sharing a login reuse one lease. CAS also prevents a delayed
    // heartbeat from recreating a signed-out session or undoing a workspace switch.
    if(entry.presenceUntil>now+presenceLeaseMs-presenceWriteGapMs)return;
    entry.organizationId=org;
    entry.presenceUntil=now+presenceLeaseMs;
    try{await writeSetting(env,key,state,record.revision);return;}
    catch(error){if(error.status!==409)throw error;}
    record=await readSetting(env,key);
  }
  invalid('在线状态正在更新，请稍后重试。',409);
}

async function memberOnline(env,s,id) {
  const own=id===s.account.id;
  const record=own?s.record:await readSetting(env,'org-sessions-'+id);
  const now=Date.now();
  const leases=sessionState(record.value).sessions.filter(row=>
    row.organizationId===s.selected && row.until>now && row.presenceUntil>now);
  if(!leases.length)return false;
  // Check the account epoch only for a live lease. Password rotation or global
  // disable can invalidate a group of sessions before their individual expiry.
  const account=own?s.account:(await readSetting(env,accountKey(id))).value;
  return Boolean(account?.id===id && !account.disabled && !account.mustChangePassword &&
    !account.registrationPending && leases.some(row=>row.epoch===account.epoch));
}

async function presence(request,env,s,path) {
  requireContext(request,s);
  if(request.method!=='POST')invalid('请使用 POST 查询或更新在线状态。',405);
  const group=await getGroup(env,s.selected);
  activeMember(group,s.account.id);
  const data=await payload(request);
  if(path==='presence/heartbeat'){
    checkFields(data,[]);
    await renewPresence(env,s);
    return reply({ok:true});
  }
  checkFields(data,['memberIds']);
  const ids=data.memberIds;
  if(!Array.isArray(ids) || ids.length>32 || ids.some(id=>typeof id!=='string' || !uuidRE.test(id)))invalid('每次最多查询 32 位成员，请提交有效的成员编号。');
  const active=new Set(group.members.filter(m=>m.status==='active').map(m=>m.id));
  const selected=[...new Set(ids)].filter(id=>active.has(id));
  const statuses=await Promise.all(selected.map(async id=>({id,online:await memberOnline(env,s,id)})));
  return reply({statuses});
}
async function mutateGroup(env,id,change) {
  const key=groupKey(id);
  return update(env,key,readRecord(env,key),group=>{
    if(!matchesGroup(group,id))invalid('组织不存在。',404);
    change(group);return group;
  });
}
async function createGroup(request,env,s) {
  const data=await payload(request);
  checkFields(data,['name','position','allowDirectJoin']);
  const name=label(data.name,64,'组织名称',true),position=label(data.position??'',32,'岗位',false);
  if(data.allowDirectJoin!==undefined&&typeof data.allowDirectJoin!=='boolean')invalid('加入方式无效。');
  await throttle(env,'create-group:'+s.account.id,25,60*60*1000);
  const reserved=(await platform(env)).hasLegacy?(await getGroup(env,legacyKey))?.code:null;
  for(let attempt=0;attempt<6;attempt++){
    const id=crypto.randomUUID(),code=id.slice(-12).toUpperCase(),key=groupKey(id);
    if(code===reserved || (await readSetting(env,key)).value)continue;
    const group={id,code,name,allowDirectJoin:data.allowDirectJoin===true,ownerId:s.account.id,
      members:[memberRecord(s.account.id,'active',position,true)]};
    // Remember the full UUID before the group commit so a lost reply never
    // strands a created group. It confers no rights without a matching member.
    await remember(env,s,id);
    try{await writeSetting(env,key,group,null);}
    catch(error){
      if(error.status===409)continue;
      const saved=await getGroup(env,id);
      if(!saved || saved.ownerId!==s.account.id)throw error;
    }
    await select(env,s,id);
    return reply({user:await view(env,s.account,id)},201);
  }
  invalid('组织号分配冲突，请重试。',409);
}
const inviteLife=7*24*60*60*1000;
const invitePattern=new RegExp('^('+uuidPattern+')\\.('+uuidPattern+')$');
function checkInvite(group,token) {
  const invite=group?.invitation;
  if(!invite || invite.until<=Date.now() || token!==group.inviteKey+'.'+invite.secret)
    invalid('邀请链接已失效，请向组织管理员索取新链接。',410);
}
async function invitedGroup(env,token) {
  const match=typeof token==='string' && invitePattern.exec(token);
  if(!match)invalid('邀请链接格式无效。');
  const link=(await readSetting(env,'org-invite-'+match[1])).value;
  const group=link ? await getGroup(env,link.organizationId) : null;
  checkInvite(group,token);
  return group;
}
async function inviteAdmin(request,env,s) {
  requireContext(request,s);
  const revoke=request.method==='DELETE',data=await payload(request);
  checkFields(data,revoke?['token']:[]);
  const group=await mutateGroup(env,s.selected,g=>{
    activeMember(g,s.account.id,true);
    if(revoke){
      checkInvite(g,data.token);
      delete g.invitation;
    }else if(!g.invitation || g.invitation.until<=Date.now()){
      g.inviteKey??=crypto.randomUUID();
      g.invitation={secret:crypto.randomUUID(),until:Date.now()+inviteLife};
    }
  });
  if(revoke)return reply({ok:true});
  // A stable opaque lookup per organization keeps the permanent join code out of the URL.
  const key='org-invite-'+group.inviteKey;
  const mapping=(await readSetting(env,key)).value || await ensureRecord(env,key,{organizationId:group.id});
  if(mapping?.organizationId!==group.id)invalid('邀请链接暂时无法创建，请稍后重试。',503);
  return reply({token:group.inviteKey+'.'+group.invitation.secret,expiresAt:group.invitation.until});
}
async function joinGroup(request,env,s) {
  const data=await payload(request);
  const byInvitation=Object.hasOwn(data,'token');
  checkFields(data,[byInvitation?'token':'code','position']);
  const position=label(data.position??'',32,'岗位',false);
  await throttle(env,'join:'+s.account.id,40,10*60*1000);
  const found=byInvitation?await invitedGroup(env,data.token):await groupByCode(env,data.code);
  if(!found)invalid('未找到该组织，请核对组织号。',404);
  await remember(env,s,found.id);
  const group=await mutateGroup(env,found.id,g=>{
    if(byInvitation)checkInvite(g,data.token);
    const member=g.members.find(m=>m.id===s.account.id);
    if(member?.status==='disabled')invalid('组织已停用该成员资格，请联系组织管理员。',403);
    if(!member)g.members.push(memberRecord(s.account.id,g.allowDirectJoin?'active':'pending',position));
  });
  if(group.members.find(m=>m.id===s.account.id).status==='active')await select(env,s,group.id);
  const member=group.members.find(m=>m.id===s.account.id);
  return reply({user:await view(env,s.account,s.selected),joinStatus:member.status});
}
async function manage(request,env,s,path) {
  requireContext(request,s);
  const id=s.selected,method=request.method;
  const group=await getGroup(env,id);
  activeMember(group,s.account.id,true);
  if(path==='users' && method==='GET') {
    const rows=await Promise.all(group.members.map(async m=>{
      const user=await byId(env,m.id);
      return user?{...publicMember(user,m),assignedPermissions:m.permissions,isOwner:m.id===group.ownerId}:null;
    }));
    return reply({users:rows.filter(Boolean)});
  }
  if(path==='organization' && method==='PATCH') {
    const data=await payload(request);checkFields(data,['name','allowDirectJoin']);
    const patch={};
    if('name' in data)patch.name=label(data.name,64,'组织名称',true);
    if('allowDirectJoin' in data){
      if(typeof data.allowDirectJoin!=='boolean')invalid('加入方式无效。');patch.allowDirectJoin=data.allowDirectJoin;
    }
    await mutateGroup(env,id,g=>{activeMember(g,s.account.id,true);Object.assign(g,patch);});
    return reply({user:await view(env,s.account,id)});
  }
  const match=path.match(new RegExp('^users/('+uuidPattern+')$'));
  if(!match||method!=='PATCH')invalid('此操作不可用。',405);
  const targetId=match[1],data=await payload(request);
  checkFields(data,['position','status','isAdmin','permissions']);
  const patch={};
  if('position' in data)patch.position=label(data.position,32,'岗位',false);
  if('status' in data){
    if(!['active','pending','disabled'].includes(data.status))invalid('成员状态无效。');
    patch.status=data.status;
  }
  if('isAdmin' in data){
    if(typeof data.isAdmin!=='boolean')invalid('管理员设置无效。');
    patch.isAdmin=data.isAdmin;
  }
  if('permissions' in data)patch.permissions=grants(data.permissions);
  const result=await mutateGroup(env,id,g=>{
    activeMember(g,s.account.id,true);
    const member=g.members.find(m=>m.id===targetId);
    if(!member)invalid('该成员不在当前组织。',404);
    Object.assign(member,patch);
    const admins=g.members.filter(m=>m.status==='active'&&m.isAdmin);
    if(!admins.length)invalid('组织至少需要一名启用的管理员。',409);
    if(!admins.some(m=>m.id===g.ownerId))g.ownerId=admins[0].id;
  });
  return reply({user:{...publicMember(await byId(env,targetId),result.members.find(m=>m.id===targetId)),isOwner:result.ownerId===targetId}});
}


async function register(request,env) {
  const data=await payload(request);
  checkFields(data,['username','displayName','password','position','email','challengeId','code']);
  const name=username(data.username),displayName=label(data.displayName,64,'显示名称',true);
  if(Object.hasOwn(data,'position'))label(data.position,32,'岗位',false);
  strongPassword(data.password);
  const address=clientAddress(env.QIWU_CLIENT_ADDRESS);
  const subject=address ? 'register:'+address : 'register-mail:'+await mailboxLimitKey(env,data.email);
  await throttle(env,subject,25,30*60*1000);
  const verified=await verifyEmailCode(env,{email:data.email,challengeId:data.challengeId,code:data.code,purpose:'register'});
  const unavailable='无法使用这组注册信息，请尝试登录或更换信息。';
  if(name==='admin'||await byName(env,name)||await emailOwner(env,verified.emailKey))invalid(unavailable,409);
  const id=await loginId(env,name),key=accountKey(id);
  const previous=await readSetting(env,key);
  if(previous.value)invalid(unavailable,409);
  const account={id,username:name,displayName,verifier:await verifier(data.password),mustChangePassword:false,
    createdAt:new Date().toISOString(),epoch:crypto.randomUUID(),groups:[],
    registrationPending:true,emailStage:{...verified,attempt:crypto.randomUUID()}};
  try {await writeSetting(env,key,account,previous.revision);}
  catch(error){
    if(error.status===409)invalid(unavailable,409);
    const saved=(await readSetting(env,key)).value;
    if(saved?.id!==id || saved.username!==name || saved.epoch!==account.epoch)throw error;
  }
  const ready=await settleEmail(env,account);
  if(ready?.epoch!==account.epoch || ready.emailKey!==verified.emailKey)invalid(unavailable,409);
  return startSession(request,env,ready,{organizationId:null,status:201});
}
async function sendEmailChallenge(request,env) {
  const data=await payload(request);
  checkFields(data,['email','purpose']);
  if(!['register','login','bind'].includes(data.purpose))invalid('验证码用途无效。');
  let accountId;
  if(data.purpose==='bind'){
    const s=await session(request,env);
    if(!s)invalid('请先登录栖物。',401);
    if(s.account.mustChangePassword)invalid('请先修改初始密码。',403);
    if(s.account.emailKey)invalid('账号已绑定邮箱。',409);
    accountId=s.account.id;
  }
  return reply(await requestEmailCode(env,{email:data.email,purpose:data.purpose,accountId}));
}
async function emailLogin(request,env) {
  const data=await payload(request);
  checkFields(data,['email','challengeId','code','rememberMe']);
  const rememberUntil=rememberedLoginDeadline(data.rememberMe);
  const {emailKey}=await verifyEmailCode(env,{...data,purpose:'login'});
  const id=await emailOwner(env,emailKey);
  const account=id?await byId(env,id):null;
  if(!account || account.disabled || account.emailKey!==emailKey)invalid('无法使用该验证码登录。',401);
  return startSession(request,env,account,{rememberUntil});
}
async function bindEmail(request,env,s) {
  if(s.account.emailKey)invalid('账号已绑定邮箱。',409);
  const data=await payload(request);
  checkFields(data,['email','challengeId','code','currentPassword']);
  await throttle(env,'bind-email:'+s.account.id,15,15*60*1000);
  if(!await matches(data.currentPassword,s.account.verifier))invalid('当前密码不正确。',401);
  const verified=await verifyEmailCode(env,{email:data.email,challengeId:data.challengeId,code:data.code,purpose:'bind',accountId:s.account.id});
  await patchAccount(env,s,account=>{
    if(account.emailKey||account.emailStage)invalid('账号绑定状态已变化，请刷新。',409);
    account.emailStage={...verified,attempt:crypto.randomUUID()};
  });
  s.account=await settleEmail(env,s.account);
  if(s.account.emailKey!==verified.emailKey)invalid('邮箱绑定失败，请核对账号信息。',409);
  return reply({user:await view(env,s.account,s.selected)});
}
export async function organizationRoutes(request,env) {
  try {
    const url=new URL(request.url),method=request.method;
    if(!url.pathname.startsWith('/api/org/'))invalid('接口不存在。',404);
    const path=url.pathname.slice('/api/org/'.length);
    if(method!=='GET' && request.headers.get('Origin')!==url.origin)invalid('请从当前站点提交请求。',403);
    if(path==='register'&&method==='POST')return await register(request,env);
    if(path==='email/code'&&method==='POST')return await sendEmailChallenge(request,env);
    if(path==='email/login'&&method==='POST')return await emailLogin(request,env);
    if(path==='login'&&method==='POST'){
      const data=await payload(request);
      checkFields(data,['username','password','rememberMe']);
      const name=username(data.username);
      const rememberUntil=rememberedLoginDeadline(data.rememberMe);
      const address=clientAddress(env.QIWU_CLIENT_ADDRESS);
      if(address)await throttle(env,'address:'+address,80,5*60*1000);
      await throttle(env,'login:'+name,16,10*60*1000);
      const account=await byName(env,name);
      if(!await matches(data.password,account?.verifier))invalid('登录名或密码不正确。',401);
      if(account.disabled)invalid('该账号已停用。',403);
      return await startSession(request,env,account,{rememberUntil});
    }
    if(path==='logout'&&method==='POST'){
      const parts=ticket(request,env);
      if(parts){
        const key='org-sessions-'+parts[1],token=await digest(parts[2]);
        if(sessionState((await readSetting(env,key)).value).sessions.some(r=>r.token===token)){
          await update(env,key,readRecord(env,key),value=>{
            const state=sessionState(value);
            state.sessions=state.sessions.filter(r=>r.token!==token&&r.until>Date.now());
            return state;
          });
        }
      }
      return reply({ok:true},200,cookie(request,env,'',0));
    }
    const isPresence=path==='presence/heartbeat'||path==='presence/query';
    const s=await session(request,env,isPresence);
    if(path==='session'&&method==='GET')return reply({user:s?await view(env,s.account,s.selected):null});
    if(path==='invitation/preview'&&method==='POST'){
      const data=await payload(request);checkFields(data,['token']);
      const group=await invitedGroup(env,data.token);
      const member=s && group.members.find(m=>m.id===s.account.id);
      return reply({name:group.name,allowDirectJoin:group.allowDirectJoin,expiresAt:group.invitation.until,membership:member?.status||null});
    }
    if(!s)invalid('请先登录栖物。',401);
    if(path==='password'&&method==='POST'){
      const data=await payload(request);checkFields(data,['currentPassword','newPassword']);
      await throttle(env,'password:'+s.account.id,15,15*60*1000);
      if(!await matches(data.currentPassword,s.account.verifier))invalid('当前密码不正确。',401);
      if(data.currentPassword===data.newPassword)invalid('新密码须与当前密码不同。');
      const hash=await verifier(data.newPassword);
      await patchAccount(env,s,a=>Object.assign(a,{verifier:hash,epoch:crypto.randomUUID(),mustChangePassword:false}));
      return await startSession(request,env,s.account,{organizationId:s.selected,rememberUntil:s.rememberUntil});
    }
    if(s.account.mustChangePassword)invalid('请先修改初始密码。',403);
    if(isPresence)return await presence(request,env,s,path);
    if(path==='email/bind'&&method==='POST')return await bindEmail(request,env,s);
    if(path==='organizations'&&method==='POST')return await createGroup(request,env,s);
    if(path==='organizations'&&method==='GET')return reply({user:await view(env,s.account,s.selected)});
    if(path==='join'&&method==='POST')return await joinGroup(request,env,s);
    if(path==='invitations'&&['POST','DELETE'].includes(method))return await inviteAdmin(request,env,s);
    if((path==='switch'||path==='cancel')&&method==='POST'){
      const data=await payload(request);checkFields(data,['organizationId']);
      const id=data.organizationId;
      if(path==='switch'){
        if(id!==null){
          const group=await getGroup(env,id);
          activeMember(group,s.account.id);
        }
        await select(env,s,id);
      }else{
        await mutateGroup(env,id,group=>{
          const member=group.members.find(m=>m.id===s.account.id);
          if(member?.status!=='pending')invalid('只能撤回待审核的申请。',409);
          group.members=group.members.filter(m=>m.id!==s.account.id);
        });
      }
      return reply({user:await view(env,s.account,s.selected)});
    }
    if(path==='profile'&&method==='PATCH'){
      const data=await payload(request);checkFields(data,['position','displayName']);
      const name='displayName' in data ? label(data.displayName,64,'显示名称',true) : null;
      if('position' in data){
        requireContext(request,s);
        const position=label(data.position,32,'岗位',false);
        await mutateGroup(env,s.selected,g=>{activeMember(g,s.account.id).position=position;});
      }
      if(name)await patchAccount(env,s,a=>{a.displayName=name;});
      return reply({user:await view(env,s.account,s.selected)});
    }
    if(path==='organization'||path==='users'||path.startsWith('users/'))return await manage(request,env,s,path);
    invalid('账号接口不存在。',404);
  }catch(error){
    if(error instanceof SettingError){
      const body={error:error.message};
      if(Number.isSafeInteger(error.retryAfter) && error.retryAfter>=0)body.retryAfter=error.retryAfter;
      return reply(body,error.status);
    }
    return reply({error:'账号服务暂时不可用，请稍后再试。'},503);
  }
}
