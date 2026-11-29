import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localSettings} from '../server/local-settings.mjs';
import {readConnection,writeConnection} from '../server/configuration.mjs';
import {portal} from '../server/portal.mjs';
import {freshEmail,mailFixture} from './email-fixture.mjs';

const root='workspace-documents';
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'qiwu-documents-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const mail=mailFixture();
  const env={...await localSettings(dir),...mail.config,QIWU_CLIENT_ADDRESS:'192.0.2.30'};
  async function call(path,actor,method='GET',body){
    const headers={Origin:'https://portal.test'};
    if(body)headers['Content-Type']='application/json';
    if(actor)headers.Cookie=actor.cookie;
    if(actor?.org)headers['X-Qiwu-Organization']=actor.org;
    const response=await portal(new Request('https://portal.test/api/'+path,{method,headers,body:body?JSON.stringify(body):undefined}),env);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    return {status:response.status,data:await response.json(),cookie:response.headers.get('Set-Cookie')?.split(';')[0]};
  }
  async function register(name) {
    const email=freshEmail();
    const challenge=await call('org/email/code',null,'POST',{email,purpose:'register'});
    assert.equal(challenge.status,200);
    const r=await call('org/register',null,'POST',{username:name,displayName:name,password:crypto.randomUUID(),email,
      challengeId:challenge.data.challengeId,code:mail.code(email)});
    assert.equal(r.status,201);
    return {id:r.data.user.id,cookie:r.cookie};
  }
  const owner=await register('doc-owner');
  const team=(await call('org/organizations',owner,'POST',{name:'文档团队',allowDirectJoin:true})).data.user.activeOrganization;
  owner.org=team.id;
  return {env,owner,team,call,register};
}
const entry=(title,content='')=>({id:crypto.randomUUID(),title,format:'markdown',content});

test('nested folders keep legacy root documents, reject cycles and serialize concurrent moves',async t=>{
  const {owner,call,register}=await fixture(t);
  const folders=root+'/folders';
  const make=(name,parentId=null)=>({id:crypto.randomUUID(),name,parentId});
  const a=make('美术'),b=make('资料',a.id),c=make('发布');
  for(const folder of [a,b,c])assert.equal((await call(folders,owner,'POST',folder)).status,201);
  assert.equal((await call(folders,owner,'POST',make('资料',a.id))).status,409);
  assert.equal((await call(folders+'/'+a.id,owner,'PATCH',{version:1,parentId:b.id})).status,409);
  const doc=entry('已有文档');
  assert.equal((await call(root,owner,'POST',doc)).status,201);
  assert.equal((await call(root,owner)).data.documents[0].folderId,null);
  const move=(from,to)=>call(folders+'/move-document',owner,'POST',{documentId:doc.id,from,to});
  const race=await Promise.all([move(null,b.id),move(null,c.id)]);
  assert.deepEqual(race.map(x=>x.status).sort(),[200,409]);
  const dest=race[0].status===200?b:c;
  const combined=(await call(root+'?include=folders&folderId='+dest.id,owner)).data;
  assert.equal(combined.folderId,dest.id);
  assert.equal(combined.documents[0].id,doc.id);
  assert.deepEqual(combined.folders.map(f=>f.id).sort(),[a.id,b.id,c.id].sort());
  assert.equal((await call(root+'?folderId='+dest.id,owner)).data.documents[0].id,doc.id);
  assert.deepEqual((await call(root,owner)).data.documents,[]);
  assert.equal((await call(folders+'/'+dest.id,owner,'DELETE',{version:1})).status,409);
  assert.equal((await call(folders+'/'+a.id,owner,'DELETE',{version:1})).status,409);
  assert.equal((await call(folders+'/'+dest.id,owner,'PATCH',{version:1,name:'已整理'})).status,200);
  assert.equal((await call(folders+'/'+dest.id,owner,'PATCH',{version:1,name:'旧视图'})).status,409);
  assert.equal((await move(dest.id,null)).status,200);
  assert.equal((await call(folders+'/'+dest.id,owner,'DELETE',{version:2})).status,200);
  const recovered=(await call(root+'?include=folders&folderId='+dest.id,owner)).data;
  assert.equal(recovered.folderId,null);
  assert.equal(recovered.documents[0].id,doc.id);
  assert.equal((await call(root,owner,'POST',{...entry('失效目录'),folderId:dest.id})).status,404);
  const outsider=await register('folder-outsider');
  outsider.org=(await call('org/organizations',outsider,'POST',{name:'其他团队'})).data.user.activeOrganization.id;
  assert.equal((await call(root+'?folderId='+a.id,outsider)).status,404);
  assert.equal((await call(folders,outsider)).data.folders.length,0);
});

