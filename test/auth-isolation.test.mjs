import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readSetting,writeSetting} from '../server/configuration.mjs';
import {portal} from '../server/portal.mjs';
import {mailFixture} from './email-fixture.mjs';

const origin='https://limits.example.test';
const sourceA='192.0.2.10',sourceB='192.0.2.11';

function fixture(t){
  let now=Date.UTC(2027,0,1);
  t.mock.method(Date,'now',()=>now);
  const mail=mailFixture(), records=new Map();
  const env={
    ...mail.config,
    QIWU_BOOTSTRAP_PASSWORD:randomUUID(),
    QIWU_CONFIG_KEY:randomBytes(32).toString('base64'),
    SETTINGS:{
      async get(key){return records.get(key);},
      async put(key,body,{onlyIf}){
        const previous=records.get(key);
        if(onlyIf.has('if-none-match') && previous)return null;
        if(onlyIf.has('if-match') && onlyIf.get('if-match')!=='"'+previous?.etag+'"')return null;
        const row={body,size:body.length,etag:randomUUID()};
        records.set(key,row);
        return row;
      }
    }
  };

  // Use the existing persisted counter layout to simulate the final seconds
  // of a window. No real account, external transport or request loop is used.
  async function seed(subject,count){
    const hash=createHash('sha256').update(subject).digest();
    const key='org-limit-'+hash.toString('hex').slice(0,3);
    const {value,revision}=await readSetting(env,key);
    const id=hash.toString('base64');
    const rows=(value||[]).filter(row=>row.id!==id);
    rows.push({id,count,until:now+42_100});
    await writeSetting(env,key,rows,revision);
  }
  async function call(route,data,address,forwarded){
    const headers={origin,'content-type':'application/json'};
    if(forwarded)Object.assign(headers,{'x-forwarded-for':forwarded,'x-real-ip':forwarded,
      'x-qiwu-client':forwarded,'cf-connecting-ip':forwarded});
    const req=new Request(origin+'/api/org/'+route,{method:'POST',headers,body:JSON.stringify(data)});
    const res=await portal(req,address?{...env,QIWU_CLIENT_ADDRESS:address}:env);
    const body=await res.json();
    assert.match(res.headers.get('cache-control'),/no-store/);
    if(res.status===429){
      assert.equal(res.headers.get('set-cookie'),null);
      assert.ok(Number.isInteger(body.retryAfter)&&body.retryAfter>0);
      assert.equal(res.headers.get('retry-after'),String(body.retryAfter));
    }else if(res.ok && route!=='email/code'){
      assert.equal(res.headers.get('retry-after'),null);
      assert.ok(res.headers.get('set-cookie'));
    }
    return {status:res.status,retryAfter:body.retryAfter,challengeId:body.challengeId};
  }
  async function registration(name,address){
    const email=name+'@example.test';
    const sent=await call('email/code',{email,purpose:'register'},address);
    assert.equal(sent.status,200);
    return {username:name,displayName:name,email,challengeId:sent.challengeId,
      password:randomUUID(),code:mail.code(email)};
  }
  const admin={username:'admin',password:env.QIWU_BOOTSTRAP_PASSWORD};
  function firstMailKey(){
    const key=[...records.keys()].find(k=>k.includes('/mail-code-'));
    assert.ok(key,'the mock verification mailbox exists');
    return key.split('/mail-code-')[1];
  }
  return {call,seed,registration,admin,advance:ms=>{now+=ms;},firstMailKey};
}

test('old shared counters do not lock out unrelated users when no trusted address is available',async t=>{
  const {call,seed,admin,registration}=fixture(t);
  await seed('address:shared',360);
  await seed('register:shared',180);
  assert.equal((await call('login',admin)).status,200);
  assert.equal((await call('register',await registration('newcomer'))).status,201);
});

test('password limit follows the normalized login across addresses and expires on schedule',async t=>{
  const {call,seed,admin,registration,advance}=fixture(t);
  const other=await registration('member');
  assert.equal((await call('register',other)).status,201);
  await seed('login:admin',15);
  assert.equal((await call('login',admin,sourceA)).status,200);
  const denied=await call('login',{...admin,username:' ADMIN '},sourceB);
  assert.equal(denied.status,429);
  assert.equal(denied.retryAfter,43);
  assert.equal((await call('login',{username:other.username,password:other.password})).status,200);
  advance(42_099);
  assert.equal((await call('login',admin)).retryAfter,1);
  advance(1);
  assert.equal((await call('login',admin)).status,200);
});

test('password address limit is independent of registration and untrusted forwarding headers',async t=>{
  const {call,seed,admin,registration}=fixture(t);
  await seed('address:'+sourceA,79);
  assert.equal((await call('login',admin,sourceA)).status,200);
  assert.equal((await call('login',admin,sourceA,sourceB)).status,429);
  assert.equal((await call('login',admin,sourceB,sourceA)).status,200);
  assert.equal((await call('login',admin,undefined,sourceA)).status,200);
  assert.equal((await call('register',await registration('artist',sourceA),sourceA)).status,201);
});

test('registration address limit preserves the unused mail code and does not block login',async t=>{
  const {call,seed,admin,registration}=fixture(t);
  await seed('register:'+sourceA,24);
  assert.equal((await call('register',await registration('first',sourceA),sourceA)).status,201);
  const next=await registration('second',sourceA);
  assert.equal((await call('register',next,sourceA,sourceB)).status,429);
  assert.equal((await call('login',admin,sourceA)).status,200);
  assert.equal((await call('register',next,sourceB,sourceA)).status,201);
});

test('addressless registration limits the canonical mailbox and leaves other mailboxes available',async t=>{
  const {call,registration,seed,firstMailKey,advance}=fixture(t);
  const first=await registration('artist');
  await seed('register-mail:'+firstMailKey(),24);
  const alternate={...first,email:' ARTIST@Example.Test ',username:'another'};
  assert.equal((await call('register',{...alternate,challengeId:randomUUID()})).status,401);
  const denied=await call('register',first,undefined,sourceA);
  assert.equal(denied.status,429);
  assert.equal(denied.retryAfter,43);
  assert.equal((await call('register',await registration('designer'),undefined,sourceA)).status,201);
  advance(42_100);
  assert.equal((await call('register',first)).status,201);
});
