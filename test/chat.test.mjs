import assert from 'node:assert/strict';
import test from 'node:test';
import {chatRoutes} from '../server/chat.mjs';
import {portal} from '../server/portal.mjs';
import {writeSetting,readSetting} from '../server/configuration.mjs';

const origin='https://chat.test';
const alice='alice', bob='bob', admin='owner', outsider='other-admin';
const conversation='/conversations', messages=id=>conversation+'/'+id+'/messages';
const groupPayload=(name='设计群',members=[alice,bob])=>({type:'group',name,memberIds:members,requestId:crypto.randomUUID()});
const textPayload=text=>({requestId:crypto.randomUUID(),text});

async function fixture() {
  const records=new Map(), glitches={};
  const env={QIWU_CONFIG_KEY:btoa('a'.repeat(32)),QIWU_ORG_ID:crypto.randomUUID(),SETTINGS:{
    async get(key) {
      const rec=records.get(key);
      return rec && {etag:rec.etag,size:rec.bytes.length,body:rec.bytes};
    },
    async put(key,bytes,{onlyIf}) {
      const rec=records.get(key);
      if (onlyIf.has('if-none-match') && rec || onlyIf.has('if-match') && onlyIf.get('if-match')!=='"'+rec?.etag+'"') return null;
      if (glitches.before===key) {delete glitches.before;throw Error('unavailable');}
      const entry={bytes,etag:crypto.randomUUID()};
      records.set(key,entry);
      if (glitches.after===key) {delete glitches.after;throw Error('lost reply');}
      return entry;
    }
  }};
  const roster=[admin,alice,bob,outsider,'waiting'].map(id=>({id,status:id==='waiting'?'pending':'active',isAdmin:[admin,outsider].includes(id),position:'设计',permissions:[]}));
  async function team(id,roster) {
    const key='org-team-'+id.slice(-12), old=await readSetting(env,key);
    await writeSetting(env,key,{id,code:id.slice(-12).toUpperCase(),name:'团队',members:roster},old.revision);
  }
  await team(env.QIWU_ORG_ID,roster);
  for (const member of roster) await writeSetting(env,'org-account-'+member.id,{id:member.id,displayName:'昵称'+member.id,username:member.id,verifier:'must-never-disclose'},null);
  async function call(actor,path,body,options={}) {
    const headers={origin,'content-type':'application/json',...options.headers};
    if (actor) headers['oai-authenticated-user-id']=actor;
    const response=await chatRoutes(new Request(origin+'/api/chat'+path,{method:body===undefined?'GET':'POST',headers,
      body:body===undefined?undefined:JSON.stringify(body)}),{...env,QIWU_ACTOR_NAME:'昵称'+actor,...options.env});
    assert.match(response.headers.get('cache-control'),/no-store/);
    return {status:response.status,...await response.json()};
  }
  return {env,team,roster,records,glitches,call,key:name=>'organizations/'+env.QIWU_ORG_ID+'/configuration/v1/'+name};
}

test('private and group chats use current organization membership, with no admin override for private messages',async()=>{
  const f=await fixture(), {call}=f;
  assert.equal((await call(null,'/members')).status,401);
  assert.equal((await call('waiting','/members')).status,403);
  const first=await call(alice,'/members?limit=2');
  assert.equal(first.members.length,2);
  assert.deepEqual(Object.keys(first.members[0]).sort(),['displayName','id','position']);
  const next=await call(alice,'/members?cursor='+first.nextCursor+'&limit=2');
  assert.equal(next.nextCursor,null);
  assert.ok(![...first.members,...next.members].some(m=>m.id==='waiting'));
  for (const peerId of [alice,'missing','waiting']) assert.equal((await call(alice,conversation,{type:'direct',peerId})).status,400);
  assert.equal((await call(alice,conversation,groupPayload(),{env:{QIWU_SESSION_IS_ADMIN:true}})).status,403);
  assert.equal((await call(admin,conversation,groupPayload('测试',['waiting']))).status,400);
  assert.equal((await call(alice,conversation,{type:'direct',peerId:bob},{headers:{origin:'https://other.test'}})).status,403);
  const payload=groupPayload();
  const group=(await call(admin,conversation,payload)).conversation;
  assert.deepEqual(group.memberIds,[admin,alice,bob].sort());
  assert.equal((await call(admin,conversation,payload)).conversation.id,group.id);
  assert.equal((await call(admin,conversation,{...payload,name:'换名'})).status,409);
  const [a,b]=await Promise.all([call(alice,conversation,{type:'direct',peerId:bob}),call(bob,conversation,{type:'direct',peerId:alice})]);
  const id=a.conversation.id;
  assert.equal(b.conversation.id,id);
  assert.equal(a.conversation.name,'昵称bob');
  assert.equal(b.conversation.name,'昵称alice');
  assert.equal((await call(alice,conversation)).conversations.length,2);
  for (const [actor,room] of [[admin,id],[outsider,id],[outsider,group.id]]) {
    assert.equal((await call(actor,messages(room))).status,404);
    assert.equal((await call(actor,messages(room),textPayload('偷看'))).status,404);
    assert.ok(!(await call(actor,conversation)).conversations.some(c=>c.id===room));
  }
  const other=crypto.randomUUID();
  await f.team(other,f.roster);
  assert.equal((await call(alice,messages(id),undefined,{env:{QIWU_ORG_ID:other}})).status,404);
  const suspended=f.roster.map(m=>m.id===bob?{...m,status:'suspended'}:m);
  await f.team(f.env.QIWU_ORG_ID,suspended);
  assert.equal((await call(bob,messages(group.id))).status,403);
  assert.equal((await call(alice,messages(id),textPayload('给已离开成员'))).status,409);
  assert.equal((await call(alice,messages(group.id),textPayload('工作群继续使用'))).status,201);
  const forged=await portal(new Request(origin+'/api/chat/members',{headers:{'oai-authenticated-user-id':admin,'x-qiwu-organization':f.env.QIWU_ORG_ID}}),f.env);
  assert.equal(forged.status,401);
});