test('DOCX parts are encrypted, tenant scoped, versioned and published only as a complete package',async t=>{
  const {env,owner,call,register}=await fixture(t);
  const id=crypto.randomUUID(),path=root+'/'+id;
  async function raw(route,actor,method='GET',body){
    const headers={Origin:'https://portal.test',Cookie:actor.cookie,'X-Qiwu-Organization':actor.org};
    return portal(new Request('https://portal.test/api/'+route,{method,headers,body}),env);
  }
  const packet=(size,value)=>{
    const b=new Uint8Array(size).fill(value);b.set([80,75,3,4]);return b;
  };
  const bytes=packet(8*1024*1024+8192,42);
  const begin=(uploadId,version,size=bytes.length)=>call(path+'/uploads',owner,'POST',{uploadId,version,size,title:'图文样稿'});
  const start=crypto.randomUUID(),prefix=path+'/uploads/'+start;
  const staged=await begin(start,0);
  assert.equal(staged.status,200);
  const {chunkSize,partCount}=staged.data;
  assert.equal(partCount,17);
  assert.equal((await call(root,owner)).data.documents.length,0);
  assert.equal((await call(path,owner)).status,404);
  assert.equal((await call(prefix+'/commit',owner,'POST')).status,409);
  assert.equal((await begin(start,0)).data.chunkSize,chunkSize);
  for(let i=0;i<partCount;i++){
    const b=bytes.slice(i*chunkSize,(i+1)*chunkSize);
    assert.equal((await raw(prefix+'/'+i,owner,'PUT',b)).status,204);
  }
  const first=bytes.slice(0,chunkSize);
  assert.equal((await raw(prefix+'/0',owner,'PUT',first)).status,204);
  first[10]=0;
  assert.equal((await raw(prefix+'/0',owner,'PUT',first)).status,409);
  const physicalPath='organizations/'+owner.org+'/documents/v1/'+id+'/0/0';
  assert.ok(!Buffer.from(await (await env.SETTINGS.get(physicalPath)).arrayBuffer()).includes(Buffer.alloc(256,42)));
  const initial=await call(prefix+'/commit',owner,'POST');
  assert.equal(initial.status,201);assert.equal(initial.data.document.format,'docx');assert.equal(initial.data.document.size,bytes.length);
  assert.equal((await call(prefix+'/commit',owner,'POST')).data.document.version,1);
  assert.equal((await begin(start,0)).data.document.version,1);
  assert.equal((await call(path,owner)).data.document.content,undefined);
  const pkg=await raw(path+'/package?version=1',owner);
  assert.equal(pkg.status,200);assert.equal(Number(pkg.headers.get('Content-Length')),bytes.length);
  assert.deepEqual(new Uint8Array(await pkg.arrayBuffer()),bytes);
  assert.equal((await call(path,owner,'PUT',{title:'草稿',format:'text',content:'',version:1})).status,409);
  const outsider=await register('word-outsider');
  outsider.org=(await call('org/organizations',outsider,'POST',{name:'独立团队'})).data.user.activeOrganization.id;
  assert.equal((await raw(path+'/package?version=1',outsider)).status,404);
  assert.equal((await raw(prefix+'/0',outsider,'PUT',first)).status,404);
  const a=crypto.randomUUID(),b=crypto.randomUUID(),sub=(token)=>path+'/uploads/'+token;
  assert.equal((await begin(a,0,12)).status,409);
  assert.equal((await begin(a,1,12)).status,200);
  assert.equal((await raw(sub(a)+'/0',owner,'PUT',packet(12,3))).status,204);
  assert.equal((await begin(b,1,12)).status,200);
  assert.equal((await call(sub(a)+'/commit',owner,'POST')).status,409);
  assert.equal((await call(sub(b)+'/commit',owner,'POST')).status,409);
  assert.equal((await raw(sub(b)+'/0',owner,'PUT',packet(11,6))).status,400);
  assert.equal((await raw(sub(b)+'/0',owner,'PUT',packet(12,6))).status,204);
  assert.equal((await call(sub(b)+'/commit',owner,'POST')).data.document.version,2);
  assert.equal((await raw(path+'/package?version=1',owner)).status,409);
  assert.deepEqual(new Uint8Array(await (await raw(path+'/package?version=2',owner)).arrayBuffer()),packet(12,6));
  const rename=await call(path,owner,'PATCH',{version:2,title:'新标题'});
  assert.equal(rename.status,200);assert.equal(rename.data.document.version,3);
  assert.equal(rename.data.document.title,'新标题');assert.equal(rename.data.document.size,12);
  assert.deepEqual(new Uint8Array(await (await raw(path+'/package?version=3',owner)).arrayBuffer()),packet(12,6));
  assert.equal((await call(path,owner,'DELETE',{version:1})).status,409);
  assert.equal((await call(path,owner,'DELETE',{version:3})).status,200);
  assert.equal(await env.SETTINGS.get(physicalPath),null);
  assert.equal((await begin(crypto.randomUUID(),0,10)).status,409);
});

