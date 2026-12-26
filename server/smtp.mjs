import {smtpAuthRejected} from './email-provider.mjs';

const encoder = new TextEncoder();
const timeoutMs = 20_000;
const purposes = {register:'注册账号', login:'登录账号', bind:'绑定邮箱'};
class SmtpError extends Error {}

function domainName(value) {
  return typeof value==='string' && value.length<=253 && value.includes('.') &&
    value.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
function mailbox(value) {
  if (typeof value!=='string' || value.length>254) return false;
  const parts=value.split('@');
  if (parts.length!==2 || !domainName(parts[1])) return false;
  const local=parts[0];
  return local.length<=64 && /^[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]+$/i.test(local) &&
    !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}
function base64(text) {return btoa(String.fromCharCode(...encoder.encode(text)));}
function encodedWord(text) {return '=?UTF-8?B?'+base64(text)+'?=';}

function makeMail(from, message) {
  if(!mailbox(message?.to) || typeof message.code!=='string' || !/^\d{6}$/.test(message.code) ||
      !Object.hasOwn(purposes,message.purpose)) throw Error('验证码邮件格式无效。');
  const action=purposes[message.purpose],subject='栖物'+action+'验证码';
  const content='你正在栖物'+action+'，验证码为 '+message.code+'。验证码在 5 分钟内有效。';
  return [
    'Date: '+new Date().toUTCString(),
    'Message-ID: <'+crypto.randomUUID()+'@'+from.split('@')[1]+'>',
    'From: '+encodedWord('栖物')+' <'+from+'>',
    'To: <'+message.to+'>',
    'Subject: '+encodedWord(subject),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '', ...base64(content).match(/.{1,76}/g), '.'
  ].join('\r\n');
}

function replyReader(reader) {
  const decoder=new TextDecoder();
  let buffer='';
  return async function reply(allowed,stage) {
    let code=0;
    const lines=[];
    while(lines.length<80) {
      for(;;) {
        const end=buffer.indexOf('\r\n');
        if(end>=0 && end<=2048)break;
        if(buffer.length>2048)throw new SmtpError('SMTP 响应格式无效。');
        const {value,done}=await reader.read();
        if(done)throw Object.assign(new SmtpError('SMTP 连接已断开。'),{disconnected:true});
        if(value.byteLength>65536)throw new SmtpError('SMTP 响应过长。');
        buffer+=decoder.decode(value,{stream:true});
      }
      const end=buffer.indexOf('\r\n');
      const line=buffer.slice(0,end);
      buffer=buffer.slice(end+2);
      const match=/^(\d{3})(?:([ -])([^\r\n]*))?$/.exec(line);
      if(!match || (code && code!==Number(match[1])))throw new SmtpError('SMTP 响应格式无效。');
      code=Number(match[1]);lines.push(match[3]||'');
      if(match[2]==='-')continue;
      // Reply text may echo addresses or diagnostics. Only return the status to callers.
      if(!allowed.includes(code)){
        const failure=new SmtpError('SMTP '+stage+'失败 ('+code+')。');
        failure.temporary=code>=400 && code<500;
        if(stage==='认证' && code===535)failure.code=smtpAuthRejected;
        throw failure;
      }
      return lines;
    }
    throw new SmtpError('SMTP 响应过长。');
  };
}

export function validSmtpConfig(config) {
  if(!config)return false;
  const host=config.QIWU_SMTP_HOST, from=config.QIWU_SMTP_FROM;
  const user=config.QIWU_SMTP_USER, password=config.QIWU_SMTP_PASSWORD;
  return domainName(host) && String(config.QIWU_SMTP_PORT||'465')==='465' && mailbox(from) &&
    typeof user==='string' && user.length>0 && user.length<=254 && !/[\x00-\x1f\x7f]/.test(user) &&
    typeof password==='string' && password.length>0 && password.length<=512 && !/[\x00-\x1f\x7f]/.test(password);
}

export async function smtpTransaction(config,connect,message,timeout=timeoutMs) {
  if(!validSmtpConfig(config))throw Error('SMTP 配置无效。');
  const from=config.QIWU_SMTP_FROM,user=config.QIWU_SMTP_USER,password=config.QIWU_SMTP_PASSWORD;
  const data=message===null?null:makeMail(from,message);
  let socket,expired=false,accepted=false,timer,envelopeStarted=false;
  function close() {
    if(!socket)return;
    try{Promise.resolve(socket.close()).catch(()=>{});}catch{}
  }
  async function run() {
    socket=await connect(config);
    socket.closed?.catch(()=>{});
    if(expired){close();return;}
    await socket.opened;
    const reader=socket.readable.getReader(),writer=socket.writable.getWriter();
    const read=replyReader(reader);
    const write=line=>{
      if(expired)throw new SmtpError('SMTP 连接超时。');
      return writer.write(encoder.encode(line+'\r\n'));
    };
    const command=async(line,status,stage)=>{await write(line);return read(status,stage);};
    try {
      await read([220],'连接');
      const capabilities=await command('EHLO [127.0.0.1]',[250],'握手');
      const auth=capabilities.filter(line=>/^AUTH(?:=|\s)/i.test(line))
        .flatMap(line=>line.slice(5).trim().toUpperCase().split(/\s+/));
      if(auth.includes('LOGIN')){
        await command('AUTH LOGIN',[334],'认证');
        await command(base64(user),[334],'认证');
        await command(base64(password),[235],'认证');
      }else if(auth.includes('PLAIN')){
        await command('AUTH PLAIN',[334],'认证');
        await command(base64('\0'+user+'\0'+password),[235],'认证');
      }else throw new SmtpError('SMTP 服务器缺少所需的认证方式。');
      if(data!==null){
        // Never replay a recipient, sender or content rejection with another account.
        envelopeStarted=true;
        await command('MAIL FROM:<'+from+'>',[250],'发件');
        await command('RCPT TO:<'+message.to+'>',[250,251],'收件');
        await command('DATA',[354],'传输');
        await command(data,[250],'提交');
      }
      accepted=true;
      // Delivery is committed at the final 250; a disconnect during QUIT
      // cannot safely be treated as a failed submission.
      await command('QUIT',[221],'关闭');
    }finally{
      reader.releaseLock();
      writer.releaseLock();
    }
  }
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new SmtpError('SMTP 连接超时。'));},timeout);});
  try{await Promise.race([run(),deadline]);}
  catch(error){
    if(!accepted){
      // Transport errors can include external text, addresses or credentials.
      const failure=error instanceof SmtpError?error:new SmtpError('SMTP 传输失败。');
      const network=['ETIMEDOUT','EAI_AGAIN','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','EPIPE'];
      failure.canFailover=!envelopeStarted && (expired || failure.disconnected || failure.temporary ||
        failure.code===smtpAuthRejected || network.includes(error?.code));
      throw failure;
    }
  }finally{clearTimeout(timer);close();}
}

