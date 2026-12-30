import { parseRequestJSON } from './input.mjs';
import {readSetting, writeSetting, SettingError} from './configuration.mjs';
import {sendEmailCode, smtpAuthRejected} from './email-provider.mjs';

const path = '/api/internal/verification-email';
const version = 'qiwu-verification-mail-v1';
const noncePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const day = 86_400_000;
const maxBytes = 1024;
function unavailable() { return new SettingError(503,'验证码邮件暂未发送成功，请稍后重试。'); }
function unauthenticated() { throw new SettingError(401,'无效的邮件发送请求。'); }
function keyMaterial(value) {
  if (typeof value!=='string' || value.length<44 || value.length>88 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  let raw;
  try {raw=atob(value);} catch {return null;}
  if (raw.length<32 || raw.length>64 || btoa(raw)!==value) return null;
  return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function cryptoKey(raw) {
  return crypto.subtle.importKey('raw',raw,{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
function hex(buffer) { return Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join(''); }
function signatureInput(time,nonce,body) {
  const fields=encoder.encode([version,'POST',path,time,nonce,''].join('\n'));
  const result=new Uint8Array(fields.length+body.length);
  result.set(fields);
  result.set(body,fields.length);
  return result;
}
function validMail(data) {
  if (!data || Array.isArray(data) || typeof data!=='object' || Object.keys(data).length!==3 ||
      typeof data.code!=='string' || !/^\d{6}$/.test(data.code) ||
      !['register','login','bind'].includes(data.purpose) ||
      typeof data.to!=='string' || data.to.length>254 || data.to!==data.to.toLowerCase()) return false;
  const parts=data.to.split('@');
  if (parts.length!==2) return false;
  const [local,domain]=parts;
  if (!local || local.length>64 || !/^[a-z0-9!#$%&'*+\/=?^_`{|}~.-]+$/.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels=domain.split('.');
  return labels.length>=2 && !/^\d+$/.test(labels.at(-1)) &&
    labels.every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && !/[\r\n]/.test(data.to);
}

export function relaySender(env) {
  const raw=keyMaterial(env.QIWU_MAIL_RELAY_KEY);
  let url;
  try {url=new URL(env.QIWU_MAIL_RELAY_URL);} catch {return null;}
  if (!raw || url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith(path)) return null;
  return async message=>{
    if (!validMail(message)) throw unavailable();
    const body=encoder.encode(JSON.stringify(message));
    const time=String(Math.floor(Date.now()/1000)),nonce=crypto.randomUUID();
    const key=await cryptoKey(raw);
    const signature=hex(await crypto.subtle.sign('HMAC',key,signatureInput(time,nonce,body)));
    let response;
    try {
      response=await fetch(url.href,{method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
        signal:AbortSignal.timeout(30_000),body,headers:{'Content-Type':'application/json',
          'X-Qiwu-Relay-Time':time,'X-Qiwu-Relay-Nonce':nonce,'X-Qiwu-Relay-Signature':signature}});
    } catch { throw unavailable(); }
    if (response.status===204) return;
    if (response.status===429) {
      const error=new SettingError(429,'发送过于频繁，请稍后重试。');
      const seconds=response.headers.get('Retry-After');
      if (/^[1-9]\d{0,4}$/.test(seconds || '') && Number(seconds)<=day/1000)error.retryAfter=Number(seconds);
      throw error;
    }
    const error=unavailable();
    if (response.status===503 && response.headers.get('X-Qiwu-Mail-Reason')===smtpAuthRejected)error.code=smtpAuthRejected;
    throw error;
  };
}

async function bodyBytes(request) {
  if (Number(request.headers.get('content-length'))>maxBytes) throw new SettingError(413,'请求内容过大。');
  const reader=request.body?.getReader();
  if (!reader) throw new SettingError(400,'缺少验证码请求。');
  const buf=new Uint8Array(maxBytes);
  let length=0;
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      if (length+value.length>maxBytes) {
        void reader.cancel().catch(()=>{});
        throw new SettingError(413,'请求内容过大。');
      }
      buf.set(value,length); length+=value.length;
    }
  } finally { reader.releaseLock(); }
  return buf.subarray(0,length);
}
function requireFresh(time) {
  if (!/^\d{10}$/.test(time || '') || Math.abs(Math.floor(Date.now()/1000)-Number(time))>60) unauthenticated();
}
async function reserve(env,key,time,nonce,email) {
  const name='mail-relay-budget';
  const recipient=hex(await crypto.subtle.sign('HMAC',key,encoder.encode('qiwu.relay.recipient\0'+email))).slice(0,32);
  // Persist the nonce and charge atomically before SMTP; a mailbox acknowledgement
  // can be lost, so retrying the same signed request must not send twice.
  for (let i=0;i<8;i++) {
    const {value,revision}=await readSetting(env,name);
    requireFresh(time);
    const now=Date.now();
    const ledger=(value||[]).filter(entry=>entry[0]>now-day);
    if (ledger.some(entry=>entry[1]===nonce)) throw new SettingError(409,'请求已处理。');
    const recent=ledger.filter(entry=>entry[2]===recipient);
    if (ledger.length>=200 || recent.length>=10 || recent.some(entry=>entry[0]>now-60000)) {
      const expires=(list,limit,window)=>list.length<limit?0:
        list.map(entry=>entry[0]).sort((a,b)=>b-a)[limit-1]+window;
      const next=Math.max(expires(ledger,200,day),expires(recent,10,day),expires(recent,1,60000));
      throw Object.assign(new SettingError(429,'发送过于频繁。'),{retryAfter:Math.ceil((next-now)/1000)});
    }
    try { await writeSetting(env,name,[...ledger,[now,nonce,recipient]],revision); return; }
    catch (error) {if (error.status!==409) throw error;}
  }
  throw new SettingError(429,'发送过于频繁。');
}

export async function mailRelayRoute(request,env) {
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  try {
    const url=new URL(request.url);
    if (url.pathname!==path || url.search || url.protocol!=='https:') throw new SettingError(404,'接口不存在。');
    if (request.method!=='POST') throw new SettingError(405,'请求方法无效。');
    const raw=keyMaterial(env.QIWU_MAIL_RELAY_KEY);
    if (!raw || env.QIWU_MAIL_RELAY_URL || typeof env.QIWU_SEND_MAIL!=='function' ||
        !['QIWU_SMTP_HOST','QIWU_SMTP_USER','QIWU_SMTP_PASSWORD','QIWU_SMTP_FROM'].every(k=>typeof env[k]==='string' && env[k].length) ||
        String(env.QIWU_SMTP_PORT || '465')!=='465') throw unavailable();
    const time=request.headers.get('X-Qiwu-Relay-Time'),nonce=request.headers.get('X-Qiwu-Relay-Nonce');
    const signature=request.headers.get('X-Qiwu-Relay-Signature');
    requireFresh(time);
    if (!noncePattern.test(nonce||'') || !/^[0-9a-f]{64}$/.test(signature||'')) unauthenticated();
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json') throw new SettingError(415,'请求格式无效。');
    const body=await bodyBytes(request),key=await cryptoKey(raw);
    const supplied=Uint8Array.from(signature.match(/../g),pair=>Number.parseInt(pair,16));
    if (!await crypto.subtle.verify('HMAC',key,supplied,signatureInput(time,nonce,body))) unauthenticated();
    let data;
    try {data=parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(body));} catch {throw new SettingError(400,'请求内容无效。');}
    if (!validMail(data)) throw new SettingError(400,'请求内容无效。');
    await reserve(env,key,time,nonce,data.to);
    await sendEmailCode(env,data.to,data.code,data.purpose);
    return new Response(null,{status:204,headers});
  } catch (error) {
    const known=error instanceof SettingError;
    if (known && error.status===503 && error.code===smtpAuthRejected)headers['X-Qiwu-Mail-Reason']=smtpAuthRejected;
    if (known && error.status===429 && error.retryAfter)headers['Retry-After']=String(error.retryAfter);
    return Response.json({error:known?error.message:'邮件服务暂不可用。'},{status:known?error.status:503,headers});
  }
}
