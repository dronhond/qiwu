import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readSetting,writeSetting,writeConnection} from '../server/configuration.mjs';
import {portal} from '../server/portal.mjs';

const origin='https://portal.test';
const uuid=randomUUID;
const create=(text,anchor=null)=>({action:'create',id:uuid(),anchor,text});
const reply=(threadId,text)=>({action:'reply',threadId,id:uuid(),text});
const resolve=(threadId,resolved)=>({action:'resolve',threadId,resolved});
const anchor={quote:'第一段\n文字🙂',prefix:'内容',suffix:'',start:2,version:1};

async function fixture(t) {
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const records=new Map(),writes=[],reads=[];
  const env={QIWU_CONFIG_KEY:randomBytes(32).toString('base64'),SETTINGS:{
    async get(key){
      reads.push(key);
      const row=records.get(key);
      return row&&{body:row.body,size:row.body.length,etag:row.etag};
    },
    async put(key,body,{onlyIf}){
      const old=records.get(key);
      if((onlyIf.has('if-none-match')&&old)||(onlyIf.has('if-match')&&onlyIf.get('if-match')!=='"'+old?.etag+'"'))return null;
      const row={body,etag:uuid()};
      records.set(key,row);
      writes.push(key);
      return row;
    },
    async delete(keys){for(const key of keys)records.delete(key);}
  }};
  const org=uuid(),other=uuid(),id=uuid();
  const person=(name,organization=org)=>({id:uuid(),name,organization,tabId:uuid()});
  const owner=person('原作者'),member=person('审阅人'),admin=person('管理员'),peer=person('同事'),foreign=person('访客',other);
  const groupKey=x=>'org-team-'+x.slice(-12);
  for(const [team,accounts] of [[org,[owner,member,admin,peer]],[other,[foreign]]]){
    const members=accounts.map(a=>({id:a.id,isAdmin:a===admin,position:'美术',status:'active',permissions:['documents']}));
    await writeSetting(env,groupKey(team),{id:team,name:'组织',code:team.slice(-12).toUpperCase(),members},null);
    for(const user of accounts){
      const secret=randomBytes(32).toString('base64url'),epoch=uuid();
      await writeSetting(env,'org-account-'+user.id,{id:user.id,epoch,username:'test',displayName:user.name,groups:[team]},null);
      await writeSetting(env,'org-sessions-'+user.id,{sessions:[{token:createHash('sha256').update(secret).digest('base64'),
        epoch,organizationId:team,until:now+3600000}]},null);
      user.cookie='__Host-qiwu_session='+user.id+'.'+secret;
    }
  }
  async function call(user,path,method='POST',payload,headers={}){
    const response=await portal(new Request(origin+'/api/workspace-documents'+path,{method,headers:{origin,
      'content-type':'application/json',cookie:user?.cookie||'','x-qiwu-organization':user?.organization||org,
      'oai-authenticated-user-id':admin.id,...headers},body:payload?JSON.stringify(payload):undefined}),{...env});
    assert.match(response.headers.get('cache-control'),/no-store/);
    return {status:response.status,...await response.json()};
  }
  const doc={id,title:'示例',content:'内容'+anchor.quote,format:'markdown'};
  assert.equal((await call(owner,'','POST',doc)).status,201);
  const send=(user,data={},docId=id)=>call(user,'/'+docId+'/collaboration','POST',{action:'sync',tabId:user?.tabId,...data});
  const revoke=async user=>{
    const team=await readSetting(env,groupKey(org));
    team.value.members.find(m=>m.id===user.id).permissions=[];
    await writeSetting(env,groupKey(org),team.value,team.revision);
  };
  return {owner,member,admin,peer,foreign,doc,org,env,send,call,records,writes,reads,revoke,advance:ms=>{now+=ms;}};
}