test('concurrent sends, duplicate retries, history pages and incremental polling have stable order',async()=>{
  const {call}=await fixture();
  const room=(await call(alice,conversation,{type:'direct',peerId:bob})).conversation;
  const path=messages(room.id);
  assert.deepEqual((await call(alice,path)).messages,[]);
  const first=textPayload('第一条');
  const pair=await Promise.all([call(alice,path,first),call(alice,path,first)]);
  assert.deepEqual(pair[0].message,pair[1].message);
  const batch=Array.from({length:7},(_,i)=>textPayload('并发 '+i));
  const sent=await Promise.all(batch.map((payload,i)=>call(i%2?alice:bob,path,payload)));
  assert.ok(sent.every(result=>result.status===201),JSON.stringify(sent));
  for (let i=0;i<13;i++) assert.equal((await call(bob,path,textPayload('后续 '+i))).status,201);
  assert.deepEqual((await call(alice,path,first)).message,pair[0].message);
  assert.equal((await call(alice,path,{...first,text:'冒用旧请求编号'})).status,409);
  assert.equal((await call(alice,path,textPayload('x'.repeat(2001)))).status,400);
  assert.equal((await call(alice,path+'?after=0&before=1')).status,400);
  const latest=await call(alice,path+'?limit=4');
  assert.equal(latest.hasMore,true);
  assert.deepEqual(latest.messages.map(m=>m.sequence),[18,19,20,21]);
  const earlier=await call(alice,path+'?before=18&limit=5');
  assert.deepEqual(earlier.messages.map(m=>m.sequence),[13,14,15,16,17]);
  const forward=await call(bob,path+'?after=7&limit=4');
  assert.deepEqual(forward.messages.map(m=>m.sequence),[8,9,10,11]);
  assert.equal(forward.hasMore,true);
  const end=await call(bob,path+'?after=21');
  assert.equal(end.hasMore,false);
  assert.deepEqual(end.messages,[]);
  assert.deepEqual((await call(alice,conversation)).conversations[0].lastMessage,latest.messages.at(-1));
  const longText='🖌️'.repeat(160);
  const full=await call(bob,path,textPayload(longText));
  assert.equal(full.message.text,longText);
  const preview=(await call(alice,conversation)).conversations[0].lastMessage;
  assert.equal(preview.text,Array.from(longText).slice(0,100).join(''));
  assert.equal((await call(alice,path+'?limit=1')).messages[0].text,longText);
});

test('retry recovers lost catalog and message writes without duplicate rooms or messages',async()=>{
  const f=await fixture(), payload=groupPayload();
  f.glitches.before=f.key('chat-catalog');
  assert.equal((await f.call(admin,conversation,payload)).status,503);
  const room=(await f.call(admin,conversation,payload)).conversation;
  assert.equal((await f.call(bob,conversation)).conversations.length,1);
  const first=textPayload('保密内容');
  f.glitches.after=f.key('chat-room-'+room.id);
  assert.equal((await f.call(bob,messages(room.id),first)).status,503);
  const retry=await f.call(bob,messages(room.id),first);
  assert.equal(retry.status,200);
  assert.equal(retry.message.sequence,1);
  assert.equal((await f.call(alice,messages(room.id))).messages.length,1);
  assert.ok([...f.records.values()].every(r=>!new TextDecoder().decode(r.bytes).includes('保密内容')));
  for(let i=0;i<25;i++) assert.equal((await f.call(admin,conversation,groupPayload('项目 '+i))).status,201);
  const page=await f.call(alice,conversation+'?limit=12');
  const page2=await f.call(alice,conversation+'?limit=20&cursor='+page.nextCursor);
  assert.equal(page2.nextCursor,null);
  assert.equal(new Set([...page.conversations,...page2.conversations].map(room=>room.id)).size,26);
});
