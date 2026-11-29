import assert from 'node:assert/strict';
import test from 'node:test';
import {projectRoutes} from '../server/projects.mjs';
import {readConnection, writeConnection} from '../server/configuration.mjs';

const origin='https://workspace.test';
function fixture() {
  const records=new Map();
  let failIndex=false, lostReply=false;
  const SETTINGS={
    async get(key) {
      const entry=records.get(key);
      return entry && {body:entry.bytes,size:entry.bytes.length,etag:entry.etag};
    },
    async put(key,bytes,{onlyIf}) {
      if (failIndex && key.endsWith('/projects-index')) { failIndex=false; throw Error('unavailable'); }
      const old=records.get(key);
      if (onlyIf.has('If-None-Match') && old) return null;
      if (onlyIf.has('If-Match') && onlyIf.get('If-Match')!==('"'+old?.etag+'"')) return null;
      const etag=crypto.randomUUID();
      records.set(key,{bytes,etag});
      if (lostReply) { lostReply=false; throw Error('write succeeded; response lost'); }
      return {etag};
    }
  };
  const env={SETTINGS,QIWU_CONFIG_KEY:Buffer.alloc(32,7).toString('base64'),QIWU_ORG_ID:'org-a'};
  return {records,env,failIndex:()=>{failIndex=true;},loseReply:()=>{lostReply=true;}};
}
const pub={id:'publisher',QIWU_PROJECT_PUBLISH:true,QIWU_ACTOR_NAME:'发布者'};
const reviewer={id:'reviewer',QIWU_PROJECT_ACCEPT:true,QIWU_ACTOR_NAME:'验收人'};
const member={id:'member',QIWU_ACTOR_NAME:'制作'};
const draft=(title='音效设计')=>({requestId:crypto.randomUUID(),title,description:'完成场景音效和混音',dueDate:'2028-02-29'});
const step=(version,note='已上传制作说明')=>({requestId:crypto.randomUUID(),version,note});

async function call(env,user,path='',body,headers={}) {
  const req=new Request(origin+'/api/projects'+path,{method:body===undefined?'GET':'POST',
    headers:{'oai-authenticated-user-id':user.id,origin,'content-type':'application/json',...headers},
    body:body===undefined?undefined:JSON.stringify(body)});
  const response=await projectRoutes(req,{...env,...user});
  return {status:response.status,...await response.json()};
}

test('publish, submit, return and accept have distinct permissions and a named chronological history',async()=>{
  const {env,records}=fixture(), data=draft(), path='/'+data.requestId;
  assert.deepEqual(await call(env,member),{status:200,projects:[],canPublish:false,canAccept:false,nextCursor:null});
  assert.equal((await call(env,reviewer,'',data)).status,403);
  assert.equal((await call(env,member,'',data,{'x-qiwu-project-publish':'true'})).status,403);
  assert.equal((await call(env,pub,'',data)).status,201);
  assert.equal((await call(env,pub,path+'/accept',step(1))).status,403);
  assert.equal((await call(env,reviewer,path+'/accept',step(1))).status,409);
  assert.equal((await call(env,member,path+'/submit',step(1,''))).status,400);
  assert.equal((await call(env,member,path+'/submit',step(1))).project.status,'review');
  assert.equal((await call(env,pub,path+'/return',step(2))).status,403);
  assert.equal((await call(env,reviewer,path+'/return',step(2,''))).status,400);
  assert.equal((await call(env,reviewer,path+'/return',step(2,'请调整音量'))).project.status,'active');
  assert.equal((await call(env,member,path+'/submit',step(3))).project.status,'review');
  assert.equal((await call(env,reviewer,path+'/accept',step(2,'旧版审核'))).status,409);
  const decision=step(4,'');
  const approved=await call(env,reviewer,path+'/accept',decision);
  assert.equal(approved.project.status,'accepted');
  assert.equal((await call(env,reviewer,path+'/accept',decision)).project.version,5);
  assert.equal((await call(env,member,path+'/submit',step(5))).status,409);
  assert.deepEqual(approved.project.history.map(e=>[e.action,e.actorName]),[
    ['publish','发布者'],['submit','制作'],['return','验收人'],['submit','制作'],['accept','验收人']
  ]);
  for (const e of approved.project.history) assert.ok(Number.isFinite(Date.parse(e.at)));
  assert.deepEqual((await call(env,member,path)).project,approved.project);
  const [summary]=(await call(env,member)).projects;
  assert.equal(summary.publishedByName,'发布者');
  assert.equal(summary.status,'accepted');
  assert.ok(!('history' in summary) && !('description' in summary));
  for (const entry of records.values()) assert.equal(Buffer.from(entry.bytes).includes(Buffer.from(data.description)),false);
});

