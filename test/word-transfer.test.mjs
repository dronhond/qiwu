import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {localSettings} from '../server/local-settings.mjs';
import {workspaceDocumentRoutes} from '../server/workspace-documents.mjs';
import {bindOrganization,orgFetch} from '../public/org-context.js';

const archiveModule={exports:{}};
runInNewContext(await readFile(new URL('../public/vendor/jszip.min.js',import.meta.url),'utf8'),{
  module:archiveModule,exports:archiveModule.exports,setImmediate,Buffer,Uint8Array,ArrayBuffer
});
const JSZip=archiveModule.exports;

function bitmap(){
  const width=1024,height=1024,data=Buffer.alloc(54+width*height*3);
  data.write('BM');data.writeUInt32LE(data.length,2);data.writeUInt32LE(54,10);data.writeUInt32LE(40,14);
  data.writeInt32LE(width,18);data.writeInt32LE(height,22);data.writeUInt16LE(1,26);data.writeUInt16LE(24,28);
  let random=23456789;
  for(let i=54;i<data.length;i++){random^=random<<13;random^=random>>>17;random^=random<<5;data[i]=random&255;}
  return data;
}
const image=bitmap();
async function docx(text,day){
  const zip=new JSZip();
  const date=new Date(Date.UTC(2025,0,day));
  const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const relationships='http://schemas.openxmlformats.org/package/2006/relationships';
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="bmp" ContentType="image/bmp"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',{date});
  zip.file('_rels/.rels','<Relationships xmlns="'+relationships+'"><Relationship Id="rId1" Type="'+rel+'/officeDocument" Target="word/document.xml"/></Relationships>',{date});
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'" xmlns:r="'+rel+'" xmlns:v="urn:schemas-microsoft-com:vml"><w:body><w:p><w:r><w:t>'+text+'</w:t></w:r></w:p><w:p><w:r><w:pict><v:shape><v:imagedata r:id="pic"/></v:shape></w:pict></w:r></w:p></w:body></w:document>',{date});
  zip.file('word/_rels/document.xml.rels','<Relationships xmlns="'+relationships+'"><Relationship Id="pic" Type="'+rel+'/image" Target="media/pic.bmp"/></Relationships>',{date});
  zip.file('word/media/pic.bmp',image,{date});
  return new Uint8Array(await zip.generateAsync({type:'uint8array',compression:'DEFLATE'}));
}

