import assert from 'node:assert/strict';
import test from 'node:test';
import {requestEmailCode, verifyEmailCode, claimEmail, emailOwner} from '../server/email.mjs';
import {readSetting,writeSetting} from '../server/configuration.mjs';

function fixture(t) {
  const records=new Map(), outbox=[];
  let now=Date.now(), rejectProvider=false, loseReceipt=false;
  t.mock.method(Date,'now',()=>now);
  const env={
    QIWU_CONFIG_KEY:Buffer.alloc(32,3).toString('base64'),QIWU_CLIENT_ADDRESS:'192.0.2.8',
    QIWU_SMTP_HOST:'smtp.example.test', QIWU_SMTP_PORT:'465', QIWU_SMTP_USER:'mail@example.test',
    QIWU_SMTP_PASSWORD:'fixture', QIWU_SMTP_FROM:'mail@example.test',
    async QIWU_SEND_MAIL({to,code}) {
      assert.match(code,/^\d{6}$/);
      outbox.push({address:to,code});
      if (rejectProvider) throw Error('private provider diagnostic');
    },
    SETTINGS:{
      async get(key) {
        const item=records.get(key);
        return item && {body:item.bytes,etag:item.etag,size:item.bytes.length};
      },
      async put(key,bytes,{onlyIf}) {
        const old=records.get(key);
        if ((onlyIf.has('if-none-match')&&old) || (onlyIf.has('if-match')&&('"'+old?.etag+'"')!==onlyIf.get('if-match'))) return null;
        const etag=crypto.randomUUID();
        records.set(key,{etag,bytes});
        if (loseReceipt) { loseReceipt=false; throw Error('committed but acknowledgement lost'); }
        return {etag};
      }
    }
  };
  async function challenge(options) {
    const response=await requestEmailCode(env,options);
    return {...options,challengeId:response.challengeId,code:outbox.at(-1).code};
  }
  return {env,records,outbox,challenge,advance:ms=>{now+=ms;},failProvider:()=>{rejectProvider=true;},loseReceipt:()=>{loseReceipt=true;}};
}

test('verification binds email, account, challenge and purpose; concurrent use succeeds only once',async t=>{
  const f=fixture(t);
  const actor=crypto.randomUUID(),other=crypto.randomUUID();
  const base={email:'  Artist+Team@EXAMPLE.TEST ',purpose:'bind',accountId:actor};
  const data=await f.challenge(base);
  assert.equal(f.outbox[0].address,'artist+team@example.test');
  assert.deepEqual(Object.keys(await requestEmailCode(f.env,{purpose:'login',email:'unknown@example.test'})).sort(),
    ['challengeId','expiresIn','resendAfter']);
  for (const overrides of [{accountId:other},{purpose:'register'},{email:'other@example.test'},{challengeId:crypto.randomUUID()}]) {
    await assert.rejects(verifyEmailCode(f.env,{...data,...overrides}),{status:401});
  }
  const outcomes=await Promise.allSettled([verifyEmailCode(f.env,data),verifyEmailCode(f.env,data)]);
  const accepted=outcomes.filter(r=>r.status==='fulfilled');
  assert.equal(accepted.length,1);
  assert.equal(outcomes.find(r=>r.status==='rejected').reason.status,401);
  const {emailKey,emailMasked}=accepted[0].value;
  assert.equal(emailMasked,'a***@example.test');
  assert.equal(await emailOwner(f.env,emailKey),null);
  await claimEmail(f.env,emailKey,actor);
  await claimEmail(f.env,emailKey,actor);
  await assert.rejects(claimEmail(f.env,emailKey,other),{status:409});
  assert.equal(await emailOwner(f.env,emailKey),actor);
  for (const [key,item] of f.records) {
    assert.ok(!key.includes('@') && !Buffer.from(item.bytes).includes(Buffer.from('artist+team@example.test')));
  }
});

test('unsent, superseded, expired and exhausted challenges cannot verify',async t=>{
  const f=fixture(t),input={purpose:'register',email:'user@example.test'};
  const first=await f.challenge(input);
  f.advance(60_001);
  const second=await f.challenge(input);
  await assert.rejects(verifyEmailCode(f.env,first),{status:401});
  const wrong=second.code==='000000'?'000001':'000000';
  for (let i=0;i<5;i++) await assert.rejects(verifyEmailCode(f.env,{...second,code:wrong}),{status:401});
  await assert.rejects(verifyEmailCode(f.env,second),{status:401});
  f.advance(60_001);
  const third=await f.challenge(input);
  f.advance(300_000);
  await assert.rejects(verifyEmailCode(f.env,third),{status:401});
  await assert.rejects(requestEmailCode({...f.env,QIWU_SEND_MAIL:undefined},input),{status:503});
  f.failProvider();
  await assert.rejects(requestEmailCode(f.env,input),e=>e.status===503 && !e.message.includes('private provider'));
  const key=[...f.records.keys()].find(k=>k.includes('mail-code-')).split('/').at(-1);
  const failed=(await readSetting(f.env,key)).value;
  assert.ok(failed.pending);
  await assert.rejects(verifyEmailCode(f.env,{...input,challengeId:failed.pending.challengeId,code:f.outbox.at(-1).code}),{status:401});
});