// Each gateway keeps its own short-lived channel health state. No recipient,
// message or credential is stored in that state.
export function smtpSender(primary,backup,connect) {
  const channelState=(name,config)=>({name,config,retryAt:0,lastFailure:null,authFailures:0});
  const channels=[channelState('primary',primary)];
  if(validSmtpConfig(backup) && (backup.QIWU_SMTP_HOST.toLowerCase()!==primary.QIWU_SMTP_HOST?.toLowerCase() ||
      backup.QIWU_SMTP_USER.toLowerCase()!==primary.QIWU_SMTP_USER?.toLowerCase()))
    channels.push(channelState('backup',backup));
  return async message=>{
    // Reserve time for both channels inside the relay's 30-second deadline.
    const available=channels.filter(channel=>channel.retryAt<=Date.now());
    if(!available.length)throw channels[0].lastFailure;
    for(const channel of available){
      try{
        await smtpTransaction(channel.config,connect,message,available.length===2?12_000:timeoutMs);
        channel.authFailures=0;
        channel.retryAt=0;
        channel.lastFailure=null;
        return;
      }catch(error){
        if(!error.canFailover)throw error;
        const auth=error.code===smtpAuthRejected;
        if(channel.retryAt<=Date.now()){
          console.warn('SMTP',channel.name,auth?'authentication rejected (535)':'temporarily unavailable');
          channel.authFailures=auth?Math.min(channel.authFailures+1,3):0;
          const authDelay=channels.length===1?[0,60_000,120_000,300_000][channel.authFailures]:300_000;
          channel.retryAt=Date.now()+(auth?authDelay:30_000);
        }
        channel.lastFailure=error;
        if(channel===available.at(-1))throw error;
      }
    }
  };
}
