import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {localSettings} from '../server/local-settings.mjs';
import {readSetting,writeSetting} from '../server/configuration.mjs';
import {workspaceDocumentRoutes} from '../server/workspace-documents.mjs';
import {getDocumentGrant,revokeDocumentGrant,documentMcpRoute,documentAccessRoutes} from '../server/doc-access.mjs';
import {readDocxText} from '../server/word-text.mjs';

const ref=()=>crypto.randomUUID();
const meta='https://portal.test/.well-known/oauth-protected-resource/qiwu/mcp';
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'qiwu-mcp-read-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const owner=ref(),org=ref(),epoch=ref();
  const env={...await localSettings(dir),QIWU_COOKIE_PATH:'/qiwu/',QIWU_ORG_ID:org};
  const groupKey='org-team-'+org.slice(-12);
  await writeSetting(env,'org-account-'+owner,{id:owner,epoch},null);
  const group={id:org,code:org.slice(-12).toUpperCase(),members:[{id:owner,status:'active',permissions:['documents']}]};
  await writeSetting(env,groupKey,group,null);
  const api=(path,method,data)=>new Request('https://portal.test/api/'+path,{
    method,headers:{'oai-authenticated-user-id':owner,'Content-Type':'application/json'},body:data && JSON.stringify(data)
  });
  const docs=async(path,method='GET',data)=>workspaceDocumentRoutes(api('workspace-documents'+path,method,data),env);
  const mcp=async(identity,method,params={})=>{
    const request=new Request('https://portal.test/mcp',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',method,params,id:1})});
    return documentMcpRoute(request,env,identity,meta);
  };
  return {env,owner,org,epoch,api,docs,mcp,group,groupKey};
}
test('live grants follow nested folders, retain version consistency, and recheck membership and revocation',async t=>{
  const {env,owner,org,epoch,docs,api,mcp,group,groupKey}=await fixture(t);
  const folder=ref(),child=ref(),loose=ref(),selected=ref(),nested=ref();
  for(const [id,parentId] of [[folder,null],[child,folder]])
    assert.equal((await docs('/folders','POST',{id,parentId,name:id})).status,201);
  for(const [id,folderId] of [[loose,null],[selected,null],[nested,child]])
    assert.equal((await docs('','POST',{id,folderId,title:'项目 '+id,content:'第一稿',format:'markdown'})).status,201);
  const access=data=>documentAccessRoutes(api('doc-access','POST',data),env);
  assert.equal((await access({label:'无范围',documentIds:[],folderIds:[]})).status,400);
  assert.equal((await access({label:'其他目录',documentIds:[],folderIds:[ref()]})).status,404);
  const {grant}=await (await access({label:'本项目',documentIds:[selected],folderIds:[folder]})).json();
  assert.equal(await getDocumentGrant(env,ref(),grant.id),null);
  const identity={accountId:owner,organizationId:org,grantId:grant.id,epoch};
  const call=async(name,args)=>(await (await mcp(identity,'tools/call',{name,arguments:args})).json()).result;
  const data=async(name,args)=>JSON.parse((await call(name,args)).content[0].text);
  const unauth=await mcp(null,'initialize');assert.equal(unauth.status,401);assert.ok(unauth.headers.get('WWW-Authenticate').includes(meta));
  assert.equal((await mcp({...identity,epoch:ref()},'tools/list')).status,401);
  assert.equal((await mcp({...identity,organizationId:ref()},'tools/list')).status,401);
  assert.deepEqual((await data('search',{query:'项目'})).results.map(d=>d.id).sort(),[nested,selected].sort());
  assert.equal((await call('fetch',{id:loose})).isError,true);
  assert.equal((await data('fetch',{id:nested})).text,'第一稿');
  assert.equal((await docs('/'+nested,'PUT',{version:1,title:'定稿',format:'markdown',content:'X'.repeat(15999)+'🌿末尾'})).status,200);
  const latest=await data('fetch',{id:nested});assert.equal(latest.text.length,15999);assert.equal(latest.version,2);
  assert.equal(latest.url,'https://portal.test/qiwu/?document='+nested+'#documents');
  assert.equal((await data('fetch',{id:nested,offset:latest.nextOffset,version:2})).text,'🌿末尾');
  assert.equal((await call('fetch',{id:nested,offset:latest.nextOffset,version:1})).isError,true);
  assert.equal((await docs('/folders/move-document','POST',{from:child,to:null,documentId:nested})).status,200);
  assert.equal((await call('fetch',{id:nested})).isError,true);
  assert.equal((await docs('/folders/move-document','POST',{from:null,to:child,documentId:loose})).status,200);
  assert.equal((await data('fetch',{id:loose})).text,'第一稿');
  const {revision}=await readSetting(env,groupKey);
  const r2=await writeSetting(env,groupKey,{...group,members:[{...group.members[0],permissions:[]}]},revision);
  assert.equal((await mcp(identity,'tools/list')).status,401);
  await writeSetting(env,groupKey,group,r2);
  assert.equal((await mcp(identity,'tools/list')).status,200);
  await revokeDocumentGrant(env,ref(),grant.id);
  assert.equal((await mcp(identity,'tools/list')).status,200);
  await revokeDocumentGrant(env,owner,grant.id);
  assert.equal((await mcp(identity,'tools/list')).status,401);
});

