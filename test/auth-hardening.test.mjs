import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import test from 'node:test';
import {organizationRoutes} from '../server/organization.mjs';

const origin='https://accounts.example.test';
function fixture() {
  const records=new Map();
  const env={
    QIWU_COOKIE_PATH:'/qiwu/',
    QIWU_BOOTSTRAP_PASSWORD:randomUUID(),
    QIWU_CONFIG_KEY:randomBytes(32).toString('base64'),
    SETTINGS:{
      async get(key){return records.get(key);},
      async put(key,body,{onlyIf}){
        const old=records.get(key);
        if(onlyIf.has('if-none-match') && old)return null;
        if(onlyIf.has('if-match') && onlyIf.get('if-match')!=='"'+old?.etag+'"')return null;
        const row={body,size:body.length,etag:randomUUID()};
        records.set(key,row);
        return row;
      }
    }
  };
  async function call(route,data,{cookie,org,method=data?'POST':'GET'}={}) {
    const headers={origin,'content-type':'application/json'};
    if(cookie)headers.cookie=cookie;
    if(org)headers['x-qiwu-organization']=org;
    const request=new Request(origin+'/api/org/'+route,{method,headers,body:JSON.stringify(data)});
    const response=await organizationRoutes(request,env);
    const setCookie=response.headers.get('set-cookie');
    assert.match(response.headers.get('cache-control'),/no-store/);
    return {status:response.status,cookie:setCookie?.split(';')[0],data:await response.json()};
  }
  return {call,records,env};
}

test('account fields reject non-scalar values and line controls before session or mail writes',async()=>{
  const {call,records}=fixture();
  for(const [route,data] of [
    ['login',{username:'admin\n',password:'test'}],
    ['login',{username:['admin'],password:'test'}],
    ['login',{username:'admin',password:{value:'test'}}],
    ['login',{username:'admin',password:'test',rememberMe:1}],
    ['email/login',{email:'a@example.test',challengeId:[randomUUID()],code:'000000'}],
    ['email/code',{email:'a@example.test\r\n',purpose:'register'}],
    ['register',{username:'example',displayName:'成员',position:null,password:randomUUID()}],
    ['register',{username:'example',displayName:'成员',position:'a'.repeat(33),password:randomUUID()}],
    ['login',JSON.parse('{"username":"admin","password":"x","__proto__":{}}')],
    ['login',[{username:'admin'}]]
  ]){
    const res=await call(route,data);
    assert.equal(res.status,400,route);
    assert.equal(res.cookie,undefined);
  }
  assert.equal(records.size,0);
});

test('organization and profile fields preserve punctuation and emoji but reject control characters atomically',async()=>{
  const {call,env}=fixture();
  const initial=await call('login',{username:'admin',password:env.QIWU_BOOTSTRAP_PASSWORD});
  assert.equal(initial.status,200);
  const changed=await call('password',{currentPassword:env.QIWU_BOOTSTRAP_PASSWORD,newPassword:randomUUID()+' <&>"\''},initial);
  assert.equal(changed.status,200);
  const {cookie}=changed;
  const name='星潮 & 光影 · 制作组',position='角色美术 / 3D';
  const group=await call('organizations',{name,position},{cookie});
  assert.equal(group.status,201);
  const scope={cookie,org:group.data.user.activeOrganization.id,method:'PATCH'};
  const displayName='林子 👩‍🎨 · O\'Brien <原画> & "A"';
  assert.equal((await call('profile',{displayName},scope)).status,200);
  for(const ch of ['\0','\r','\n','\u0085','\u2028','\u2029','\u202e','\u2066','\u200b','\ufeff','\ud800']){
    assert.equal((await call('organization',{name:'组'+ch+'名'},scope)).status,400);
    assert.equal((await call('profile',{displayName:'临时',position:'美'+ch+'术'},scope)).status,400);
    assert.equal((await call('profile',{displayName:'成员'+ch,position:'临时'},scope)).status,400);
  }
  assert.equal((await call('join',{code:group.data.user.activeOrganization.code+'\n'},{cookie})).status,400);
  assert.equal((await call('users/'+group.data.user.id,{permissions:[['files']]},scope)).status,400);
  const current=await call('session',undefined,{cookie});
  assert.equal(current.data.user.activeOrganization.name,name);
  assert.equal(current.data.user.position,position);
  assert.equal(current.data.user.displayName,displayName);
});

test('mounted sessions reject ambiguous cookie names without invalidating a legitimate session',async()=>{
  const {call,env}=fixture();
  const signIn=()=>call('login',{username:'admin',password:env.QIWU_BOOTSTRAP_PASSWORD,rememberMe:true});
  const first=await signIn(),second=await signIn();
  assert.equal(first.status,200);
  assert.equal(second.status,200);
  const session=async cookie=>(await call('session',undefined,{cookie})).data.user;
  assert.equal(await session(first.cookie+'; '+second.cookie),null);
  assert.equal(await session(second.cookie+'; '+first.cookie),null);
  assert.equal((await session('lang=zh; '+first.cookie)).username,'admin');
  assert.equal((await session(second.cookie)).username,'admin');
});