test('a document reader can annotate and reply without modifying the original document',async t=>{
  const {owner,member,admin,peer,doc,send,call,records}=await fixture(t);
  const action=create('请再核对配色。',anchor);
  const first=await send(member,action);
  assert.equal(first.status,200);
  assert.equal(first.threads[0].canResolve,true);
  assert.deepEqual(first.threads[0].anchor,anchor);
  const message=first.threads[0].messages[0];
  assert.deepEqual(message,{id:action.id,authorId:member.id,authorName:member.name,text:action.text,createdAt:message.createdAt});
  assert.ok(Number.isFinite(Date.parse(message.createdAt)));
  assert.equal((await send(peer)).threads[0].canResolve,false);
  assert.equal((await send(peer,resolve(action.id,true))).status,403);
  assert.equal((await send(owner)).threads[0].canResolve,true);
  const response=await send(owner,reply(action.id,'已更新。'));
  assert.equal(response.threads[0].messages[1].authorName,owner.name);
  assert.equal((await send(owner,resolve(action.id,true))).threads[0].resolved,true);
  assert.equal((await send(peer,reply(action.id,'已解决'))).status,409);
  assert.equal((await send(admin,resolve(action.id,false))).threads[0].resolved,false);
  assert.equal((await send(member,resolve(action.id,true))).threads[0].resolved,true);
  assert.equal((await send(member,create('整篇建议'))).threads[1].anchor,null);
  const original=(await call(member,'/'+doc.id,'GET')).document;
  assert.equal(original.version,1);
  assert.equal(original.content,doc.content);
  assert.equal(original.canDelete,false);
  for(const row of records.values())assert.ok(!Buffer.from(row.body).includes(action.text));
});

test('a heartbeat renews only its tab, expires at 40s and skips document and annotation I/O when unchanged',async t=>{
  const {member,owner,send,reads,writes,advance,doc,call}=await fixture(t);
  const first=await send(member,create('配色建议'));
  const next=await send(owner);
  assert.deepEqual(next.viewers,[member,owner].map(user=>({id:user.id,displayName:user.name,role:'美术'})));
  const secondTab=uuid(),since=first.revision;
  const tabs=await send(member,{tabId:secondTab,since});
  assert.deepEqual(tabs.viewers,next.viewers);
  assert.ok(!Object.hasOwn(tabs,'threads'));
  reads.length=writes.length=0;
  advance(12000);
  assert.equal((await send(member,{since})).revision,since);
  assert.equal(writes.length,0);
  assert.ok(!reads.some(path=>path.includes('/workspace-doc-')||path.includes('/doc-notes-')));
  advance(4000);
  await send(member,{since});
  assert.equal(writes.length,1);
  await send(member,{action:'leave'});
  assert.equal((await send(owner,{since})).viewers.length,2);
  advance(24000);
  assert.deepEqual((await send(owner,{since})).viewers.map(user=>user.id),[owner.id]);
  const second={...doc,id:uuid()};
  await call(owner,'','POST',second);
  assert.deepEqual((await send(member,{},second.id)).viewers.map(user=>user.id),[member.id]);
  assert.deepEqual((await send(member,{},second.id)).threads,[]);
});

test('organization, document permission, publication and tombstone checks protect discussions',async t=>{
  const {member,owner,foreign,org,env,doc,send,call,revoke,records}=await fixture(t);
  const path='/'+doc.id+'/collaboration';
  assert.equal((await call(null,path,'POST',{})).status,401);
  assert.equal((await call(member,path,'GET')).status,405);
  assert.equal((await call(member,path,'POST',{}, {origin:'https://other.test'})).status,403);
  assert.equal((await send(foreign)).status,404);
  assert.equal((await call(foreign,'','POST',doc)).status,201);
  assert.equal((await send(member,create('组织内部批注'))).status,200);
  assert.deepEqual((await send(foreign)).threads,[]);
  await revoke(member);
  assert.equal((await send(member)).status,403);
  assert.equal((await send(member,create('无权限'))).status,403);
  assert.deepEqual((await send(owner)).viewers.map(user=>user.id),[owner.id]);
  const scoped={...env,QIWU_ORG_ID:org};
  for(const fields of [{version:0},{version:1,catalogPending:true}]){
    const id=uuid();
    await writeConnection(scoped,'workspace-doc-'+id,{id,createdBy:owner.id,...fields},null);
    assert.equal((await send(owner,{},id)).status,404);
  }
  const word=uuid();
  await writeConnection(scoped,'workspace-doc-'+word,{id:word,createdBy:owner.id,format:'docx',version:1},null);
  assert.equal((await send(owner,create('Word 审阅',anchor),word)).status,200);
  assert.equal((await call(owner,'/'+doc.id,'DELETE',{version:1})).status,200);
  assert.equal((await send(owner)).status,404);
  assert.equal((await send(owner,create('已删除'))).status,404);
  assert.equal([...records.keys()].filter(k=>k.includes('/doc-notes-')).length,1);
});

