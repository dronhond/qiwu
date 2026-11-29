import assert from 'node:assert/strict';
import test from 'node:test';
import {readSetting,writeSetting} from '../server/configuration.mjs';
import {organizationRoutes,authenticatedUser} from '../server/organization.mjs';
import {freshEmail,mailFixture} from './email-fixture.mjs';

const mailbox=mailFixture();

function mockEnv(extra={}) {
  const blobs = new Map();
  const SETTINGS = {
    async get(key) {
      const saved=blobs.get(key);
      return saved ? {etag:saved.etag, size:saved.data.length, body:new Blob([saved.data]).stream()} : null;
    },
    async put(key,data,{onlyIf}) {
      const prior=blobs.get(key);
      if (onlyIf.has('If-None-Match') && prior) return null;
      if (onlyIf.has('If-Match') && onlyIf.get('If-Match')!=='"'+prior?.etag+'"') return null;
      const saved={data,etag:crypto.randomUUID()};
      blobs.set(key,saved);return {etag:saved.etag};
    }
  };
  return {SETTINGS,...mailbox.config,QIWU_CONFIG_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),QIWU_BOOTSTRAP_PASSWORD:'first-fixture-secret',...extra};
}
const env=mockEnv(), origin='https://test.invalid';
async function invoke(path,method='GET',body,ticket,overrides={}) {
  const headers={Origin:origin,'Content-Type':'application/json',...(ticket?{Cookie:ticket}:{}),...overrides.headers};
  const req=new Request((overrides.origin||origin)+'/api/org/'+path,{method,headers,body:body?JSON.stringify(body):undefined});
  const res=await organizationRoutes(req,overrides.env||env);
  assert.equal(res.headers.get('Cache-Control'),'private, no-store');
  const result=await res.json(), cookie=res.headers.get('Set-Cookie');
  const raw=JSON.stringify(result);
  assert.doesNotMatch(raw,/fixture-secret|org-sessions|mustNeverLeak|verifier|\"epoch\"|\"hash\"|\"salt\"/);
  return {status:res.status,result,cookie,ticket:cookie?.split(';')[0]};
}
const login=(username,password,overrides)=>invoke('login','POST',{username,password},null,overrides);

const request=(ticket,path,body,org,method='POST',opts={})=>
  invoke(path,method,body,ticket,{...opts,headers:{...(org?{'X-Qiwu-Organization':org}:{}),...opts.headers}});
const me=(ticket,opts)=>invoke('session','GET',null,ticket,opts);
let client=0;
async function emailProof(email,purpose,ticket,opts) {
  const sent=await request(ticket,'email/code',{email,purpose},null,'POST',opts);
  assert.equal(sent.status,200,JSON.stringify(sent.result));
  return {email,challengeId:sent.result.challengeId,code:mailbox.code(email)};
}
async function register(name,opts={}) {
  const email=freshEmail();
  const sender={env:{...(opts.env||env),QIWU_CLIENT_ADDRESS:'192.0.2.'+(++client)}};
  const proof=await emailProof(email,'register',null,sender);
  return request(null,'register',{username:name,displayName:name,password:'a-long-test-fixture',...proof},null,'POST',{...opts,env:sender.env});
}
const alice=await register('alice'),bob=await register('bob'),eve=await register('eve');
for (const resp of [alice,bob,eve]) {
  assert.equal(resp.status,201);assert.ok(resp.ticket);
  assert.equal(resp.result.user.activeOrganization,null);
  assert.deepEqual(resp.result.user.organizations,[]);
  assert.deepEqual(resp.result.user.permissions,[]);
  assert.equal(resp.result.user.isAdmin,false);
}
assert.equal((await register('alice')).status,409);
assert.equal((await register('admin')).status,409);
assert.equal((await login('alice','a-long-test-fixture')).status,200);
const adminInit=await login('admin',env.QIWU_BOOTSTRAP_PASSWORD);
assert.equal(adminInit.result.user.mustChangePassword,true);
assert.equal(adminInit.result.user.activeOrganization,null);
assert.equal((await request(adminInit.ticket,'organizations',{name:'Too early'})).status,403);
const adminChanged=await request(adminInit.ticket,'password',{currentPassword:env.QIWU_BOOTSTRAP_PASSWORD,newPassword:'reset-long-test-fixture'});
assert.equal(adminChanged.result.user.activeOrganization,null);
assert.equal((await me(adminInit.ticket)).result.user,null);
assert.equal((await login('admin',env.QIWU_BOOTSTRAP_PASSWORD)).status,401);
assert.match(alice.cookie,/HttpOnly; SameSite=Strict/);
const create=async(who,name,allowDirectJoin=false)=>{
  const res=await request(who.ticket,'organizations',{name,allowDirectJoin,position:'制作人'});
  assert.equal(res.status,201);assert.equal(res.result.user.isAdmin,true);return res.result.user.activeOrganization;
};
const A=await create(alice,'第一个组织'),B=await create(bob,'第二个组织',true),C=await create(alice,'第三个组织');
const switchTo=(w,g)=>request(w.ticket,'switch',{organizationId:g?.id??null});
const join=(w,g)=>request(w.ticket,'join',{code:g.code,position:'成员'});
const patch=(w,g,id,data)=>request(w.ticket,'users/'+id,data,g.id,'PATCH');
const members=(w,g)=>request(w.ticket,'users',null,g.id,'GET');
assert.equal(A.legacy,false);assert.match(A.code,/^[0-9A-F]{12}$/);assert.notEqual(B.id,A.id);
assert.equal((await switchTo(eve,A)).status,403);
assert.equal((await switchTo(adminChanged,A)).status,403);
assert.equal((await members(alice,A)).status,409); // C is selected
assert.equal((await switchTo(alice,A)).status,200);
assert.equal((await members(alice,A)).result.users.length,1);
assert.equal((await patch(alice,A,bob.result.user.id,{position:'试探'})).status,404);
assert.equal((await patch(alice,A,alice.result.user.id,{isAdmin:false})).status,409);
const application=await join(bob,A);
assert.equal(application.status,200);assert.equal(application.result.user.activeOrganization.id,B.id);
assert.equal(application.result.user.organizations.find(g=>g.id===A.id).status,'pending');
assert.equal((await members(alice,A)).result.users.length,2);
assert.equal((await switchTo(bob,A)).status,403);
assert.equal((await request(bob.ticket,'cancel',{organizationId:A.id})).status,200);
await join(bob,A);
assert.equal((await patch(alice,A,bob.result.user.id,{status:'active',permissions:['files'],position:'原画'})).status,200);
const selected=await switchTo(bob,A);
assert.deepEqual(selected.result.user.permissions,['files']);
assert.equal(selected.result.user.isAdmin,false);assert.equal(selected.result.user.position,'原画');
assert.equal((await members(bob,A)).status,403);
assert.equal((await patch(bob,A,bob.result.user.id,{permissions:['projects.accept']})).status,403);
for (const permission of ['projects.publish','projects.accept']) {
  assert.equal((await patch(alice,A,bob.result.user.id,{permissions:[permission],position:'音乐'})).status,200);
  const scoped=(await me(bob.ticket)).result.user;
  assert.equal(scoped.position,'音乐');
  assert.deepEqual(scoped.permissions,[permission]);
}
assert.equal((await patch(alice,A,bob.result.user.id,{permissions:['projects.review']})).status,400);
assert.equal((await patch(alice,A,bob.result.user.id,{newPassword:'steal-account-password'})).status,400);
const bSession2=await login('bob','a-long-test-fixture');
assert.equal(bSession2.result.user.activeOrganization.id,A.id);
assert.equal((await me(bSession2.ticket)).result.user.activeOrganization.id,A.id);
assert.equal((await switchTo(bSession2,B)).result.user.isAdmin,true);
assert.equal((await me(bob.ticket)).result.user.activeOrganization.id,A.id); // device 1 still A
assert.equal((await login('bob','a-long-test-fixture')).result.user.activeOrganization.id,B.id);
await switchTo(bob,A); // choosing explicitly on an older device makes it the latest choice
assert.equal((await patch(alice,A,bob.result.user.id,{status:'disabled'})).status,200);
assert.equal((await me(bob.ticket)).result.user.activeOrganization,null);
const fallbackLogin=await login('bob','a-long-test-fixture');
assert.equal(fallbackLogin.result.user.activeOrganization.id,B.id);
assert.ok(fallbackLogin.result.user.isAdmin);
assert.equal((await me(bSession2.ticket)).result.user.isAdmin,true); // isolated organization
assert.equal((await join(bSession2,A)).status,403); // cannot re-join to erase suspension
const accepted=await join(eve,B);
assert.equal(accepted.result.user.activeOrganization.id,B.id);
assert.deepEqual(accepted.result.user.permissions,['files','repositories','documents']);
assert.ok((await me(bSession2.ticket)).result.user.permissions.includes('projects.accept'));
assert.ok((await me(bSession2.ticket)).result.user.permissions.includes('projects.publish'));
assert.equal((await request(eve.ticket,'profile',{position:'管理员'},B.id,'PATCH')).result.user.isAdmin,false);
assert.equal((await patch(bSession2,B,eve.result.user.id,{isAdmin:true})).status,200);
const race=await Promise.all([patch(eve,B,eve.result.user.id,{isAdmin:false}),patch(bSession2,B,bob.result.user.id,{isAdmin:false})]);
assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
const owner=(await me(eve.ticket)).result.user.isAdmin?eve:bSession2;
assert.equal((await request(owner.ticket,'organization',{allowDirectJoin:false,name:'改名后'},B.id,'PATCH')).status,200);
const leave=await request(owner.ticket,'switch',{organizationId:null});
assert.equal(leave.result.user.activeOrganization,null);
assert.equal((await register('cross-site',{headers:{Origin:'https://unexpected.test'}})).status,403);
const out=await request(alice.ticket,'logout');
assert.match(out.cookie,/Max-Age=0/);assert.equal((await me(alice.ticket)).result.user,null);
const nest=mockEnv({QIWU_COOKIE_PATH:'/qiwu/'});
assert.match((await register('nested',{env:nest})).cookie,/^__Secure-qiwu_session=.*Path=\/qiwu\//);
const publicOnly=mockEnv({QIWU_BOOTSTRAP_PASSWORD:null});
assert.equal((await register('standalone',{env:publicOnly})).status,201);
assert.equal((await login('admin','anything',{env:publicOnly})).status,503);
const attempts=await Promise.all(Array.from({length:3},()=>register('racing')));
assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409,409]);
const firstRun=mockEnv();
const concurrentStartup=await Promise.all([
  login('admin',firstRun.QIWU_BOOTSTRAP_PASSWORD,{env:firstRun}),
  register('freshone',{env:firstRun}),login('admin',firstRun.QIWU_BOOTSTRAP_PASSWORD,{env:firstRun}),
  register('freshtwo',{env:firstRun})
]);
assert.equal(concurrentStartup[0].result.user.id,concurrentStartup[2].result.user.id);
assert.ok(concurrentStartup.every(x=>x.ticket && !x.result.user.activeOrganization && !x.result.user.isAdmin));
assert.equal((await readSetting(firstRun,'org-team-legacy')).value,null);
const registrationFailure=mockEnv(),storeAccount=registrationFailure.SETTINGS.put;
let lostAccountReply=false;
registrationFailure.SETTINGS.put=async(key,data,opts)=>{
  const result=await storeAccount(key,data,opts);
  if(!lostAccountReply && key.includes('/org-account-') && result){lostAccountReply=true;throw Error('Lost account save result');}
  return result;
};
const recoveredRegistration=await register('recovered',{env:registrationFailure});
assert.equal(lostAccountReply,true);assert.equal(recoveredRegistration.status,201);
assert.equal((await me(recoveredRegistration.ticket,{env:registrationFailure})).result.user.username,'recovered');
const interrupted=mockEnv(),originalPut=interrupted.SETTINGS.put;
let interruptedClaim=false;
interrupted.SETTINGS.put=async(key,data,options)=>{
  if(!interruptedClaim && key.includes('/mail-owner-')){interruptedClaim=true;throw Error('Index unavailable');}
  return originalPut(key,data,options);
};
assert.equal((await register('recoverable',{env:interrupted})).status,503);
assert.ok(interruptedClaim);
const recovered=await login('recoverable','a-long-test-fixture',{env:interrupted});
assert.equal(recovered.status,200);assert.ok(recovered.result.user.emailMasked);
// Simulate two UUIDs with identical public codes. Full UUIDs cannot resolve
// to each other's member records; the allocation retries with a fresh code.
const collision='12341234-1234-4123-8123-'+C.id.slice(-12);
assert.equal((await request(eve.ticket,'switch',{organizationId:collision})).status,403);
const realUUID=crypto.randomUUID.bind(crypto),realGet=env.SETTINGS.get,realPut=env.SETTINGS.put;
let collided=false,lostReply=false;
try{
  Object.defineProperty(crypto,'randomUUID',{value:()=>collision,configurable:true});
  env.SETTINGS.get=async key=>{
    if(key.endsWith('org-team-'+C.id.slice(-12))){
      collided=true;Object.defineProperty(crypto,'randomUUID',{value:realUUID,configurable:true});
    }
    return realGet(key);
  };
  env.SETTINGS.put=async(key,data,opts)=>{
    const result=await realPut(key,data,opts);
    if(!lostReply&&key.includes('/org-team-')&&result){lostReply=true;throw Error('Simulated transport interruption after commit');}
    return result;
  };
  const recovered=await create(eve,'恢复后可见');
  assert.equal(collided,true);assert.equal(lostReply,true);assert.notEqual(recovered.code,C.code);
  assert.equal((await me(eve.ticket)).result.user.activeOrganization.id,recovered.id);
}finally{
  Object.defineProperty(crypto,'randomUUID',{value:realUUID,configurable:true});
  env.SETTINGS.get=realGet;env.SETTINGS.put=realPut;
}
let limited;
for(let i=0;i<17;i++)limited=await login('nobody','wrong',{headers:{'X-Forwarded-For':'192.0.2.'+i}});
assert.equal(limited.status,429);
const legacy=mockEnv(), first=await readSetting(env,'org-account-'+alice.result.user.id);
const old={...first.value,status:'active',position:'主美',isAdmin:true,permissions:['files'],groups:undefined};
const pending={...old,id:crypto.randomUUID(),epoch:crypto.randomUUID(),username:'pending',status:'pending',isAdmin:false};
await writeSetting(legacy,'organization-v1',[old,pending],null);
await writeSetting(legacy,'cos',{bucket:'legacy-bucket-123'},null);
const secret='a'.repeat(43),token=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret));
const b64Token=btoa(String.fromCharCode(...new Uint8Array(token)));
await writeSetting(legacy,'org-sessions-'+old.id,[{token:b64Token,epoch:old.epoch,until:Date.now()+60000}],null);
const oldSession='__Host-qiwu_session='+old.id+'.'+secret;
const migrated=(await me(oldSession,{env:legacy})).result.user;
assert.equal(migrated.activeOrganization.id,'legacy');assert.equal(migrated.activeOrganization.legacy,true);
assert.equal(migrated.isAdmin,true);assert.equal(migrated.position,'主美');
const pendingLogin=await login('pending','a-long-test-fixture',{env:legacy});
assert.equal(pendingLogin.status,200);assert.equal(pendingLogin.result.user.activeOrganization,null);
assert.equal(pendingLogin.result.user.organizations[0].status,'pending');
const immigrant=await register('outsider',{env:legacy});
assert.equal(immigrant.result.user.activeOrganization,null);
assert.equal((await request(immigrant.ticket,'switch',{organizationId:'legacy'},null,'POST',{env:legacy})).status,403);
assert.equal((await request(immigrant.ticket,'organizations',{name:'示例组织',legacy:true},null,'POST',{env:legacy})).status,400);
const opaque=await authenticatedUser(new Request(origin,{headers:{Cookie:immigrant.ticket}}),legacy);
assert.deepEqual(opaque.permissions,[]);assert.equal(opaque.isAdmin,false);
const misplacedBootstrap=await login('admin',legacy.QIWU_BOOTSTRAP_PASSWORD,{env:legacy});
assert.equal(misplacedBootstrap.result.user.activeOrganization,null); // an existing legacy team's original admin remains in charge
const resourceOnly=mockEnv();await writeSetting(resourceOnly,'cos',{bucket:'existing-123'},null);
const resourceUser=await register('early-registrant',{env:resourceOnly});
assert.equal(resourceUser.result.user.activeOrganization,null);
const custodian=await login('admin',resourceOnly.QIWU_BOOTSTRAP_PASSWORD,{env:resourceOnly});
assert.equal(custodian.result.user.activeOrganization.id,'legacy');assert.equal(custodian.result.user.mustChangePassword,true);