test('an unfinished Word upload leaves the destination folder empty and a lost publish acknowledgement can be retried',async t=>{
  const {env,owner,call}=await fixture(t);
  const folderId=crypto.randomUUID(),id=crypto.randomUUID(),uploadId=crypto.randomUUID();
  const folder=(await call(root+'/folders',owner,'POST',{id:folderId,name:'图版',parentId:null})).data.folders.find(f=>f.id===folderId);
  const path=root+'/'+id+'/uploads';
  const fields={title:'封面',version:0,uploadId,size:4,folderId};
  assert.equal((await call(path,owner,'POST',fields)).status,200);
  const append=token=>portal(new Request('https://portal.test/api/'+path+'/'+token+'/0',{method:'PUT',headers:{
    Origin:'https://portal.test',Cookie:owner.cookie,'X-Qiwu-Organization':owner.org
  },body:new Uint8Array([80,75,3,4])}),env);
  assert.equal((await append(uploadId)).status,204);
  assert.equal((await call(root+'/folders/'+folderId,owner,'DELETE',{version:folder.version})).status,200);
  assert.equal((await call(path+'/'+uploadId+'/commit',owner,'POST')).status,404);
  const fresh=crypto.randomUUID();
  assert.equal((await call(path,owner,'POST',{...fields,uploadId:fresh,folderId:null})).status,200);
  assert.equal((await append(fresh)).status,204);
  const put=env.SETTINGS.put.bind(env.SETTINGS);
  let failAfterCatalog=true;
  env.SETTINGS.put=async(key,data,opts)=>{
    const result=await put(key,data,opts);
    if(failAfterCatalog && key.endsWith('workspace-doc-catalog')){failAfterCatalog=false;throw Error('Lost response');}
    return result;
  };
  assert.equal((await call(path+'/'+fresh+'/commit',owner,'POST')).status,503);
  assert.equal((await call(path+'/'+fresh+'/commit',owner,'POST')).status,200);
  assert.deepEqual((await call(root,owner)).data.documents.map(d=>d.id),[id]);
});