test('project records saved before assignees read as unassigned and still support publication retries',async()=>{
  const {env}=fixture(), data=draft(), path='/'+data.requestId;
  await call(env,pub,'',data);
  const key='project-'+data.requestId;
  const saved=await readConnection(env,key);
  delete saved.value.assignee;
  delete saved.value.history[0].assignee;
  await writeConnection(env,key,saved.value,saved.revision);
  assert.equal((await call(env,member)).projects[0].assignee,null);
  assert.equal((await call(env,pub,'',data)).project.assignee,null);
  assert.equal((await call(env,member,path)).project.assignee,null);
  assert.equal((await call(env,pub,path+'/assign',{requestId:crypto.randomUUID(),version:1})).status,400);
  assert.equal((await call(env,member,path+'/submit',step(1))).project.status,'review');
});

test('project data, permissions and IDs are scoped to each authenticated organization',async()=>{
  const {env}=fixture(), other={...env,QIWU_ORG_ID:'org-b'}, data=draft(), path='/'+data.requestId;
  const admin={id:'admin',QIWU_ACTOR_NAME:'管理员',QIWU_SESSION_IS_ADMIN:true};
  assert.equal((await call({...env,QIWU_ORG_ID:null},pub,'',data)).status,403);
  assert.equal((await call(env,{id:''})).status,401);
  assert.equal((await call(env,admin,'',data)).status,201);
  assert.deepEqual((await call(other,admin)).projects,[]);
  assert.equal((await call(other,admin,path)).status,404);
  assert.equal((await call(other,admin,path+'/submit',step(1))).status,404);
  assert.equal((await call(other,pub,'',{...data,title:'另一个组织的项目'})).status,201);
  assert.equal((await call(env,admin,path)).project.title,data.title);
  assert.equal((await call(other,admin,path)).project.title,'另一个组织的项目');
  assert.equal((await call(env,admin,path+'/submit',step(1))).status,200);
  assert.equal((await call(env,admin,path+'/accept',step(2))).status,200);
  assert.equal((await call(other,admin,path)).project.status,'active');
});

test('validation and concurrent decisions preserve the accepted state and audit trail',async()=>{
  const {env}=fixture(), data=draft(), path='/'+data.requestId;
  assert.equal((await call(env,pub,'',{...data,dueDate:'2026-02-29'})).status,400);
  assert.equal((await call(env,pub,'',{...data,title:'   '})).status,400);
  assert.equal((await call(env,pub,'',{...data,title:'a'.repeat(17000)})).status,413);
  assert.equal((await call(env,pub,'',{...data,status:'accepted'})).status,400);
  assert.equal((await call(env,pub,'',data,{origin:'https://other.test'})).status,403);
  assert.equal((await call(env,pub,'',data,{'content-type':'text/plain'})).status,415);
  const created=await Promise.all([call(env,pub,'',data),call(env,pub,'',data)]);
  assert.deepEqual(created.map(r=>r.status),[201,201]);
  assert.equal((await call(env,pub)).projects.length,1);
  assert.equal((await call(env,pub,'',{...data,title:'其他内容'})).status,409);
  await call(env,member,path+'/submit',step(1));
  const decisions=await Promise.all([call(env,reviewer,path+'/accept',step(2)),call(env,reviewer,path+'/return',step(2))]);
  assert.deepEqual(decisions.map(r=>r.status).sort(),[200,409]);
  assert.equal((await call(env,member,path)).project.history.length,3);
});

test('retry recovers an unfinished publication, lost write acknowledgement and archived history',async()=>{
  const store=fixture(), {env}=store, data=draft(), path='/'+data.requestId;
  store.failIndex();
  assert.equal((await call(env,pub,'',data)).status,503);
  assert.equal((await call(env,pub,'',data)).status,201);
  assert.equal((await call(env,member)).projects.length,1);
  const note='声'.repeat(1000);
  const original=step(1,note);
  store.loseReply();
  assert.equal((await call(env,member,path+'/submit',original)).status,200);
  for (let v=2;v<=35;v++) {
    const review=v%2===0;
    const action=review?'return':'submit';
    const r=await call(env,review?reviewer:member,path+'/'+action,step(v,note));
    assert.equal(r.project.version,v+1);
  }
  const retried=await call(env,member,path+'/submit',original);
  assert.equal(retried.status,200);
  assert.equal(retried.project.history.length,36);
  assert.equal((await call(env,reviewer,path+'/accept',step(36))).project.status,'accepted');
  assert.equal((await call(env,member,path)).project.history.length,37);
});

test('pagination survives new publications and index rollover without gaps or duplicate IDs',async()=>{
  const {env}=fixture(), expected=[];
  for (let n=0;n<129;n++) {
    const data=draft();
    expected.unshift(data.requestId);
    assert.equal((await call(env,pub,'',data)).status,201);
  }
  let page=await call(env,member);
  assert.equal(page.projects.length,24);
  const observed=page.projects.map(p=>p.id);
  const newest=draft();
  await call(env,pub,'',newest);
  while (page.nextCursor) {
    page=await call(env,member,'?cursor='+encodeURIComponent(page.nextCursor));
    observed.push(...page.projects.map(p=>p.id));
  }
  assert.deepEqual(observed,expected);
  assert.equal((await call(env,member)).projects[0].id,newest.requestId);
  assert.equal((await call(env,member,'?cursor=../../')).status,400);
});
