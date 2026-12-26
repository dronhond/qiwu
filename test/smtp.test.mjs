import test from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import {Duplex} from 'node:stream';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localSettings} from '../server/local-settings.mjs';
import {emailReady} from '../server/email-provider.mjs';
import {smtpSender,smtpTransaction} from '../server/smtp.mjs';
import {nodeSmtpConnect} from '../server/smtp-node.mjs';
import {sendEmailCode} from '../server/email-provider.mjs';

const config={QIWU_SMTP_HOST:'smtp.example.test',QIWU_SMTP_PORT:'465',QIWU_SMTP_USER:'sender@example.test',
  QIWU_SMTP_FROM:'sender@example.test',QIWU_SMTP_PASSWORD:'fixture-password'};
const message={to:'recipient@example.test',code:'001204',purpose:'register'};
const enc=new TextEncoder();
function server(mechanism='LOGIN',overrides={},profile=config) {
  let input,ended=false, authStep=0;
  const commands=[];
  function send(value) {
    if(value===null){ended=true;input.close();return;}
    // Split every packet, including a CRLF, to exercise stream framing.
    const data=enc.encode(value);
    input.enqueue(data.slice(0,data.length-1));
    input.enqueue(data.slice(-1));
  }
  const readable=new ReadableStream({start(c){input=c;send('220 fixture ready\r\n');}});
  const writable=new WritableStream({write(chunk){
    const line=new TextDecoder().decode(chunk);
    assert.ok(line.endsWith('\r\n'));
    const data=line.slice(0,-2);
    commands.push(data);
    const verb=data.split(' ')[0];
    if(Object.hasOwn(overrides,verb)){send(overrides[verb]);return;}
    if(verb==='EHLO')return send('250-fixture\r\n250-SIZE 100000\r\n250 AUTH '+mechanism+'\r\n');
    if(verb==='AUTH'){authStep=1;return send('334 \r\n');}
    if(authStep){
      if(mechanism==='LOGIN' && authStep===1){
        assert.equal(atob(data),profile.QIWU_SMTP_USER);authStep++;
        return send('334 UGFzc3dvcmQ6\r\n');
      }
      const expected=mechanism==='LOGIN'?profile.QIWU_SMTP_PASSWORD:'\0'+profile.QIWU_SMTP_USER+'\0'+profile.QIWU_SMTP_PASSWORD;
      assert.equal(atob(data),expected);authStep=0;
      return send('235 authenticated\r\n');
    }
    if(verb==='MAIL' || verb==='RCPT')return send('250 OK\r\n');
    if(verb==='DATA')return send('354 continue\r\n');
    if(verb==='Date:')return send('250 queued\r\n');
    if(verb==='QUIT')return send('221 bye\r\n');
    throw Error('Unknown test command');
  }});
  return {commands,connect:()=>({opened:Promise.resolve(),readable,writable,close(){if(!ended){ended=true;input.close();}}})};
}

test('SMTP 465 uses negotiated credentials, encoded MIME and positive DATA confirmation',async()=>{
  for(const mechanism of ['LOGIN','PLAIN']){
    const mock=server(mechanism);
    await smtpTransaction(config,mock.connect,message);
    assert.ok(mock.commands.includes('AUTH '+mechanism));
    assert.ok(mock.commands.includes('MAIL FROM:<sender@example.test>'));
    assert.ok(mock.commands.includes('RCPT TO:<recipient@example.test>'));
    const payload=mock.commands.find(line=>line.startsWith('Date:'));
    const [headers,text]=payload.split('\r\n\r\n');
    assert.match(headers,/Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
    assert.match(headers,/Message-ID: <[a-f0-9-]+@example.test>/);
    assert.match(headers,/Content-Transfer-Encoding: base64/);
    const lines=text.split('\r\n');
    assert.equal(lines.pop(),'.');
    assert.ok(lines.every(line=>line.length<=76));
    assert.match(Buffer.from(lines.join(''),'base64').toString(),/注册账号.*001204/);
    assert.equal(mock.commands.at(-1),'QUIT');
  }
});

test('credential probe stops after authentication and commits delivery even on a failed QUIT',async()=>{
  const probe=server('LOGIN');
  await smtpTransaction(config,probe.connect,null);
  assert.equal(probe.commands.at(-1),'QUIT');
  assert.ok(!probe.commands.some(x=>x.startsWith('MAIL ') || x.startsWith('RCPT ') || x==='DATA'));
  await smtpTransaction(config,server('LOGIN',{QUIT:null}).connect,message);
});

test('invalid envelopes, control characters and unsupported ports are rejected before connecting',async()=>{
  const noConnect=()=>{assert.fail('must not connect');};
  for(const c of [{QIWU_SMTP_HOST:'smtp.test\nX'},{QIWU_SMTP_PORT:'587'},{QIWU_SMTP_USER:'\0user'},
    {QIWU_SMTP_PASSWORD:'pw\nX'},{QIWU_SMTP_FROM:'one@example.test>\r\nX: injected'}]){
    await assert.rejects(smtpTransaction({...config,...c},noConnect,message),/配置无效/);
  }
  for(const m of [{to:'a@example.test\r\nBcc: x@example.test'},{to:'a@example.test, b@example.test'},
    {to:'a..b@bad_host.test'},{code:'123456\r\n'},{purpose:'toString'}]){
    await assert.rejects(smtpTransaction(config,noConnect,{...message,...m}),/格式无效/);
  }
});

test('error handling rejects malformed replies, authentication refusal and absent final confirmation',async()=>{
  for(const overrides of [{EHLO:'250-first\r\n220 inconsistent\r\n'},{AUTH:'535 rejected recipient@example.test fixture-password 001204\r\n'},
    {'Date:':'451 sensitive text fixture-password\r\n'},{'Date:':null}]){
    const mock=server('LOGIN',overrides);
    await assert.rejects(smtpTransaction(config,mock.connect,message),error=>{
      assert.ok(!/fixture-password|recipient@example|001204|sensitive/.test(error.message));return true;
    });
  }
  await assert.rejects(smtpTransaction(config,server('EXTERNAL').connect,message),/认证方式/);
  await assert.rejects(smtpTransaction(config,()=>{throw Error('private diagnostic');},message),/SMTP 传输失败/);
});

test('deadline interrupts a stalled TLS connection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let closed=false;
  const hanging={opened:new Promise(()=>{}),close(){closed=true;}};
  const task=smtpTransaction(config,()=>hanging,message);
  await Promise.resolve();
  t.mock.timers.tick(25000);
  await assert.rejects(task,/超时/);
  assert.ok(closed);
});

