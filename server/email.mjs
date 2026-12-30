import {readSetting, writeSetting, SettingError} from './configuration.mjs';
import {hex, hmac} from './storage.mjs';
import {sendEmailCode, emailReady} from './email-provider.mjs';
import {clientAddress} from './client-address.mjs';

const lifetime = 300_000;
const cooldown = 60_000;
const day = 86_400_000;
const maxAttempts = 5;
const quotasKey = 'mail-send-budget';
const emailKeyPattern = /^[a-f0-9]{48}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function denyCode() { throw new SettingError(401,'验证码无效或已过期，请重新获取。'); }
function secondsUntil(time) { return Math.max(0,Math.ceil((time-Date.now())/1000)); }
function busy(retryAt) {
  const error=new SettingError(429,'操作过于频繁，请稍后再试。');
  if (retryAt) error.retryAfter=secondsUntil(retryAt);
  throw error;
}
function canonicalEmail(input) {
  const invalid=()=>{throw new SettingError(400,'请输入有效的电子邮箱。');};
  if (typeof input!=='string' || input.length>320) invalid();
  const address=input.trim().toLowerCase();
  const parts=address.split('@');
  if (parts.length!==2) invalid();
  const [local,rawDomain]=parts;
  if (!local || local.length>64 || !/^[a-z0-9!#$%&'*+\/=?^_`{|}~.-]+$/.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..')) invalid();
  if (!rawDomain || /[\s\/:@#?%\\\[\]]/.test(rawDomain)) invalid();
  let domain;
  try {domain=new URL('https://'+rawDomain).hostname;} catch {invalid();}
  const labels=domain.split('.');
  if (labels.length<2 || labels.some(label=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /^\d+$/.test(labels.at(-1)) || local.length+domain.length+1>254) invalid();
  return local+'@'+domain;
}
function maskEmail(email) {
  const [local,domain]=email.split('@');
  return local[0]+'***@'+domain;
}
function scopeFor(purpose,accountId) {
  if (purpose==='login' || purpose==='register') return '';
  if (purpose!=='bind') throw new SettingError(400,'验证码用途无效。');
  if (!uuidPattern.test(accountId || '')) throw new SettingError(401,'请先登录栖物。');
  return accountId;
}
async function privateHash(env, kind, value) {
  let secret;
  try { secret=Uint8Array.from(atob(env.QIWU_CONFIG_KEY),c=>c.charCodeAt(0)); } catch {}
  if (secret?.length!==32) throw new SettingError(503,'账号加密服务暂时不可用。');
  return hex(await hmac(secret,'qiwu.mail.v1\0'+kind+'\0'+value));
}
async function emailIndexKey(env, email) {
  return (await privateHash(env,'email',email)).slice(0,48);
}
export async function mailboxLimitKey(env, input) {
  return emailIndexKey(env,canonicalEmail(input));
}
function freshCode() {
  const values=new Uint32Array(1);
  const range=Math.floor(0x100000000/1_000_000)*1_000_000;
  do { crypto.getRandomValues(values); } while (values[0]>=range);
  return String(values[0]%1_000_000).padStart(6,'0');
}

function nextSendAt(used,emailKey,ip,now) {
  function windowEnd(entries,limit,period) {
    if(entries.length<limit)return 0;
    const times=entries.map(r=>r[0]).sort((a,b)=>a-b);
    return times[times.length-limit]+period;
  }
  // Missing addresses are not an identity. Such reservations still count
  // against the recipient cooldown, daily mailbox quota and provider budget.
  const emails=used.filter(r=>r[1]===emailKey),ips=ip ? used.filter(r=>r[2]===ip) : [];
  return Math.max(windowEnd(used,200,day),windowEnd(emails,10,day),windowEnd(emails,1,cooldown),
    windowEnd(ips,30,day),windowEnd(ips.filter(r=>r[0]>now-600_000),10,600_000));
}

async function reserveSend(env, emailKey) {
  const address=clientAddress(env.QIWU_CLIENT_ADDRESS);
  const ip=address ? (await privateHash(env,'address',address)).slice(0,32) : null;
  // One encrypted rolling ledger bounds the charge for all application instances.
  // Reserve before calling the provider, including when its acknowledgement is lost.
  for (let attempt=0; attempt<8; attempt++) {
    const {value,revision}=await readSetting(env,quotasKey);
    const now=Date.now();
    const used=(value || []).filter(r=>r[0]>now-day);
    const allowedAt=nextSendAt(used,emailKey,ip,now);
    if(allowedAt>now)busy(allowedAt);
    const charged=[...used,[now,emailKey,ip]];
    try {
      await writeSetting(env,quotasKey,charged,revision);
      return {reservedAt:now,retryAt:nextSendAt(charged,emailKey,ip,now)};
    } catch (error) { if (error.status!==409) throw error; }
  }
  busy();
}

async function changeMailbox(env,key,change) {
  for (let attempt=0;attempt<8;attempt++) {
    const {value,revision}=await readSetting(env,key);
    const next=change(value || {active:null,pending:null});
    try { await writeSetting(env,key,next,revision); return; }
    catch (error) { if (error.status!==409) throw error; }
  }
  busy();
}

export async function requestEmailCode(env, {email,purpose,accountId}) {
  const address=canonicalEmail(email);
  const scope=scopeFor(purpose,accountId);
  if (!emailReady(env)) throw new SettingError(503,'邮件服务尚未配置，请联系部署管理员。');
  const emailKey=await emailIndexKey(env,address);
  const key='mail-code-'+emailKey;
  const {reservedAt,retryAt}=await reserveSend(env,emailKey);
  try {
    return await deliverChallenge(env,{key,address,purpose,scope,reservedAt,retryAt});
  } catch(error) {
    if (error instanceof SettingError) error.retryAfter=Math.max(secondsUntil(retryAt),error.retryAfter||0);
    throw error;
  }
}

async function deliverChallenge(env,{key,address,purpose,scope,reservedAt,retryAt}) {
  const challengeId=crypto.randomUUID(), code=freshCode();
  const mac=await privateHash(env,'code',challengeId+'\0'+code);
  const challenge={challengeId,purpose,scope,mac,attempts:0};
  await changeMailbox(env,key,value=>{
    if (value.reservedAt>=reservedAt) busy(value.reservedAt+cooldown);
    return {...value,reservedAt,pending:challenge};
  });
  await sendEmailCode(env,address,code,purpose);
  // Keep the previously delivered code usable if a resend fails. Only the
  // latest successful dispatch can activate its pending challenge.
  try {
    await changeMailbox(env,key,value=>{
      if (value.pending?.challengeId!==challengeId) throw new SettingError(409,'已有更新的验证邮件，请使用最新验证码。');
      return {...value,active:{...challenge,expires:Date.now()+lifetime},pending:null};
    });
  } catch (error) {
    if ((await readSetting(env,key)).value?.active?.challengeId!==challengeId) throw error;
  }
  return {challengeId,expiresIn:lifetime/1000,resendAfter:secondsUntil(retryAt)};
}

function equalDigest(a,b) {
  if (a.length!==b.length) return false;
  let difference=0;
  for (let i=0;i<a.length;i++) difference|=a.charCodeAt(i)^b.charCodeAt(i);
  return difference===0;
}

export async function verifyEmailCode(env, {email,purpose,accountId,challengeId,code}) {
  const address=canonicalEmail(email);
  const scope=scopeFor(purpose,accountId);
  if (typeof code!=='string' || !/^\d{6}$/.test(code) || !uuidPattern.test(challengeId || '')) denyCode();
  const emailKey=await emailIndexKey(env,address);
  const key='mail-code-'+emailKey;
  const candidate=await privateHash(env,'code',challengeId+'\0'+code);
  const receipt=crypto.randomUUID();
  for (let attempt=0;attempt<=maxAttempts;attempt++) {
    const {value:mailbox,revision}=await readSetting(env,key);
    const value=mailbox?.active;
    if (!value || value.challengeId!==challengeId || value.scope!==scope || value.purpose!==purpose ||
        value.receipt || Date.now()>=value.expires || value.attempts>=maxAttempts) denyCode();
    const valid=equalDigest(candidate,value.mac);
    const next=valid ? {...value,mac:'',receipt} : {...value,attempts:value.attempts+1};
    try { await writeSetting(env,key,{...mailbox,active:next},revision); }
    catch (error) {
      if (error.status===409) continue;
      if (!valid || (await readSetting(env,key)).value?.active?.receipt!==receipt) throw error;
    }
    if (!valid) denyCode();
    return {emailKey,emailMasked:maskEmail(address)};
  }
  denyCode();
}

export async function emailOwner(env,emailKey) {
  if (typeof emailKey!=='string' || !emailKeyPattern.test(emailKey)) throw new SettingError(400,'邮箱索引无效。');
  const {value}=await readSetting(env,'mail-owner-'+emailKey);
  if (!value) return null;
  if (!uuidPattern.test(value.accountId || '')) throw new SettingError(503,'账号关联暂时无法读取。');
  return value.accountId;
}

// Only the identity service calls this, after persisting a verified binding
// intent in the account. A retry by that same account can finish the linking.
export async function claimEmail(env,emailKey,accountId) {
  if (!emailKeyPattern.test(emailKey || '') || !uuidPattern.test(accountId || '')) throw new SettingError(400,'邮箱关联无效。');
  try { await writeSetting(env,'mail-owner-'+emailKey,{accountId},null); }
  catch (error) {
    const owner=await emailOwner(env,emailKey);
    if (owner===accountId) return;
    if (owner) throw new SettingError(409,'该邮箱已关联其他账号。');
    throw error;
  }
}