test('grant editing is account-scoped, validates targets, and rejects stale or revoked edits',async t=>{
  const {env,owner,docs,api,group,groupKey}=await fixture(t);
  const first=ref(),second=ref(),folder=ref();
  for(const id of [first,second])assert.equal((await docs('','POST',{id,title:id,format:'text',content:'内容'})).status,201);
  assert.equal((await docs('/folders','POST',{id:folder,name:'文件夹'})).status,201);
  const {grant}=await (await documentAccessRoutes(api('doc-access','POST',{label:'ChatGPT',documentIds:[first],folderIds:[]}),env)).json();
  const list=async()=> (await (await documentAccessRoutes(api('doc-access','GET'),env)).json()).grants;
  const [legacy]=await list();
  assert.equal(legacy.status,'unlinked');
  assert.equal(legacy.updatedAt,legacy.createdAt);
  assert.equal(typeof legacy.revision,'string');
  const edit=(overrides={},identity=owner)=>{
    const request=api('doc-access/'+grant.id,'PATCH',{documentIds:[second],folderIds:[],revision:legacy.revision,...overrides});
    request.headers.set('oai-authenticated-user-id',identity);
    return documentAccessRoutes(request,env);
  };
  assert.equal((await edit({},ref())).status,403);
  for(const data of [{label:'伪造'},{revision:null},{documentIds:[]},{documentIds:[second,second]},
    {documentIds:Array.from({length:100},ref),folderIds:[folder]},{id:ref()},{status:'active'}]){
    assert.equal((await edit(data)).status,400);
  }
  for(const data of [{documentIds:[ref()]},{folderIds:[ref()]}])assert.equal((await edit(data)).status,404);
  assert.equal((await documentAccessRoutes(api('doc-access?document=bad','GET'),env)).status,400);
  const responses=await Promise.all([edit(),edit({documentIds:[],folderIds:[folder]})]);
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,409]);
  const {grant:changed}=await responses.find(response=>response.ok).json();
  assert.equal(changed.status,'unlinked');
  assert.notEqual(changed.revision,legacy.revision);
  assert.deepEqual((await list())[0],changed);
  const {revision}=await readSetting(env,groupKey);
  const next=await writeSetting(env,groupKey,{...group,members:[{...group.members[0],permissions:[]}]},revision);
  assert.equal((await edit({revision:changed.revision})).status,403);
  await writeSetting(env,groupKey,group,next);
  await revokeDocumentGrant(env,owner,grant.id);
  assert.equal((await edit({revision:changed.revision})).status,404);
  assert.deepEqual(await list(),[]);
});

test('grant status never treats labels, legacy timestamps or wrong session epochs as current credentials',async t=>{
  const {env,owner,org,epoch,docs,api}=await fixture(t);
  const id=ref();
  await docs('','POST',{id,title:id,content:'内容',format:'text'});
  const {grant}=await (await documentAccessRoutes(api('doc-access','POST',{label:'ChatGPT',documentIds:[id],folderIds:[]}),env)).json();
  const key='doc-auth-'+grant.id;
  const row={phase:'active',identity:{accountId:owner,organizationId:org,grantId:grant.id,epoch},client:'private-field'};
  const status=async()=>{
    const {grants}=await (await documentAccessRoutes(api('doc-access','GET'),env)).json();
    assert.ok(!JSON.stringify(grants).includes('private-field'));
    return grants[0].status;
  };
  assert.equal(await status(),'unlinked');
  const legacy=await writeSetting(env,key,row,null);
  assert.equal(await status(),'unknown');
  const expired=await writeSetting(env,key,{...row,expiresAt:Date.now()-1},legacy);
  assert.equal(await status(),'expired');
  const active=await writeSetting(env,key,{...row,expiresAt:Date.now()+60_000},expired);
  assert.equal(await status(),'active');
  await writeSetting(env,key,{...row,identity:{...row.identity,epoch:ref()},expiresAt:Date.now()+60_000},active);
  assert.equal(await status(),'expired');
});