test('late and failed resends preserve the latest delivered code and handle a lost verification receipt',async t=>{
  const f=fixture(t), input={email:'late@example.test',purpose:'login'};
  const first=await f.challenge(input);
  f.advance(60_001);
  const failed={...f.env,QIWU_SEND_MAIL:async()=>{f.advance(12_000);throw Error('offline');}};
  await assert.rejects(requestEmailCode(failed,input),{status:503,retryAfter:48});
  f.advance(1_001);
  await assert.rejects(requestEmailCode(f.env,input),{status:429,retryAfter:47});
  f.loseReceipt();
  assert.ok((await verifyEmailCode(f.env,first)).emailKey);
  await assert.rejects(verifyEmailCode(f.env,first),{status:401});

  f.advance(60_001);
  let begin,release;
  const started=new Promise(resolve=>{begin=resolve;});
  const resume=new Promise(resolve=>{release=resolve;});
  const delayed=requestEmailCode({...f.env,async QIWU_SEND_MAIL(){begin();await resume;}},input);
  await started;
  f.advance(60_001);
  const newest=await f.challenge(input);
  release();
  await assert.rejects(delayed,{status:409});
  assert.ok((await verifyEmailCode(f.env,newest)).emailKey);
});

test('send quotas are atomic across purposes, IPs, and the entire deployment',async t=>{
  const f=fixture(t), first={email:'a@example.test',purpose:'register'};
  const race=await Promise.allSettled([requestEmailCode(f.env,first),requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'192.0.2.99'},{...first,purpose:'login'})]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(race.find(r=>r.status==='rejected').reason.retryAfter,60);
  assert.equal(f.outbox.length,1);
  for (let i=1;i<=10;i++) {
    await requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'192.0.2.31'},{email:'u'+i+'@example.test',purpose:'login'});
  }
  await assert.rejects(requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'192.0.2.31'},{email:'blocked@example.test',purpose:'login'}),{status:429,retryAfter:600});
  for (let i=f.outbox.length;i<200;i++) {
    await requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'198.51.100.'+i},{email:'bulk'+i+'@example.test',purpose:'register'});
  }
  assert.equal(f.outbox.length,200);
  await assert.rejects(requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'203.0.113.3'},{email:'again@example.test',purpose:'register'}),{status:429,retryAfter:86400});
  f.advance(86_400_001);
  await requestEmailCode(f.env,first);
});

test('unknown addresses share no IP quota, but still consume mailbox and deployment budgets',async t=>{
  const f=fixture(t),env={...f.env,QIWU_CLIENT_ADDRESS:undefined};
  const key='mail-send-budget',now=Date.now();
  const prior=Array.from({length:198},(_,i)=>[now,'other-'+i,null]);
  await writeSetting(env,key,prior,null);
  await requestEmailCode(env,{email:'artist@example.test',purpose:'register'});
  await assert.rejects(requestEmailCode({...env,QIWU_CLIENT_ADDRESS:'::1'},
    {email:'Artist@EXAMPLE.test',purpose:'login'}),{status:429,retryAfter:60});
  await requestEmailCode({...env,QIWU_CLIENT_ADDRESS:'127.0.0.1'},{email:'another@example.test',purpose:'login'});
  const {value}=await readSetting(env,key);
  assert.equal(value.length,200);
  assert.ok(value.every(row=>row[2]===null));
  await assert.rejects(requestEmailCode(f.env,{email:'next@example.test',purpose:'register'}),{status:429,retryAfter:86400});
  assert.equal(f.outbox.length,2);
});

test('email validation and per-mailbox retry limits apply before transmission',async t=>{
  const f=fixture(t);
  await assert.rejects(requestEmailCode({...f.env,QIWU_SEND_MAIL:undefined},{email:'a@test.example',purpose:'register'}),
    e=>e.status===503 && e.retryAfter===undefined);
  for (const email of ['','a@@mail.test','.foo@example.test','a@host/route','evil\r\n@example.test','a@127.0.0.1']) {
    await assert.rejects(requestEmailCode(f.env,{email,purpose:'login'}),e=>e.status===400 && e.retryAfter===undefined);
  }
  await assert.rejects(requestEmailCode(f.env,{email:'a@test.example',purpose:'bind'}),{status:401});
  for (let i=0;i<10;i++) {
    await requestEmailCode(f.env,{email:'a@test.example',purpose:'login'});
    f.advance(60_001);
  }
  await assert.rejects(requestEmailCode({...f.env,QIWU_CLIENT_ADDRESS:'another'},{email:'A@Test.Example',purpose:'register'}),{status:429,retryAfter:85800});
  assert.equal(f.outbox.length,10);
});
