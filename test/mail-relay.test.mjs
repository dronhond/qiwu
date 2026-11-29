import assert from 'node:assert/strict';
import test from 'node:test';
import {createHmac,randomUUID} from 'node:crypto';
import {mailRelayRoute,relaySender} from '../server/mail-relay.mjs';
import {sendEmailCode} from '../server/email-provider.mjs';

const path='/api/internal/verification-email';
const target='https://portal.test/qiwu'+path;
const receiver='https://portal.test'+path;
const key=Buffer.alloc(32,73);
const message={to:'a+tag@example.test',code:'012345',purpose:'register'};

function fixture() {
  const records=new Map(),sent=[];
  const env={
    QIWU_MAIL_RELAY_KEY:key.toString('base64'),QIWU_CONFIG_KEY:Buffer.alloc(32,6).toString('base64'),
    QIWU_SMTP_HOST:'smtp.example.test',QIWU_SMTP_PORT:'465',QIWU_SMTP_FROM:'sender@example.test',
    QIWU_SMTP_USER:'sender@example.test',QIWU_SMTP_PASSWORD:'fixture',
    async QIWU_SEND_MAIL(data){sent.push(data);},
    SETTINGS:{
      async get(k) {const v=records.get(k);return v && {body:v.data,etag:v.etag,size:v.data.length};},
      async put(k,data,{onlyIf}) {
        const v=records.get(k);
        if ((v&&onlyIf.has('if-none-match')) || (onlyIf.has('if-match') && onlyIf.get('if-match')!=='"'+v?.etag+'"')) return null;
        const etag=randomUUID();records.set(k,{etag,data});return {etag};
      }
    }
  };
  return {env,records,sent};
}
function sign(data=message,options={}) {
  const body=options.body ?? JSON.stringify(data);
  const time=String(options.time ?? Math.floor(Date.now()/1000));
  const nonce=options.nonce||randomUUID();
  const canonical=['qiwu-verification-mail-v1','POST',options.signedPath||path,time,nonce,''].join('\n');
  const signature=createHmac('sha256',key).update(canonical).update(body).digest('hex');
  return new Request(options.url||receiver,{method:'POST',headers:{'Content-Type':'application/json','X-Qiwu-Relay-Time':time,
    'X-Qiwu-Relay-Nonce':nonce,'X-Qiwu-Relay-Signature':signature,...options.headers},body:options.sentBody ?? body});
}

test('sender signs a fixed TLS request, the receiver permits only that template and rejects replays',async t=>{
  const {env,sent,records}=fixture();
  let replay;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,target);
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    const request=new Request(receiver,init);
    const nonce=request.headers.get('x-qiwu-relay-nonce');
    const expected=sign(message,{time:request.headers.get('x-qiwu-relay-time'),nonce});
    assert.equal(request.headers.get('x-qiwu-relay-signature'),expected.headers.get('x-qiwu-relay-signature'));
    replay=request.clone();
    return mailRelayRoute(request,env);
  });
  const send=relaySender({QIWU_MAIL_RELAY_KEY:env.QIWU_MAIL_RELAY_KEY,QIWU_MAIL_RELAY_URL:target});
  await send(message);
  assert.deepEqual(sent,[message]);
  assert.equal((await mailRelayRoute(replay,env)).status,409);
  for (const {data} of records.values()) {
    assert.ok(!Buffer.from(data).includes(Buffer.from(message.to)));
    assert.ok(!Buffer.from(data).includes(Buffer.from(message.code)));
  }
  assert.equal(sent.length,1);
});

test('MAC includes time, nonce, route and every byte of the body; window is checked before SMTP',async()=>{
  const {env,sent}=fixture(), now=Math.floor(Date.now()/1000);
  const attempts=[
    sign(message,{time:now+61}),sign(message,{time:now-61}),
    sign(message,{headers:{'x-qiwu-relay-nonce':randomUUID()}}),
    sign(message,{headers:{'x-qiwu-relay-time':String(now-1)}}),
    sign(message,{signedPath:'/elsewhere'}),
    sign(message,{headers:{'x-qiwu-relay-signature':'0'.repeat(64)}}),
    sign(message,{sentBody:JSON.stringify({...message,code:'222222'})}),
    sign(message,{sentBody:JSON.stringify(message)+' '})
  ];
  for (const req of attempts) assert.equal((await mailRelayRoute(req,env)).status,401);
  assert.equal(sent.length,0);
});