test('a grant narrowed during a read cannot return a previously selected document',async t=>{
  const {env,owner,org,epoch,docs,api,mcp}=await fixture(t);
  const id=ref(),other=ref();
  for(const key of [id,other])await docs('','POST',{id:key,title:key,format:'text',content:'原范围私有内容'});
  const {grant}=await (await documentAccessRoutes(api('doc-access','POST',{label:'范围',documentIds:[id],folderIds:[]}),env)).json();
  const {grants}=await (await documentAccessRoutes(api('doc-access','GET'),env)).json();
  const original=env.SETTINGS.get;
  let changed=false;
  env.SETTINGS.get=async name=>{
    const record=await original(name);
    if(!changed&&name.endsWith('/workspace-doc-'+id)){
      changed=true;
      const request=api('doc-access/'+grant.id,'PATCH',{revision:grants[0].revision,documentIds:[other],folderIds:[]});
      assert.equal((await documentAccessRoutes(request,env)).status,200);
    }
    return record;
  };
  const result=await (await mcp({accountId:owner,organizationId:org,epoch,grantId:grant.id},
    'tools/call',{name:'fetch',arguments:{id}})).json();
  assert.ok(changed);
  assert.equal(result.result.isError,true);
  assert.doesNotMatch(JSON.stringify(result),/原范围私有内容/);
});

test('Word body extraction preserves text and tables, decoding stored and compressed packages and reading the latest saved version',async t=>{
  const archive={exports:{}};
  runInNewContext(await readFile(new URL('../public/vendor/jszip.min.js',import.meta.url),'utf8'),{
    module:archive,exports:archive.exports,setImmediate,Buffer,Uint8Array,ArrayBuffer
  });
  const xml='<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
    '<w:p><w:r><w:t>中国 &amp; &#x1F33F;</w:t><w:tab/><w:t>方案</w:t></w:r><w:del><w:r><w:t>旧版</w:t></w:r></w:del></w:p>'+
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>单元格</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
  const zip=new archive.exports();zip.file('word/document.xml',xml);zip.file('word/header1.xml','页眉');
  for(const compression of ['STORE','DEFLATE']){
    assert.equal(await readDocxText(await zip.generateAsync({type:'uint8array',compression})),'中国 & 🌿\t方案\n单元格');
  }
  const {env,owner,org,epoch,docs,mcp,api}=await fixture(t);
  const id=ref();
  async function save(version){
    const uploadId=ref(),bytes=await zip.generateAsync({type:'uint8array',compression:'DEFLATE'});
    assert.equal((await docs('/'+id+'/uploads','POST',{uploadId,title:'方案',size:bytes.length,version})).status,200);
    const piece=new Request('https://portal.test/api/workspace-documents/'+id+'/uploads/'+uploadId+'/0',{
      method:'PUT',headers:{'oai-authenticated-user-id':owner},body:bytes
    });
    assert.equal((await workspaceDocumentRoutes(piece,env)).status,204);
    assert.equal((await docs('/'+id+'/uploads/'+uploadId+'/commit','POST',{})).status,version===0?201:200);
  }
  await save(0);
  const {grant}=await (await documentAccessRoutes(api('doc-access','POST',{label:'方案',documentIds:[id],folderIds:[]}),env)).json();
  const fetchDoc=async()=>JSON.parse((await (await mcp({accountId:owner,organizationId:org,epoch,grantId:grant.id},
    'tools/call',{name:'fetch',arguments:{id}})).json()).result.content[0].text);
  assert.equal((await fetchDoc()).text,'中国 & 🌿\t方案\n单元格');
  zip.file('word/document.xml',xml.replace('方案','终稿'));await save(1);
  const updated=await fetchDoc();assert.equal(updated.version,2);assert.match(updated.text,/终稿/);
});