test('DOCX image survives repacking and changed offsets; warm opens and edits transfer only modified data',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qiwu-word-transfer-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const org='document-team',env={...await localSettings(dir),QIWU_ORG_ID:org};
  const priorLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
  Object.defineProperty(globalThis,'location',{configurable:true,value:new URL('https://fixture.invalid/')});
  t.after(()=>{if(priorLocation)Object.defineProperty(globalThis,'location',priorLocation);else delete globalThis.location;});
  bindOrganization(org);
  const calls=[],stored=[];
  const put=env.SETTINGS.put.bind(env.SETTINGS);
  env.SETTINGS.put=async(key,...args)=>{if(key.includes('/documents/v1/'))stored.push(key);return put(key,...args);};
  let actor='editor',allowed=true;
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    const url=new URL(path,location.href),headers=new Headers(options.headers);
    assert.equal(headers.get('X-Qiwu-Organization'),org);
    headers.set('oai-authenticated-user-id',actor);
    const req=new Request(url,{...options,headers});
    let bodyBytes=0;
    if(req.method==='PUT')bodyBytes=(await req.clone().arrayBuffer()).byteLength;
    calls.push({method:req.method,url,bodyBytes});
    if(!allowed)return Response.json({error:'权限已撤销。'},{status:403});
    return workspaceDocumentRoutes(req,env);
  });
  const writer=await import('../public/word-storage.js?word-test-writer');
  const reader=await import('../public/word-storage.js?word-test-reader');
  const id=crypto.randomUUID(),url='/api/workspace-documents/'+id;
  const save=(bytes,version)=>writer.saveWordPackage({id,title:'插图样稿',version,bytes,uploadId:crypto.randomUUID()});
  const first=await docx('图注',1),second=await docx('设计团队修改了这段文字，保留原图和排版。',2);
  assert.ok(first.length>3*1024**2);
  assert.equal((await save(first,0)).version,1);
  assert.equal(calls.reduce((sum,c)=>sum+c.bodyBytes,0),first.length);
  assert.equal(stored.length,calls.filter(c=>c.method==='PUT').length);
  calls.length=0;
  assert.deepEqual(await reader.loadWordPackage(id,1),first);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url.pathname,url+'/package');
  assert.ok(!calls[0].url.searchParams.has('manifest'));
  calls.length=0;stored.length=0;
  assert.equal((await save(second,1)).version,2);
  const changedBytes=calls.reduce((sum,c)=>sum+c.bodyBytes,0),writes=stored.length;
  assert.ok(changedBytes>0&&changedBytes<4096,'changed '+changedBytes);
  assert.equal(writes,calls.filter(c=>c.method==='PUT').length);
  assert.ok(writes<=3);
  const publish=calls.find(c=>c.url.pathname.endsWith('/commit'));
  assert.ok(publish);
  calls.length=0;
  assert.deepEqual(await reader.loadWordPackage(id,2),second);
  assert.ok(calls[0].url.searchParams.has('manifest'));
  assert.ok(calls.slice(1).every(c=>/\/package\/\d+$/.test(c.url.pathname)));
  assert.ok(calls.length<=4);
  calls.length=0;
  const local=await reader.loadWordPackage(id,2);
  local.fill(0); // the caller cannot modify future reads or retained hashes
  assert.deepEqual(await reader.loadWordPackage(id,2),second);
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.url.searchParams.has('manifest')));
  allowed=false;
  await assert.rejects(reader.loadWordPackage(id,2),{status:403});
  allowed=true;actor='other-member';calls.length=0;
  assert.deepEqual(await reader.loadWordPackage(id,2),second);
  assert.equal(calls.length,2); // authorized but distinct cache scope: re-fetch contents
  assert.equal(calls[1].url.pathname,url+'/package');
  assert.ok(!calls[1].url.searchParams.has('manifest'));
  await assert.rejects(reader.loadWordPackage(id,1),{status:409});
  t.diagnostic('DOCX '+second.length+' bytes; text edit uploaded '+changedBytes+' bytes in '+writes+' encrypted writes.');

  const raw=(path,method='GET',body)=>orgFetch('./api/workspace-documents/'+path,{
    method,headers:body&&!(body instanceof Uint8Array)?{'content-type':'application/json'}:{},
    body:body instanceof Uint8Array?body:body&&JSON.stringify(body)
  });
  const getPackage=v=>raw(id+'/package?version='+v).then(r=>r.arrayBuffer()).then(data=>new Uint8Array(data));
  const info=await (await raw(id+'/package?version=2&manifest=1')).json();
  const stage=(target,uploadId,version,size,parts)=>raw(target+'/uploads','POST',{title:'更新',uploadId,version,size,parts});
  const foreign=crypto.randomUUID(),foreignUpload=crypto.randomUUID();
  const newDoc=await (await stage(foreign,foreignUpload,0,second.length,info.parts)).json();
  assert.equal(newDoc.missing.length,info.parts.length); // hash knowledge in another document is not proof of its contents
  assert.equal((await raw(foreign+'/uploads/'+foreignUpload+'/commit','POST')).status,409);
  assert.equal((await raw(foreign+'/uploads/'+foreignUpload+'/0','PUT',new Uint8Array(info.parts[0][0]))).status,400);
  const wrong=info.parts.map(p=>[...p]);wrong[0][1]='a'.repeat(64);
  assert.equal((await stage(foreign,foreignUpload,0,second.length,wrong)).status,409);

  // An old client uses fixed chunks even when the current package references
  // both banks. Neither a partial upload nor a superseded writer may corrupt it.
  const loser=crypto.randomUUID(),winner=crypto.randomUUID();
  const legacyBytes=new Uint8Array(600*1024);legacyBytes.set([80,75,3,4]);
  const oldBegin=await (await stage(id,loser,2,legacyBytes.length)).json();
  const chunk=oldBegin.chunkSize;
  assert.equal(oldBegin.partCount,2);
  const part=(uid,index,bytes)=>raw(id+'/uploads/'+uid+'/'+index,'PUT',bytes);
  assert.equal((await part(loser,0,legacyBytes.subarray(0,chunk))).status,204);
  assert.deepEqual(await getPackage(2),second);
  assert.equal((await stage(id,winner,2,legacyBytes.length)).status,200);
  assert.equal((await part(loser,1,legacyBytes.subarray(chunk))).status,409);
  assert.equal((await raw(id+'/uploads/'+loser+'/commit','POST')).status,409);
  for(let i=0;i<2;i++)assert.equal((await part(winner,i,legacyBytes.subarray(i*chunk,(i+1)*chunk))).status,204);
  assert.deepEqual(await getPackage(2),second);
  assert.equal((await raw(id+'/uploads/'+winner+'/commit','POST')).status,200);
  assert.deepEqual(await getPackage(3),legacyBytes);
  assert.equal((await (await raw(id+'/package?manifest=1&version=3')).json()).parts,null);
  assert.equal((await save(first,3)).version,4);
  calls.length=0;
  assert.equal((await save(second,4)).version,5);
  assert.equal(calls.reduce((sum,c)=>sum+c.bodyBytes,0),changedBytes);
  assert.deepEqual(await getPackage(5),second);
});