test('expired unpublished Word drafts release temporary package storage on the next creation',async t=>{
  const {env,owner,call}=await fixture(t);
  const scoped={...env,QIWU_ORG_ID:owner.org},id=crypto.randomUUID(),uploadId=crypto.randomUUID();
  const path=root+'/'+id+'/uploads';
  const fields={title:'草稿',version:0,uploadId,size:4};
  assert.equal((await call(path,owner,'POST',fields)).status,200);
  const part=await portal(new Request('https://portal.test/api/'+path+'/'+uploadId+'/0',{method:'PUT',headers:{
    Origin:'https://portal.test',Cookie:owner.cookie,'X-Qiwu-Organization':owner.org
  },body:new Uint8Array([80,75,3,4])}),env);
  assert.equal(part.status,204);
  const key='organizations/'+owner.org+'/documents/v1/'+id+'/0/0';
  assert.ok(await env.SETTINGS.get(key));
  const catalog=await readConnection(scoped,'word-pending-creations');
  catalog.value[id]=1;
  await writeConnection(scoped,'word-pending-creations',catalog.value,catalog.revision);
  const doc=await readConnection(scoped,'workspace-doc-'+id);
  doc.value.uploadStartedAt=new Date(1).toISOString();
  await writeConnection(scoped,'workspace-doc-'+id,doc.value,doc.revision);
  const fresh=crypto.randomUUID();
  assert.equal((await call(root+'/'+fresh+'/uploads',owner,'POST',{...fields,uploadId:crypto.randomUUID()})).status,200);
  assert.equal(await env.SETTINGS.get(key),null);
  assert.deepEqual(Object.keys((await readConnection(scoped,'word-pending-creations')).value),[fresh]);
  assert.equal((await call(path+'/'+uploadId+'/commit',owner,'POST')).status,404);
});

test('documents are readable and editable by current organization document members without COS, with optimistic versions and scoped deletion',async t=>{
  const {env,owner,team,call,register}=await fixture(t);
  const outgoing=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected external fetch');});
  assert.equal((await call(root,null)).status,401);
  const editor=await register('doc-editor'),reader=await register('doc-reader');
  for(const member of [editor,reader]){
    assert.equal((await call(root,member)).status,403);
    assert.equal((await call('org/join',member,'POST',{code:team.code})).status,200);
    member.org=team.id;
  }
  const grant=permissions=>call('org/users/'+editor.id,owner,'PATCH',{permissions});
  assert.equal((await grant(['documents'])).status,200);
  const source=entry('版本说明','# 标题\n<&示例>\n');
  const path=root+'/'+source.id;
  const created=await call(root,editor,'POST',source);
  assert.equal(created.status,201);
  assert.equal(created.data.document.version,1);
  assert.equal(created.data.document.canDelete,true);
  const replay=await call(root,editor,'POST',source);
  assert.deepEqual(created.data,replay.data);
  assert.equal((await call(root,reader,'POST',source)).status,409);
  assert.equal((await call(root,editor,'POST',{...source,content:'改写初稿'})).status,409);
  const listed=await call(root,reader);
  assert.equal(listed.data.documents.length,1);
  assert.ok(!('content' in listed.data.documents[0]));
  assert.equal(listed.data.documents[0].canDelete,false);
  assert.equal((await call(path,reader)).data.document.content,source.content);
  assert.equal((await call(path,reader,'DELETE',{version:1})).status,403);
  const payload={title:'修订',format:'text',content:'修改后的说明',version:1};
  const race=await Promise.all(['A','B'].map(suffix=>call(path,reader,'PUT',{...payload,content:payload.content+suffix})));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=race.find(r=>r.status===200).data.document;
  assert.equal(winner.version,2);
  assert.equal((await call(path,owner)).data.document.content,winner.content);
  assert.equal((await call(root,editor,'POST',source)).data.document.content,winner.content); // replay cannot revert an edit
  assert.equal((await call(path,editor,'DELETE',{version:1})).status,409);
  const raw=await env.SETTINGS.get('organizations/'+team.id+'/configuration/v1/workspace-doc-'+source.id);
  assert.ok(raw && !(await raw.text()).includes(winner.content));
  assert.equal((await grant(['files'])).status,200);
  assert.equal((await call(path,editor)).status,403);
  assert.equal((await call(path,editor,'PUT',{...payload,version:2})).status,403);
  const other=(await call('org/organizations',reader,'POST',{name:'另一个团队'})).data.user.activeOrganization;
  assert.equal((await call(path,reader)).status,409);
  reader.org=other.id;
  assert.deepEqual((await call(root,reader)).data.documents,[]);
  assert.equal((await call(path,reader)).status,404);
  assert.equal((await call(path,owner,'DELETE',{version:2})).status,200);
  assert.equal((await call(path,owner)).status,404);
  assert.deepEqual((await call(root,owner)).data.documents,[]);
  await grant(['documents']);
  assert.equal((await call(root,editor,'POST',source)).status,409); // stale creation cannot resurrect a deletion
  const own=await call(root,editor,'POST',entry('我的草稿'));
  assert.equal((await call(root+'/'+own.data.document.id,editor,'DELETE',{version:1})).status,200);
  assert.equal(outgoing.mock.callCount(),0);
});

