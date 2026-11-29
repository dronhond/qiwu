import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readSetting,writeSetting} from '../server/configuration.mjs';
import {portal} from '../server/portal.mjs';

const origin='https://presence.test';
async function fixture(t) {
  let now=Date.UTC(2027,0,1);
  t.mock.method(Date,'now',()=>now);
  const records=new Map(), writes=[], gates=new Map();
  const env={QIWU_CONFIG_KEY:randomBytes(32).toString('base64'),SETTINGS:{
    async get(key) {
      const row=records.get(key);
      return row && {etag:row.etag,size:row.bytes.length,body:row.bytes};
    },
    async put(key,bytes,{onlyIf}) {
      const gate=gates.get(key);
      if(gate){gates.delete(key);gate.entered();await gate.wait;}
      const old=records.get(key);
      if(onlyIf.has('if-none-match') && old || onlyIf.has('if-match') && onlyIf.get('if-match')!=='"'+old?.etag+'"')return null;
      const row={bytes,etag:randomUUID()};
      records.set(key,row);writes.push(key);
      return row;
    }
  }};
  const a=randomUUID(),b=randomUUID(), active=randomUUID(), observer=randomUUID(), pending=randomUUID(), foreign=randomUUID();
  async function edit(key,change) {
    const record=await readSetting(env,key);
    return writeSetting(env,key,change(record.value),record.revision);
  }
  const member=(id,status='active')=>({id,status,isAdmin:false,permissions:[],position:''});
  for(const [org,roster] of [[a,[member(active),member(observer),member(pending,'pending')]],[b,[member(active),member(observer),member(foreign)]]]){
    await edit('org-team-'+org.slice(-12),()=>({id:org,name:'工作室',code:org.slice(-12).toUpperCase(),members:roster}));
  }
  for(const id of [active,observer,pending,foreign]){
    await edit('org-account-'+id,()=>({id,epoch:randomUUID(),username:'user',displayName:'同事',groups:[a,b],mustChangePassword:false}));
  }
  async function login(id,org) {
    const secret=randomBytes(32).toString('base64url'),token=createHash('sha256').update(secret).digest('base64');
    const account=(await readSetting(env,'org-account-'+id)).value;
    await edit('org-sessions-'+id,previous=>{
      const sessions=previous?.sessions || [];
      return {sessions:[...sessions,{token,epoch:account.epoch,organizationId:org,until:now+12*3600000}],lastOrganizationId:org};
    });
    return '__Host-qiwu_session='+id+'.'+secret;
  }
  async function call(cookie,org,path,body,overrides={}) {
    const headers={origin,'content-type':'application/json',...overrides.headers};
    if(cookie)headers.cookie=cookie;
    if(org)headers['x-qiwu-organization']=org;
    const request=new Request(origin+'/api/org/'+path,{headers,method:'POST',body:JSON.stringify(body)});
    const response=await portal(request,{...env}); // each request may run on another instance
    assert.match(response.headers.get('cache-control'),/no-store/);
    return {status:response.status,...await response.json()};
  }
  function holdHeartbeat(id){
    let entered, release;
    const ready=new Promise(r=>{entered=r;}),wait=new Promise(r=>{release=r;});
    gates.set('configuration/v1/org-sessions-'+id,{entered,wait});
    return {ready,release};
  }
  const beat=(cookie,org)=>call(cookie,org,'presence/heartbeat',{});
  const query=(cookie,org,ids)=>call(cookie,org,'presence/query',{memberIds:ids});
  return {a,b,active,observer,pending,foreign,edit,writes,login,call,beat,query,holdHeartbeat,
    advance:ms=>{now+=ms;},now:()=>now};
}