test('SMTP 535 during authentication reaches the public send flow as a safe actionable error',async()=>{
  const details='535 5.7.8 sender@example.test fixture-password denied\r\n';
  const passwordRejected={ [btoa(config.QIWU_SMTP_PASSWORD)]:details };
  await assert.rejects(smtpTransaction(config,server('LOGIN',passwordRejected).connect,message),
    {code:'smtp_auth_rejected',message:'SMTP 认证失败 (535)。'});
  const send=(overrides)=>sendEmailCode({...config,QIWU_SEND_MAIL:data=>smtpTransaction(config,server('LOGIN',overrides).connect,data)},
    message.to,message.code,message.purpose);
  await assert.rejects(send(passwordRejected),{code:'smtp_auth_rejected',status:503,
    message:'邮件服务未能通过发件认证，请联系管理员检查邮箱授权。'});
  for(const overrides of [{RCPT:details},{AUTH:'454 temporary auth failure\r\n'}]){
    await assert.rejects(send(overrides),{status:503,message:'验证码邮件暂未发送成功，请稍后重试。'});
  }
});

test('Node transport validates certificates and SNI for the intended server before opening',async t=>{
  const socket=new Duplex({read(){},write(c,e,cb){cb();}});
  t.mock.method(tls,'connect',opts=>{
    assert.equal(opts.host,config.QIWU_SMTP_HOST);assert.equal(opts.servername,opts.host);
    assert.equal(opts.port,465);assert.equal(opts.rejectUnauthorized,true);
    assert.equal(opts.checkServerIdentity,tls.checkServerIdentity);assert.equal(opts.minVersion,'TLSv1.2');
    return socket;
  });
  const link=nodeSmtpConnect(config);
  socket.authorized=false;
  socket.emit('secureConnect');
  await assert.rejects(link.opened,/证书/);
  link.close();
  assert.ok(socket.destroyed);
  assert.throws(()=>nodeSmtpConnect({...config,QIWU_SMTP_PORT:'25'}),/465/);
});

const backup={...config,QIWU_SMTP_HOST:'smtp.secondary.test',QIWU_SMTP_USER:'other@secondary.test',
  QIWU_SMTP_FROM:'other@secondary.test',QIWU_SMTP_PASSWORD:'other-fixture-password'};

test('backup authenticates separately, sends the same code, and primary recovery follows cooldown',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const calls=[];
  const send=smtpSender(config,backup,profile=>{
    const response=!calls.length?{AUTH:'535 authentication rejected\r\n'}:{};
    const mock=server('LOGIN',response,profile);
    calls.push({profile,commands:mock.commands});
    return mock.connect();
  });
  await send(message);
  assert.deepEqual(calls.map(c=>c.profile),[config,backup]);
  assert.equal(calls[0].commands.some(c=>c.startsWith('MAIL ')),false);
  assert.ok(calls[1].commands.includes('MAIL FROM:<other@secondary.test>'));
  const data=calls[1].commands.find(c=>c.startsWith('Date:'));
  assert.match(Buffer.from(data.split('\r\n\r\n')[1],'base64').toString(),/001204/);
  await send(message);
  assert.deepEqual(calls.map(c=>c.profile),[config,backup,backup]);
  t.mock.timers.tick(300001);
  await send(message);
  assert.deepEqual(calls.map(c=>c.profile),[config,backup,backup,config]);
});