const authEnv=mockEnv({QIWU_CLIENT_ADDRESS:'192.0.2.90'}), opts={env:authEnv};
const credentials={username:'verified',displayName:'会员',password:'long-password-for-email'};
const usedAddress=freshEmail();
assert.ok((await request(null,'register',credentials,null,'POST',opts)).status>=400);
assert.equal((await login(credentials.username,credentials.password,opts)).status,401);
const {result:anonymous}=await me(null,opts);
assert.equal(anonymous.user,null);
const proof=await emailProof(usedAddress,'register',null,opts);
const pair=await Promise.all([credentials,{...credentials,username:'concurrent'}].map(data=>
  request(null,'register',{...data,...proof},null,'POST',opts)));
assert.deepEqual(pair.map(r=>r.status).sort(),[201,401]);
const verified=pair.find(r=>r.status===201).result.user;
assert.ok(verified.emailMasked && !JSON.stringify(verified).includes(usedAddress));
const originalLogin=await login(verified.username,credentials.password,opts);
assert.equal(originalLogin.status,200);
const firstOrganization=await request(originalLogin.ticket,'organizations',{name:'第一组'},null,'POST',opts);
const secondOrganization=await request(originalLogin.ticket,'organizations',{name:'第二组'},null,'POST',opts);
assert.equal(firstOrganization.status,201);
assert.equal(secondOrganization.status,201);
const previousId=secondOrganization.result.user.activeOrganization.id;
const recordKey='org-sessions-'+verified.id;
const beforeUpgrade=await readSetting(authEnv,recordKey);
// Reproduce a pre-upgrade account that logs out before logging in again.
await writeSetting(authEnv,recordKey,beforeUpgrade.value.sessions,beforeUpgrade.revision);
const legacyRevision=(await readSetting(authEnv,recordKey)).revision;
assert.equal((await me(originalLogin.ticket,opts)).result.user.activeOrganization.id,previousId);
assert.equal((await readSetting(authEnv,recordKey)).revision,legacyRevision);
assert.equal((await request(originalLogin.ticket,'logout',null,null,'POST',opts)).status,200);
const actualNow=Date.now;
let elapsed=0;
try {
  Date.now=()=>actualNow()+elapsed;
  elapsed+=61000;
  const code=await emailProof(usedAddress,'login',null,opts);
  const logged=await request(null,'email/login',code,null,'POST',opts);
  assert.equal(logged.status,200);assert.equal(logged.result.user.id,verified.id);
  assert.equal(logged.result.user.activeOrganization.id,previousId);
  const lobby=await request(logged.ticket,'switch',{organizationId:null},null,'POST',opts);
  assert.equal(lobby.result.user.activeOrganization,null);
  assert.equal((await login(verified.username,credentials.password,opts)).result.user.activeOrganization.id,previousId);
  assert.equal((await me(logged.ticket,opts)).result.user.activeOrganization,null);
  assert.equal((await request(null,'email/login',code,null,'POST',opts)).status,401);
  elapsed+=61000;
  const duplicate=await emailProof(usedAddress,'register',null,opts);
  const taken=await request(null,'register',{...credentials,username:'duplicate',...duplicate},null,'POST',opts);
  assert.equal(taken.status,409);
  assert.equal((await login('duplicate',credentials.password,opts)).status,401);

  const oldAccount=await login('admin',authEnv.QIWU_BOOTSTRAP_PASSWORD,opts);
  assert.equal(oldAccount.result.user.emailMasked,null);
  const newPassword='after-change-fixture-password';
  const changed=await request(oldAccount.ticket,'password',{currentPassword:authEnv.QIWU_BOOTSTRAP_PASSWORD,newPassword},null,'POST',opts);
  const bindingEmail=freshEmail(), bind=await emailProof(bindingEmail,'bind',changed.ticket,opts);
  assert.equal((await request(changed.ticket,'email/bind',{...bind,currentPassword:'bad-password'},null,'POST',opts)).status,401);
  assert.equal((await request(null,'email/login',bind,null,'POST',opts)).status,401);
  assert.equal((await request(changed.ticket,'email/bind',{...bind,currentPassword:newPassword},null,'POST',opts)).status,200);
  elapsed+=61000;
  const oldLogin=await emailProof(bindingEmail,'login',null,opts);
  assert.equal((await request(null,'email/login',oldLogin,null,'POST',opts)).result.user.username,'admin');
}finally{Date.now=actualNow;}

