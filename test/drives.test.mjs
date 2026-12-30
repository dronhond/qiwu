import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localSettings} from '../server/local-settings.mjs';
import {portal} from '../server/portal.mjs';
import {writeConnection} from '../server/configuration.mjs';
import {freshEmail,mailFixture} from './email-fixture.mjs';

test('organization drive links support conditional CRUD without a COS bucket or outbound fetch, and respect current file permissions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qiwu-drives-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const mailbox=mailFixture();
  const env={...await localSettings(dir),...mailbox.config,QIWU_CLIENT_ADDRESS:'192.0.2.80'};
  const outbound=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected external fetch');});
  const origin='https://portal.test';
  async function call(path,actor,method='GET',data,org=actor?.org){
    const headers={Origin:origin};
    if(actor)headers.Cookie=actor.cookie;
    if(org)headers['X-Qiwu-Organization']=org;
    if(data)headers['Content-Type']='application/json';
    const response=await portal(new Request(origin+'/api/'+path,{method,headers,body:data?JSON.stringify(data):undefined}),env);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    return {status:response.status,data:await response.json(),cookie:response.headers.get('Set-Cookie')?.split(';')[0]};
  }
  async function account(name){
    const email=freshEmail();
    const challenge=await call('org/email/code',null,'POST',{email,purpose:'register'});
    assert.equal(challenge.status,200);
    const res=await call('org/register',null,'POST',{username:name,displayName:name,password:crypto.randomUUID(),
      email,challengeId:challenge.data.challengeId,code:mailbox.code(email)});
    assert.equal(res.status,201);
    return {cookie:res.cookie,id:res.data.user.id};
  }
  const owner=await account('drive-owner'),member=await account('drive-member');
  assert.equal((await call('drives',null)).status,401);
  assert.equal((await call('drives',member)).status,403);
  const group=(await call('org/organizations',owner,'POST',{name:'素材组',allowDirectJoin:true})).data.user.activeOrganization;
  owner.org=group.id;member.org=group.id;
  assert.equal((await call('org/join',member,'POST',{code:group.code})).status,200);
  const initial=await call('drives',owner);
  assert.deepEqual(initial.data,{drives:[],revision:null,canManage:true});

  const input={title:'项目源文件',url:'https://pan.baidu.com/s/FixtureToken?folder=art#subdir',accessCode:'code-9351',note:'版本交付目录'};
  const created=await call('drives',owner,'POST',{...input,revision:null});
  assert.equal(created.status,201);
  const {id,kind,...saved}=created.data.drives[0];
  assert.equal(kind,'folder');assert.deepEqual(saved,input);
  assert.equal((await call('drives',owner,'POST',{...input,revision:null})).status,409);
  const visible=await call('drives',member);
  assert.equal(visible.data.canManage,false);
  assert.deepEqual(visible.data.drives,created.data.drives);
  const record=await env.SETTINGS.get('organizations/'+group.id+'/configuration/v1/shared-drives');
  assert.ok(record);
  const raw=new Uint8Array(await record.arrayBuffer());
  const plaintext=new TextDecoder().decode(raw);
  for(const text of [input.title,input.url,input.note,input.accessCode])assert.ok(!plaintext.includes(text));
  const path='drives/'+id;
  const revision=visible.data.revision;
  for(const [endpoint,method,data] of [['drives','POST',input],[path,'PATCH',{title:'修改'}],[path,'DELETE',{}]]){
    assert.equal((await call(endpoint,member,method,{...data,revision})).status,403);
  }
  for(const bad of [{url:'http://example.test/x'},{url:'data:text/plain,foo'},{url:'https://user:pass@example.test/s'},
    {url:'https:///example.test/x'},{url:'https://example.test/file\u202e'},{url:input.url+'\n'},
    {kind:'executable'},{title:''},{note:'x'.repeat(501)},{accessCode:'x'.repeat(65)},{unexpected:true}]){
    assert.equal((await call(path,owner,'PATCH',{...bad,revision})).status,400);
  }
  assert.equal((await call(path,owner,'PATCH',{note:'missing revision'})).status,400);
  const changes=await Promise.all(['草稿','定稿'].map(title=>call(path,owner,'PATCH',{title,revision})));
  assert.deepEqual(changes.map(r=>r.status).sort(),[200,409]);
  const latest=changes.find(r=>r.status===200).data;
  const edited=await call(path,owner,'PATCH',{revision:latest.revision,url:'https://team.example.test/nextcloud/s/score#v2',kind:'file',accessCode:''});
  assert.equal(edited.status,200);
  assert.equal(edited.data.drives[0].url,'https://team.example.test/nextcloud/s/score#v2');
  assert.equal(edited.data.drives[0].kind,'file');assert.equal(edited.data.drives[0].accessCode,'');
  assert.equal(edited.data.drives[0].note,input.note);
  assert.equal((await call('org/users/'+member.id,owner,'PATCH',{permissions:[]})).status,200);
  const forbidden=await call('drives',member);
  assert.equal(forbidden.status,403);assert.deepEqual(Object.keys(forbidden.data),['error']);
  const other=(await call('org/organizations',member,'POST',{name:'新组织'})).data.user.activeOrganization;
  assert.equal((await call('drives',member)).status,409);
  member.org=other.id;
  assert.deepEqual((await call('drives',member)).data,{drives:[],revision:null,canManage:true});
  assert.equal((await call(path,member,'DELETE',{revision:null})).status,404);
  assert.equal((await call(path,owner,'DELETE',{revision})).status,409);
  const deleted=await call(path,owner,'DELETE',{revision:edited.data.revision});
  assert.equal(deleted.status,200);assert.deepEqual(deleted.data.drives,[]);
  assert.equal((await call(path,owner,'DELETE',{revision:deleted.data.revision})).status,404);
  const full=Array.from({length:100},(_,i)=>({...input,title:'共享目录 '+i,id:crypto.randomUUID(),kind:'folder'}));
  const fullRevision=await writeConnection({...env,QIWU_ORG_ID:group.id},'shared-drives',{drives:full},deleted.data.revision);
  assert.equal((await call('drives',owner,'POST',{...input,revision:fullRevision})).status,422);
  assert.equal((await call('drives',owner)).data.drives.length,100);
  assert.equal(outbound.mock.callCount(),0);
});