test('malformed requests cannot forge authors, inject fields or exceed annotation limits',async t=>{
  const {member,send}=await fixture(t);
  const good=create('确认',anchor);
  for(const data of [{...good,authorName:'伪造'},{...good,tabId:''},{action:'other'},{since:[]},
    {...good,role:'伪造'},{...good,text:' '},{...good,text:'字'.repeat(1001)},
    {...good,text:'\u0000'},{...good,id:'invalid'},{...good,anchor:{...anchor,version:0}},
    {...good,anchor:{...anchor,quote:'x'.repeat(501)}},{...good,anchor:{...anchor,start:-1}},
    {...good,anchor:{...anchor,prefix:'x'.repeat(41)}},{...good,anchor:{...anchor,html:'unsafe'}},
    {action:'leave',threadId:uuid()},resolve(uuid(),'true')]){
    assert.equal((await send(member,data)).status,400);
  }
  assert.equal((await send(member,create('x'.repeat(13000)))).status,413);
  assert.equal((await send(member,reply(uuid(),'回复'))).status,404);
  assert.equal((await send(member,create('字'.repeat(1000),{...anchor,quote:'字'.repeat(500)}))).status,200);
});

test('retries, lost acknowledgements, concurrent replies and multiple pages preserve each message once',async t=>{
  const {env,member,owner,peer,send,records}=await fixture(t);
  const action=create('请核对'),put=env.SETTINGS.put;
  let lose=true;
  env.SETTINGS.put=async(key,bytes,options)=>{
    const result=await put(key,bytes,options);
    if(result&&key.includes('/doc-room-')&&lose){lose=false;throw Error('lost ACK');}
    return result;
  };
  assert.equal((await send(member,action)).status,503);
  const retry=await send(member,action);
  assert.equal(retry.threads.length,1);
  assert.equal((await send(member,{...action,text:'另一个请求'})).status,409);
  assert.equal((await send(owner,action)).status,409);
  const one=reply(action.id,'相同消息');
  const race=await Promise.all([send(peer,one),send(peer,one),send(owner,reply(action.id,'不同消息'))]);
  assert.ok(race.every(r=>r.status===200));
  assert.equal((await send(owner)).threads[0].messages.length,3);
  for(let i=0;i<23;i++)assert.equal((await send(member,reply(action.id,'注'.repeat(1000)))).status,200);
  const pages=await send(owner,{since:retry.revision});
  assert.equal(pages.threads[0].messages.length,26);
  assert.equal([...records.keys()].filter(key=>key.includes('/doc-notes-')).length,2);
  assert.equal((await send(peer,one)).threads[0].messages.length,26);
});

test('deletion fences a delayed post, and a failed document removal preserves existing threads',async t=>{
  const {env,doc,owner,member,send,call,records}=await fixture(t);
  const first=create('项目批注');
  await send(member,first);
  const put=env.SETTINGS.put;
  let failDelete=true,hold=false,release,arrive;
  const waiting=new Promise(r=>{release=r;}),ready=new Promise(r=>{arrive=r;});
  env.SETTINGS.put=async(key,bytes,options)=>{
    if(failDelete && key.endsWith('workspace-doc-'+doc.id)){
      failDelete=false;
      throw Error('interrupted delete');
    }
    if(hold && key.includes('/doc-room-')){
      hold=false;
      arrive();
      await waiting;
    }
    return put(key,bytes,options);
  };
  const remove=()=>call(owner,'/'+doc.id,'DELETE',{version:1});
  assert.equal((await remove()).status,503);
  assert.equal((await send(owner)).threads[0].id,first.id);
  hold=true;
  const response=send(member,reply(first.id,'延迟到达的回复'));
  await ready;
  try{assert.equal((await remove()).status,200);}
  finally{release();}
  assert.equal((await response).status,404);
  assert.equal((await send(member)).status,404);
  assert.ok(![...records.keys()].some(key=>key.includes('/doc-notes-')));
});

test('a delayed heartbeat cannot undo a newer leave on the same tab',async t=>{
  const {owner,member,send,advance,env}=await fixture(t);
  await send(owner);
  await send(member);
  advance(20000);
  const put=env.SETTINGS.put;
  let release,arrive;
  const wait=new Promise(r=>{release=r;}),ready=new Promise(r=>{arrive=r;});
  env.SETTINGS.put=async(...args)=>{
    env.SETTINGS.put=put;
    arrive();
    await wait;
    return put(...args);
  };
  const delayed=send(member);
  await ready;
  try{assert.equal((await send(member,{action:'leave'})).status,200);}
  finally{release();}
  await delayed;
  assert.deepEqual((await send(owner)).viewers.map(row=>row.id),[owner.id]);
});