test('an outage before the envelope fails over, including a stalled TLS handshake',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let closed=false;
  const send=smtpSender(config,backup,profile=>{
    if(profile===config)return {opened:new Promise(()=>{}),close(){closed=true;}};
    return server('PLAIN',{},backup).connect();
  });
  const delivery=send(message);
  await Promise.resolve();
  t.mock.timers.tick(12001);
  await delivery;
  assert.ok(closed);
  for(const response of [{EHLO:null},{AUTH:'454 authentication unavailable\r\n'}]){
    const calls=[];
    await smtpSender(config,backup,profile=>{
      calls.push(profile);
      return server('LOGIN',profile===config?response:{},profile).connect();
    })(message);
    assert.deepEqual(calls,[config,backup]);
  }
});

test('SMTP fallback never replays an envelope, rejected content, missing acknowledgement or accepted mail',async()=>{
  for(const response of [{MAIL:'451 unavailable\r\n'},{RCPT:'550 rejected\r\n'},{DATA:'451 rejected\r\n'},
    {'Date:':'451 not accepted\r\n'},{'Date:':null},{QUIT:null}]){
    const calls=[];
    const send=smtpSender(config,backup,profile=>{
      calls.push(profile);
      return server('LOGIN',response,profile).connect();
    });
    if('QUIT' in response)await send(message);
    else await assert.rejects(send(message));
    assert.deepEqual(calls,[config]);
  }
});

test('partial and duplicate profiles cannot cause a second authentication attempt',async()=>{
  for(const profile of [undefined,config,{...backup,QIWU_SMTP_PASSWORD:''},{...backup,QIWU_SMTP_PORT:'587'}]){
    let count=0;
    const send=smtpSender(config,profile,()=>{count++;return server('LOGIN',{AUTH:'535 refused\r\n'}).connect();});
    await assert.rejects(send(message),{code:'smtp_auth_rejected'});
    assert.equal(count,1);
  }
});

test('single account pauses rejected logins and reports only a sanitized alert',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1});
  const warn=t.mock.method(console,'warn',()=>{});
  let attempts=0;
  const send=smtpSender(config,null,()=>{
    attempts++;
    return server('LOGIN',attempts===4?{}:{AUTH:'535 private server diagnostic\r\n'}).connect();
  });
  await assert.rejects(send(message),{code:'smtp_auth_rejected'});
  t.mock.timers.tick(59999);
  await assert.rejects(send(message),{code:'smtp_auth_rejected'});
  assert.equal(attempts,1);
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[['SMTP','primary','authentication rejected (535)']]);
  t.mock.timers.tick(1);
  for(const delay of [120000,300000]){
    await assert.rejects(send(message),{code:'smtp_auth_rejected'});
    const count=attempts;
    t.mock.timers.tick(delay-1);
    await assert.rejects(send(message),{code:'smtp_auth_rejected'});
    assert.equal(attempts,count);
    t.mock.timers.tick(1);
  }
  await send(message);
  assert.equal(attempts,4);
  await assert.rejects(send(message),{code:'smtp_auth_rejected'});
  t.mock.timers.tick(60000);
  await assert.rejects(send(message),{code:'smtp_auth_rejected'});
  assert.equal(attempts,6);
});

test('gateway can start with a valid backup alone and keeps the relay key',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qiwu-smtp-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'.settings'));
  const inherited=Object.keys(process.env).filter(name=>/^QIWU_(SMTP_|MAIL_RELAY_KEY)/i.test(name));
  for(const name of inherited){
    const value=process.env[name];
    delete process.env[name];
    t.after(()=>{process.env[name]=value;});
  }
  const settings={QIWU_SMTP_HOST:'incomplete.test',QIWU_MAIL_RELAY_KEY:'test-relay'};
  for(const [key,value] of Object.entries(backup))settings[key.replace('SMTP_','SMTP_BACKUP_')]=value;
  settings.QIWU_SMTP_BACKUP_PORT=465;
  await writeFile(join(dir,'.settings','mail.json'),'\uFEFF'+JSON.stringify(settings));
  const env=await localSettings(dir);
  assert.equal(emailReady(env),true);
  assert.equal(env.QIWU_SMTP_USER,backup.QIWU_SMTP_USER);
  assert.equal(env.QIWU_SMTP_PORT,'465');
  assert.equal(env.QIWU_MAIL_RELAY_KEY,'test-relay');
  assert.equal(env.QIWU_SMTP_BACKUP_PASSWORD,undefined);
});