test('heartbeats use one durable lease per login, coalesce writes across tabs and expire exactly at 90 seconds',async t=>{
  const f=await fixture(t), browser=await f.login(f.active,f.a), view=await f.login(f.observer,f.a);
  const status=async online=>assert.deepEqual(await f.query(view,f.a,[f.active,f.active]),{status:200,statuses:[{id:f.active,online}]});
  await status(false);
  const before=f.writes.length;
  const simultaneous=await Promise.all([f.beat(browser,f.a),f.beat(browser,f.a),f.beat(browser,f.a)]);
  assert.ok(simultaneous.every(r=>r.status===200 && r.ok));
  f.advance(19_999);
  assert.deepEqual(await f.beat(browser,f.a),{status:200,ok:true});
  await status(true);
  assert.equal(f.writes.length,before+1);
  f.advance(10_001);
  await f.beat(browser,f.a); // next scheduled pulse, 30 seconds after the first
  f.advance(89_999);
  await status(true);
  f.advance(1);
  await status(false);
  assert.equal(f.writes.length,before+2);
  await f.beat(browser,f.a);
  await status(true);
  await f.edit('org-sessions-'+f.active,state=>({...state,sessions:state.sessions.map(s=>({...s,until:f.now()}))}));
  await status(false);
  assert.equal((await f.beat(browser,f.a)).status,401);
});

test('switching or signing out revokes only that login; a late heartbeat cannot restore an old organization',async t=>{
  const f=await fixture(t), desktop=await f.login(f.active,f.a), phone=await f.login(f.active,f.a);
  const viewA=await f.login(f.observer,f.a), viewB=await f.login(f.observer,f.b);
  const online=async (cookie,org)=>(await f.query(cookie,org,[f.active])).statuses[0].online;
  await Promise.all([f.beat(desktop,f.a),f.beat(phone,f.a)]);
  f.advance(30_000);
  const gate=f.holdHeartbeat(f.active);
  const delayed=f.beat(desktop,f.a);
  await gate.ready;
  assert.equal((await f.call(desktop,f.a,'switch',{organizationId:f.b})).status,200);
  gate.release();
  assert.equal((await delayed).status,409);
  assert.equal(await online(viewA,f.a),true);
  assert.equal(await online(viewB,f.b),false);
  await f.beat(desktop,f.b);
  assert.equal(await online(viewB,f.b),true);
  assert.equal((await f.call(phone,f.a,'logout',{})).status,200);
  assert.equal(await online(viewA,f.a),false);
  assert.equal(await online(viewB,f.b),true);
  assert.equal((await f.beat(phone,f.a)).status,401);
  await f.call(desktop,f.b,'switch',{organizationId:f.a});
  assert.equal(await online(viewA,f.a),false);
  assert.equal(await online(viewB,f.b),false);
  await f.call(desktop,f.a,'switch',{organizationId:f.b});
  assert.equal(await online(viewB,f.b),false);
  const logoutGate=f.holdHeartbeat(f.active);
  const lateLogout=f.beat(desktop,f.b);
  await logoutGate.ready;
  await f.call(desktop,f.b,'logout',{});
  logoutGate.release();
  assert.equal((await lateLogout).status,401);
  assert.equal(await online(viewB,f.b),false);
});

test('presence discloses only booleans to active members, excludes outsiders and ignores revoked account sessions',async t=>{
  const f=await fixture(t), viewer=await f.login(f.observer,f.a), writer=await f.login(f.active,f.a);
  const pending=await f.login(f.pending,f.a), outsider=await f.login(f.foreign,f.b);
  await f.beat(writer,f.a);
  assert.equal((await f.query(null,f.a,[f.active])).status,401);
  assert.equal((await f.query(outsider,f.a,[f.active])).status,409);
  assert.equal((await f.query(pending,f.a,[f.active])).status,403);
  assert.equal((await f.beat(pending,f.a)).status,403);
  assert.equal((await f.call(viewer,f.a,'presence/heartbeat',{id:f.active})).status,400);
  assert.equal((await f.call(viewer,f.a,'presence/query',{memberIds:[f.active]},{headers:{origin:'https://other.test'}})).status,403);
  assert.equal((await f.query(viewer,f.a,Array.from({length:33},()=>randomUUID()))).status,400);
  assert.deepEqual((await f.query(viewer,f.a,[f.active,f.pending,f.foreign,randomUUID()])).statuses,[{id:f.active,online:true}]);
  await f.edit('org-account-'+f.active,a=>({...a,disabled:true}));
  assert.deepEqual((await f.query(viewer,f.a,[f.active])).statuses,[{id:f.active,online:false}]);
  await f.edit('org-account-'+f.active,a=>({...a,disabled:false,epoch:randomUUID()}));
  assert.deepEqual((await f.query(viewer,f.a,[f.active])).statuses,[{id:f.active,online:false}]);
  assert.equal((await f.beat(writer,f.a)).status,401);
});