test('endpoint refuses open relay payloads, non-POST, wrong paths and oversized streams; fails closed without receiver configuration',async()=>{
  const {env,sent}=fixture();
  for (const invalid of [{...message,subject:'Subject'},{...message,to:['a@example.test']},{...message,to:'a@d.test,b@d.test'},
    {...message,to:'a@b.test\r\nCc: c@d.test'},{...message,code:'12345'},{...message,purpose:'anything'},{...message,html:'<p>'}]) {
    assert.equal((await mailRelayRoute(sign(invalid),env)).status,400);
  }
  assert.equal((await mailRelayRoute(new Request(receiver),env)).status,405);
  for (const url of [receiver+'?query=1',receiver+'/',receiver.replace('https:','http:')]) {
    assert.equal((await mailRelayRoute(sign(message,{url}),env)).status,404);
  }
  assert.equal((await mailRelayRoute(sign(message,{body:'a'.repeat(1025)}),env)).status,413);
  assert.equal((await mailRelayRoute(sign(message,{headers:{'content-type':'text/plain'}}),env)).status,415);
  for (const override of [{QIWU_MAIL_RELAY_KEY:'weak'},{QIWU_SMTP_PASSWORD:''},{QIWU_SMTP_PORT:'587'},{QIWU_SEND_MAIL:null},{QIWU_MAIL_RELAY_URL:target}]) {
    assert.equal((await mailRelayRoute(sign(),{...env,...override})).status,503);
  }
  for (const url of [target.replace('https:','http:'),target+'?q',target.replace('portal.test','a@portal.test'),target.replace(path,'/elsewhere')]) {
    assert.equal(relaySender({...env,QIWU_MAIL_RELAY_URL:url}),null);
  }
  assert.equal(sent.length,0);
});

test('atomic reservation prevents simultaneous delivery, failed SMTP replay and excess daily sending',async t=>{
  const {env,sent}=fixture();
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const request=sign();
  const race=await Promise.all([mailRelayRoute(request.clone(),env),mailRelayRoute(request,env)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[204,409]);
  assert.equal((await mailRelayRoute(sign(),env)).status,429);
  now+=60001;
  const failing=sign();
  const outcome=await mailRelayRoute(failing.clone(),{...env,QIWU_SEND_MAIL:async()=>{throw Error('secret SMTP trace');}});
  assert.equal(outcome.status,503);
  assert.ok(!(await outcome.text()).includes('secret SMTP'));
  assert.equal((await mailRelayRoute(failing,env)).status,409);
  for(let i=2;i<10;i++) {
    now+=60001;
    assert.equal((await mailRelayRoute(sign(),env)).status,204);
  }
  now+=60001;
  assert.equal((await mailRelayRoute(sign(),env)).status,429);
  for(let i=10;i<200;i++) {
    assert.equal((await mailRelayRoute(sign({...message,to:'mail'+i+'@example.test'}),env)).status,204);
  }
  assert.equal((await mailRelayRoute(sign({...message,to:'new@example.test'}),env)).status,429);
  assert.equal(sent.length,199);
  now+=86_400_001;
  assert.equal((await mailRelayRoute(sign(),env)).status,204);
});

test('authenticated relay preserves sender-authentication failures and the receiver resend window',async t=>{
  const {env}=fixture();
  const now=Date.now();t.mock.method(Date,'now',()=>now);
  env.QIWU_SEND_MAIL=async()=>{throw Object.assign(Error('private SMTP diagnostics with a mailbox and password'),{code:'smtp_auth_rejected'});};
  const sender=relaySender({QIWU_MAIL_RELAY_KEY:env.QIWU_MAIL_RELAY_KEY,QIWU_MAIL_RELAY_URL:target});
  let receipt;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const response=await mailRelayRoute(new Request(receiver,init),env);
    receipt=response.clone();
    return response;
  });
  const request=()=>sendEmailCode({QIWU_SEND_MAIL:sender,QIWU_RELAY_SENDER:true},message.to,message.code,message.purpose);
  await assert.rejects(request(),{status:503,code:'smtp_auth_rejected',message:'邮件服务未能通过发件认证，请联系管理员检查邮箱授权。'});
  assert.equal(receipt.headers.get('X-Qiwu-Mail-Reason'),'smtp_auth_rejected');
  assert.deepEqual(await receipt.json(),{error:'邮件服务未能通过发件认证，请联系管理员检查邮箱授权。'});
  await assert.rejects(request(),{status:429,retryAfter:60});
  assert.equal(receipt.headers.get('Retry-After'),'60');
  assert.equal(receipt.headers.get('X-Qiwu-Mail-Reason'),null);
});

test('relay does not disclose unrecognized provider errors or accept a reason from an unauthorized response',async t=>{
  const sender=relaySender({QIWU_MAIL_RELAY_KEY:key.toString('base64'),QIWU_MAIL_RELAY_URL:target});
  let status=401,marker='smtp_auth_rejected';
  t.mock.method(globalThis,'fetch',async()=>Response.json({error:'private provider diagnostics'},
    {status,headers:{'X-Qiwu-Mail-Reason':marker,'Retry-After':'invalid'}}));
  const request=()=>sendEmailCode({QIWU_SEND_MAIL:sender,QIWU_RELAY_SENDER:true},message.to,message.code,message.purpose);
  for(const [http,reason] of [[401,'smtp_auth_rejected'],[503,'upstream diagnostic'],[502,'smtp_auth_rejected']]){
    status=http;marker=reason;
    await assert.rejects(request(),{status:503,message:'验证码邮件暂未发送成功，请稍后重试。'});
  }
  status=429;
  await assert.rejects(request(),error=>error.status===429 && error.retryAfter===undefined);
});