test('48 KiB bodies round-trip in separate records, retries recover interrupted writes and pagination survives later edits',async t=>{
  const {env,owner,call}=await fixture(t);
  const first=entry('大正文','中'.repeat(16*1024));
  const path=root+'/'+first.id;
  const put=env.SETTINGS.put.bind(env.SETTINGS);
  let failMode='body';
  env.SETTINGS.put=async(key,data,opts)=>{
    if(key.endsWith('workspace-doc-'+first.id) && failMode==='body'){
      failMode=null;throw Error('Body not saved');
    }
    const result=await put(key,data,opts);
    if(key.endsWith('workspace-doc-'+first.id) && failMode==='lost'){
      failMode=null;throw Error('Lost body acknowledgement');
    }
    if(key.endsWith('workspace-doc-catalog') && failMode==='catalog'){
      failMode=null;throw Error('Lost catalog acknowledgement');
    }
    return result;
  };
  assert.equal((await call(root,owner,'POST',first)).status,503);
  assert.deepEqual((await call(root,owner)).data.documents,[]);
  failMode='lost';
  assert.equal((await call(root,owner,'POST',first)).status,201);
  assert.equal((await call(path,owner)).data.document.content,first.content);
  const escaped=entry('转义字符','\uFEFF'+'\n'.repeat(48*1024-3));
  assert.equal((await call(root,owner,'POST',escaped)).status,201);
  assert.equal((await call(root+'/'+escaped.id,owner)).data.document.content,escaped.content);
  assert.equal((await call(root,owner,'POST',entry('过大',first.content+'x'))).status,413);
  const queued=entry('并发创建');
  const parallel=await Promise.all([call(root,owner,'POST',queued),call(root,owner,'POST',queued)]);
  assert.deepEqual(parallel.map(r=>r.status),[201,201]);
  assert.deepEqual(parallel[0].data,parallel[1].data);
  const reserved=entry('预留编号');
  failMode='catalog';
  assert.equal((await call(root,owner,'POST',reserved)).status,503);
  assert.equal((await call(root,owner,'POST',reserved)).status,201);
  assert.equal((await call(root,owner)).data.documents.length,4);
  for(let i=0;i<13;i++)assert.equal((await call(root,owner,'POST',entry('文档 '+i))).status,201);
  const page=await call(root,owner);
  assert.equal(page.data.documents.length,16);assert.ok(page.data.nextCursor);
  assert.equal((await call(root,owner,'POST',entry('稍后新增'))).status,201);
  const older=await call(root+'?cursor='+page.data.nextCursor,owner);
  assert.deepEqual(older.data.documents.map(d=>d.id),[first.id]);assert.equal(older.data.nextCursor,null);
  assert.equal((await call(root+'?cursor=bogus',owner)).status,400);
  failMode='catalog';
  assert.equal((await call(path,owner,'DELETE',{version:1})).status,503);
  assert.equal((await call(path,owner)).status,404);
  assert.equal((await call(path,owner,'DELETE',{version:1})).status,200);
});
