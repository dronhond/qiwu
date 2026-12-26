import assert from 'node:assert/strict';
import test from 'node:test';
import {connectEmail} from '../public/organization.js';

function controls(purpose) {
  const email=new EventTarget();
  email.value=purpose+'@example.test';
  email.reportValidity=()=>true;
  const send={},message={};
  const form={
    isConnected:true,
    elements:{email,code:{value:'',focus(){}}},
    querySelector:selector=>selector==='[data-send-code]'?send:message
  };
  const verify=connectEmail(form,purpose);
  return {send,message,verify};
}

test('a stalled code request releases every send control without an automatic resend',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1_000_000});
  let attempts=0;
  t.mock.method(globalThis,'fetch',async (_url,{signal,body})=>{
    attempts++;
    const pending=()=>new Promise((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    if(JSON.parse(body).purpose==='register')return {ok:true,json:pending};
    return pending();
  });
  for(const purpose of ['bind','register','login']){
    const {send,message,verify}=controls(purpose);
    const sending=send.onclick();
    assert.equal(send.disabled,true);
    await Promise.resolve();
    t.mock.timers.tick(39_999);
    assert.equal(send.disabled,true);
    t.mock.timers.tick(1);
    await sending;
    assert.equal(send.disabled,false);
    assert.match(message.textContent,/超时.*无法确认/);
    assert.throws(()=>verify({}),/请先/);
    t.mock.timers.tick(120_000);
  }
  assert.equal(attempts,3);
});

test('older WebViews can send without AbortSignal.timeout and a completed request clears its timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1_600_000});
  const descriptor=Object.getOwnPropertyDescriptor(AbortSignal,'timeout');
  delete AbortSignal.timeout;
  t.after(()=>Object.defineProperty(AbortSignal,'timeout',descriptor));
  let requestSignal;
  t.mock.method(globalThis,'fetch',async (_url,{signal})=>{
    requestSignal=signal;
    return Response.json({challengeId:'sent',expiresIn:300,resendAfter:60});
  });
  const {send,verify}=controls('bind');
  await send.onclick();
  assert.equal(verify({}).challengeId,'sent');
  t.mock.timers.tick(60_000);
  assert.equal(requestSignal.aborted,false);
  assert.equal(send.disabled,false);
});

test('a failed resend respects the server cooldown and preserves the previous challenge',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:2_000_000});
  let attempt=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    if(!attempt++)return Response.json({challengeId:'first',expiresIn:300,resendAfter:60});
    return Response.json({error:'发送过于频繁',retryAfter:75},{status:429});
  });
  const {send,message,verify}=controls('login');
  await send.onclick();
  assert.equal(send.disabled,true);
  t.mock.timers.tick(60_000);
  await send.onclick();
  assert.equal(message.textContent,'发送过于频繁');
  assert.equal(verify({}).challengeId,'first');
  t.mock.timers.tick(74_000);
  assert.equal(send.disabled,true);
  t.mock.timers.tick(1_000);
  assert.equal(send.disabled,false);
  assert.equal(attempt,2);
});