async function checkInvitations() {
  const opts={env:mockEnv()};
  const as=(who,path,body,group,method='POST')=>request(who?.ticket,path,body,group?.id,method,opts);
  const owner=await register('invite-owner',opts);
  const guest=await register('invite-guest',opts);
  const member=await register('invite-member',opts);
  const applicant=await register('invite-applicant',opts);
  const createGroup=async(name,allowDirectJoin)=>(await as(owner,'organizations',{name,allowDirectJoin})).result.user.activeOrganization;
  const other=await createGroup('另一个组织',true);
  const group=await createGroup('受邀团队',false);
  const issue=who=>as(who,'invitations',{},group);
  const preview=(token,who)=>as(who,'invitation/preview',{token});
  const joinVia=(who,token)=>as(who,'join',{token,position:'音乐'});
  const revoke=(who,token)=>as(who,'invitations',{token},group,'DELETE');
  const changePolicy=allowDirectJoin=>as(owner,'organization',{allowDirectJoin},group,'PATCH');
  const changeMember=(who,fields)=>as(owner,'users/'+who.result.user.id,fields,group,'PATCH');

  assert.equal((await issue(null)).status,401);
  assert.equal((await as(owner,'invitations',{},other)).status,409);
  const [link,second]=await Promise.all([issue(owner),issue(owner)]);
  assert.equal(link.status,200);assert.equal(second.status,200);
  assert.deepEqual(second.result,link.result);
  const {token,expiresAt}=link.result;
  assert.ok(!token.toLowerCase().includes(group.id) && !token.toLowerCase().includes(group.code.toLowerCase()));
  assert.deepEqual((await preview(token)).result,{name:group.name,allowDirectJoin:false,expiresAt,membership:null});
  assert.equal((await preview(group.code)).status,400);
  assert.equal((await preview(crypto.randomUUID()+'.'+crypto.randomUUID())).status,410);
  assert.equal((await preview(token.split('.')[0]+'.'+crypto.randomUUID())).status,410);
  assert.equal((await joinVia(null,token)).status,401);
  assert.equal((await as(guest,'join',{token,code:group.code})).status,400);
  const requested=await Promise.all([joinVia(applicant,token),joinVia(applicant,token)]);
  for(const response of requested){
    assert.equal(response.status,200);
    assert.equal(response.result.joinStatus,'pending');
    assert.equal(response.result.user.activeOrganization,null);
    assert.equal(response.result.user.organizations.length,1);
  }
  assert.equal((await preview(token,applicant)).result.membership,'pending');
  // Admission follows the current policy even when a link was issued before the change.
  assert.equal((await changePolicy(true)).status,200);
  assert.equal((await preview(token,guest)).result.allowDirectJoin,true);
  const joined=await joinVia(member,token);
  assert.equal(joined.status,200);assert.equal(joined.result.joinStatus,'active');
  assert.equal(joined.result.user.activeOrganization.id,group.id);
  assert.equal(joined.result.user.isAdmin,false);
  assert.equal((await joinVia(member,token)).result.user.organizations.length,1);
  assert.equal((await preview(token,member)).result.membership,'active');
  assert.equal((await issue(member)).status,403);
  assert.equal((await revoke(member,token)).status,403);
  assert.equal((await changeMember(member,{status:'disabled'})).status,200);
  assert.equal((await joinVia(member,token)).status,403);
  assert.equal((await preview(token,member)).result.membership,'disabled');
  assert.equal((await changePolicy(false)).status,200);
  assert.equal((await joinVia(guest,token)).result.joinStatus,'pending');
  assert.equal((await changeMember(applicant,{status:'active',isAdmin:true})).status,200);
  assert.equal((await joinVia(applicant,token)).result.user.isAdmin,true);
  assert.equal((await issue(applicant)).result.token,token); // delegated admin
  assert.equal((await revoke(applicant,token)).status,200);
  assert.equal((await preview(token)).status,410);
  assert.equal((await joinVia(guest,token)).status,410);
  const replacement=await issue(owner);
  assert.equal(replacement.status,200);assert.notEqual(replacement.result.token,token);
  assert.equal((await revoke(owner,token)).status,410);
  assert.equal((await preview(replacement.result.token)).status,200);

  const now=Date.now;
  try{
    Date.now=()=>replacement.result.expiresAt;
    assert.equal((await preview(replacement.result.token)).status,410);
    const signedIn=await login('invite-owner','a-long-test-fixture',opts);
    assert.equal((await joinVia(signedIn,replacement.result.token)).status,410);
    const renewed=await issue(signedIn);
    assert.equal(renewed.status,200);
    assert.notEqual(renewed.result.token,replacement.result.token);
    assert.equal((await preview(renewed.result.token)).status,200);
  }finally{Date.now=now;}
}
await checkInvitations();
test('remembered password and email sessions survive restarts until their fixed 30-day deadline',async t=>{
  const opts={env:mockEnv({QIWU_COOKIE_PATH:'/qiwu/'})};
  const hour=3_600_000,day=24*hour;
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const email=freshEmail(),password='verified-member-password';
  const credentials={username:'remembered',password};
  const proof=await emailProof(email,'register',null,opts);
  const registered=await invoke('register','POST',{...credentials,displayName:'记住登录',...proof},null,opts);
  assert.match(registered.cookie,/Max-Age=43200;/);
  const team=await request(registered.ticket,'organizations',{name:'记住组织'},null,'POST',opts);
  const org=team.result.user.activeOrganization.id;
  now+=60_001;
  const passwordLogin=body=>invoke('login','POST',{...credentials,...body},null,opts);
  assert.equal((await passwordLogin({rememberMe:'false'})).status,400);
  const code=await emailProof(email,'login',null,opts);
  assert.equal((await invoke('email/login','POST',{...code,rememberMe:1},null,opts)).status,400);
  const mail=await invoke('email/login','POST',{...code,rememberMe:true},null,opts);
  const kept=await passwordLogin({rememberMe:true});
  const unchecked=await passwordLogin({rememberMe:false});
  const unmarked=await passwordLogin({});
  const deadline=now+30*day;
  for(const result of [kept,mail]){
    assert.equal(result.status,200);
    assert.match(result.cookie,/^__Secure-qiwu_session=.*; Path=\/qiwu\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
  }
  assert.equal((await invoke('email/login','POST',{...code,rememberMe:true},null,opts)).status,401);
  for(const result of [unmarked,unchecked])assert.match(result.cookie,/Max-Age=43200;/);
  const disposable=await passwordLogin({rememberMe:true});
  assert.match((await invoke('logout','POST',{},disposable.ticket,opts)).cookie,/Max-Age=0;/);
  assert.equal((await me(disposable.ticket,opts)).result.user,null);
  now+=12*hour;
  for(const result of [unmarked,unchecked])assert.equal((await me(result.ticket,opts)).result.user,null);
  now=deadline-1;
  const switched=await invoke('switch','POST',{organizationId:org},kept.ticket,opts);
  assert.equal(switched.status,200);assert.equal(switched.cookie,null);
  for(const result of [kept,mail])assert.equal((await me(result.ticket,opts)).result.user.activeOrganization.id,org);
  now=deadline;
  for(const result of [kept,mail])assert.equal((await me(result.ticket,opts)).result.user,null);
});

test('password rotation retains the remembered deadline and revokes previous tickets',async t=>{
  const opts={env:mockEnv()},day=86_400_000;
  const start=Date.now();let now=start;
  t.mock.method(Date,'now',()=>now);
  const signedIn=await invoke('login','POST',{username:'admin',password:opts.env.QIWU_BOOTSTRAP_PASSWORD,rememberMe:true},null,opts);
  assert.equal(signedIn.result.user.mustChangePassword,true);
  now+=day;
  const rotate=(ticket,currentPassword,newPassword)=>invoke('password','POST',{currentPassword,newPassword},ticket,opts);
  const rotated=await rotate(signedIn.ticket,opts.env.QIWU_BOOTSTRAP_PASSWORD,'admin-rotated-pass');
  assert.equal(rotated.result.user.mustChangePassword,false);
  assert.match(rotated.cookie,/Max-Age=2505600;/);
  assert.equal((await me(signedIn.ticket,opts)).result.user,null);
  now+=day;
  const changed=await rotate(rotated.ticket,'admin-rotated-pass','admin-updated-pass');
  assert.match(changed.cookie,/Max-Age=2419200;/);
  assert.equal((await me(rotated.ticket,opts)).result.user,null);
  now=start+30*day;
  assert.equal((await me(changed.ticket,opts)).result.user,null);
});
console.log('PASS: individual accounts, independent organizations, approvals, switching per device, scope and stale-context guards, concurrency, bootstrap, CSRF, rate limits and one-time legacy migration.');
