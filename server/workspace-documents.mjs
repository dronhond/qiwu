import { parseRequestJSON } from './input.mjs';
import {readConnection,writeConnection,isConfigAdmin,SettingError,connectionOrg} from './configuration.mjs';
import {readDocumentCatalog,writeDocumentCatalog,requireDocumentFolder,documentFolderRoutes} from './document-folders.mjs';
import {documentCollaboration,retireDocumentRoom} from './doc-collaboration.mjs';
import {wordChunkSize,wordMaxSize,stageWordPart,checkWordParts,readWordPackage,readWordPiece,clearWordParts,validateWordManifest,planWordParts,missingWordParts} from './word-parts.mjs';

const root='/api/workspace-documents';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder=new TextEncoder();
const contentLimit=48*1024;
const bodyLimit=contentLimit*2+2048;
const pageSize=16;
const changed='文档已更新，请重新打开后再保存。';
const fail=(status,message)=>{throw new SettingError(status,message);};
function reply(data,status=200) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization','X-Content-Type-Options':'nosniff'}});
}
async function form(request,allowed,limit=bodyLimit) {
  if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')fail(415,'请以 JSON 提交文档。');
  if(Number(request.headers.get('Content-Length'))>limit)fail(413,'文档过大。');
  const reader=request.body?.getReader();
  if(!reader)fail(400,'缺少文档信息。');
  const bytes=new Uint8Array(limit);
  let length=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if(length+value.length>limit){void reader.cancel().catch(()=>{});fail(413,'文档过大。');}
      bytes.set(value,length);length+=value.length;
    }
  }finally{reader.releaseLock();}
  let data;
  try{data=parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));}
  catch{fail(400,'文档格式无效。');}
  if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!allowed.includes(k)))fail(400,'文档字段无效。');
  return data;
}
function values(data) {
  if(typeof data.title!=='string'||!data.title.trim()||data.title.length>100||/[\u0000-\u001f\u007f]/.test(data.title))fail(400,'文档标题须为 1 至 100 个字符。');
  if(!['text','markdown'].includes(data.format))fail(400,'请选择纯文本或 Markdown 格式。');
  if(typeof data.content!=='string'||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(data.content)||!data.content.isWellFormed())fail(400,'请提供有效的文本正文。');
  if(encoder.encode(data.content).length>contentLimit)fail(413,'每篇文档的正文最多为 48 KiB UTF-8 文本。');
  return {title:data.title.trim(),format:data.format,content:data.content};
}
// JSON escaping can double the length of a valid 48 KiB text. Compress only
// those large escaped bodies before passing the record to encrypted storage.
async function pack(content) {
  if(encoder.encode(JSON.stringify(content)).length<=60*1024)return {text:content};
  const stream=new Blob([content]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
  return {gzip:btoa(String.fromCharCode(...bytes))};
}
export async function unpackDocumentText(body) {
  if(Object.hasOwn(body,'text'))return body.text;
  const bytes=Uint8Array.from(atob(body.gzip),c=>c.charCodeAt(0));
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new TextDecoder('utf-8',{ignoreBOM:true}).decode(await new Response(stream).arrayBuffer());
}
async function fingerprint(fields) {
  const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(fields)));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
function summary(doc,actor,admin) {
  const {id,title,format,version,createdBy,createdAt,updatedAt}=doc;
  return {id,title,format,version,createdBy,createdAt,updatedAt,canDelete:admin||createdBy===actor,
    ...(format==='docx'?{size:doc.package.size}:{})};
}
async function full(doc,actor,admin) {
  if(doc.format==='docx')return summary(doc,actor,admin);
  return {...summary(doc,actor,admin),content:await unpackDocumentText(doc.body)};
}
const docKey=id=>'workspace-doc-'+id;

// Reserve an ID before the first document commit. A failed body write stays
// invisible, and resubmitting its UUID completes the same reservation.
async function catalogEntry(env,id,add,folderId=null) {
  for(let attempt=0;attempt<8;attempt++){
    const {value:state,revision}=await readDocumentCatalog(env);
    const index=state.entries.findIndex(e=>e.id===id);
    if((index>=0)===add)return;
    if(add){
      if(state.entries.length>=800)fail(422,'组织文档已达 800 篇，请先移除用不到的文档。');
      requireDocumentFolder(state,folderId);
      state.entries.push({id,n:++state.sequence,...(folderId?{folderId}:{})});
    }else state.entries.splice(index,1);
    try{await writeDocumentCatalog(env,state,revision);return;}
    catch(error){if(error.status!==409)throw error;}
  }
  fail(409,'文档列表正在更新，请重试。');
}
async function list(env,cursor,actor,admin,folderId,includeFolders) {
  if(cursor!==null && (!/^[1-9]\d{0,15}$/.test(cursor)||!Number.isSafeInteger(Number(cursor))))fail(400,'文档分页无效。');
  const {value}=await readDocumentCatalog(env);
  // An opening view can remember a folder removed by another member. Return
  // the root and its documents together, using this same catalog snapshot.
  if(includeFolders && folderId && !value.folders.some(f=>f.id===folderId))folderId=null;
  requireDocumentFolder(value,folderId);
  const entries=value.entries.filter(e=>(e.folderId??null)===folderId && (cursor===null||e.n<Number(cursor))).reverse();
  const documents=[];
  let consumed=0;
  while(consumed<entries.length && documents.length<pageSize) {
    const page=entries.slice(consumed,consumed+pageSize-documents.length);
    const records=await Promise.all(page.map(e=>readConnection(env,docKey(e.id))));
    for(const {value} of records)if(value?.version&&!value.deleted)documents.push({...summary(value,actor,admin),folderId});
    consumed+=page.length;
  }
  return reply({documents,nextCursor:consumed<entries.length?String(entries[consumed-1].n):null,
    ...(includeFolders?{folders:value.folders,folderId}:{})});
}
async function create(env,data,actor,admin) {
  const id=data.id;
  if(typeof id!=='string'||!uuid.test(id))fail(400,'文档编号无效。');
  const fields=values(data);
  const signature=await fingerprint(fields);
  const key=docKey(id);
  const existing=(await readConnection(env,key)).value;
  function confirm(record){
    if(record.deleted||record.createdBy!==actor||record.creationHash!==signature)fail(409,'此文档编号已被使用，请重新创建。');
  }
  if(existing){confirm(existing);return reply({document:await full(existing,actor,admin)},201);}
  const now=new Date().toISOString();
  const doc={id,title:fields.title,format:fields.format,body:await pack(fields.content),createdBy:actor,
    creationHash:signature,createdAt:now,updatedAt:now,version:1};
  await catalogEntry(env,id,true,data.folderId??null);
  try{await writeConnection(env,key,doc,null);}
  catch(error){
    const saved=(await readConnection(env,key)).value;
    if(!saved)throw error;
    if(saved.deleted)await catalogEntry(env,id,false);
    confirm(saved);
    return reply({document:await full(saved,actor,admin)},201);
  }
  return reply({document:await full(doc,actor,admin)},201);
}

const draftKey='word-pending-creations';
const draftLifetime=24*60*60*1000;
async function trackDraft(env,id,reserve) {
  for(let attempt=0;attempt<8;attempt++){
    const {value,revision}=await readConnection(env,draftKey);
    const rows=value||{};
    if(!reserve && !Object.hasOwn(rows,id))return;
    if(reserve){
      if(!Object.hasOwn(rows,id) && Object.keys(rows).length>=32)fail(429,'组织内同时暂存的 Word 文档过多，请稍后重试。');
      rows[id]=Date.now()+draftLifetime;
    }else delete rows[id];
    try{await writeConnection(env,draftKey,rows,revision);return;}
    catch(error){if(error.status!==409)throw error;}
  }
  fail(409,'文档上传目录繁忙，请重试。');
}
async function collectDraft(env) {
  const entries=(await readConnection(env,draftKey)).value||{};
  const id=Object.keys(entries).find(key=>entries[key]<Date.now());
  if(!id)return;
  const {value:doc,revision}=await readConnection(env,docKey(id));
  if(doc?.version && !doc.catalogPending && !doc.deleted){await trackDraft(env,id,false);return;}
  if(doc?.catalogPending){
    const {value:catalog}=await readDocumentCatalog(env);
    if(catalog.entries.some(e=>e.id===id)){await publishWord(env,doc);return;}
  }
  if(doc && !doc.deleted && Date.parse(doc.uploadStartedAt)+draftLifetime>Date.now())return;
  if(!doc?.deleted){
    try{await writeConnection(env,docKey(id),{id,deleted:true,createdBy:doc?.createdBy,version:doc?.version||0,partCounts:doc?.partCounts},revision);}
    catch(error){if(error.status===409)return;throw error;}
  }
  await clearWordParts(env,id,doc?.partCounts);
  await trackDraft(env,id,false);
}
// Commit the full document before adding its directory entry. A lost response
// on either write can be repaired by repeating the same upload ID.
async function publishWord(env,doc) {
  if(!doc.catalogPending)return doc;
  await catalogEntry(env,doc.id,true,doc.package.folderId);
  const key=docKey(doc.id);
  for(let attempt=0;attempt<4;attempt++){
    const {value:current,revision}=await readConnection(env,key);
    if(!current||current.deleted){await catalogEntry(env,doc.id,false);fail(404,'文档已删除。');}
    if(!current.catalogPending)return current;
    delete current.catalogPending;delete current.uploadStartedAt;
    try{await writeConnection(env,key,current,revision);}
    catch(error){if(error.status===409)continue;throw error;}
    await trackDraft(env,doc.id,false);
    return current;
  }
  fail(409,changed);
}
async function beginWord(request,env,id,actor,admin,doc,revision) {
  const data=await form(request,['uploadId','title','version','size','folderId','parts']);
  const {uploadId,size,version}=data;
  if(typeof uploadId!=='string'||!uuid.test(uploadId)||!Number.isSafeInteger(version)||version<0)
    fail(400,'文档上传编号或版本无效。');
  if(!Number.isInteger(size)||size<4||size>wordMaxSize)fail(413,'Word 文档须在 16 MiB 以内。');
  validateWordManifest(data.parts,size);
  const scope=wordScope(env,id,actor);
  const describe=upload=>({uploadId,chunkSize:wordChunkSize,partCount:upload.partCount,scope,
    ...(upload.parts?{missing:missingWordParts(upload)}:{})});
  const {title}=values({title:data.title,content:'',format:'text'});
  const prior=[doc?.upload,doc?.package].find(item=>item?.uploadId===uploadId);
  if(prior){
    if(prior.actor!==actor || prior.size!==size || prior.base!==version || prior.title!==title ||
      JSON.stringify(prior.parts)!==JSON.stringify(data.parts))fail(409,changed);
    const document=prior===doc.package?summary(await publishWord(env,doc),actor,admin):undefined;
    return reply({...describe(prior),document});
  }
  if(doc?.deleted || doc?.catalogPending || (doc?.version??0)!==version || (doc && version===0 && doc.createdBy!==actor))fail(409,changed);
  if(version===0){
    requireDocumentFolder((await readDocumentCatalog(env)).value,data.folderId);
    await collectDraft(env);await trackDraft(env,id,true);
  }
  const now=new Date().toISOString();
  const next=doc||{id,createdBy:actor,createdAt:now,version:0};
  const generation=(next.partGeneration||0)+1;
  if(generation>0xffffffff)fail(409,'请另存为新的文档。');
  const upload={uploadId,size,title,base:version,actor,generation,
    ...(version===0?{folderId:data.folderId??null}:{})};
  const counts=next.partCounts||[0,0];
  planWordParts(upload,doc?.package,counts,data.parts);
  await writeConnection(env,docKey(id),{...next,partCounts:counts,partGeneration:generation,upload,uploadStartedAt:now},revision);
  return reply(describe(upload));
}
function wordScope(env,id,actor){return [connectionOrg(env),encodeURIComponent(actor),id].join(':');}
async function wordRoute(request,env,id,tail,actor,admin,doc,revision) {
  const method=request.method;
  if(tail==='uploads' && method==='POST')return beginWord(request,env,id,actor,admin,doc,revision);
  if(!doc || doc.deleted)fail(404,'文档不存在。');
  const piece=/^package\/(0|[1-9]\d{0,2})$/.exec(tail);
  if((tail==='package'||piece) && method==='GET'){
    if(!doc.package)fail(404,'文档没有 Word 正文。');
    if(doc.catalogPending && !(await readDocumentCatalog(env)).value.entries.some(e=>e.id===id))fail(404,'文档尚未发布。');
    const query=new URL(request.url).searchParams;
    if(query.get('version')!==String(doc.version))fail(409,changed);
    if(piece)return readWordPiece(env,id,doc.package,Number(piece[1]));
    const scope=wordScope(env,id,actor);
    if(query.get('manifest')==='1')return reply({scope,packageId:doc.package.uploadId,size:doc.package.size,parts:doc.package.parts||null});
    return readWordPackage(env,id,doc.package,scope);
  }
  const match=/^uploads\/([0-9a-f-]{36})\/(commit|0|[1-9]\d{0,2})$/.exec(tail);
  if(!match || !uuid.test(match[1]))fail(404,'文档上传地址无效。');
  const upload=[doc.upload,doc.package].find(v=>v?.uploadId===match[1] && v.actor===actor);
  if(!upload)fail(409,changed);
  if(match[2]==='commit' && method==='POST'){
    if(upload===doc.package)return reply({document:summary(await publishWord(env,doc),actor,admin)});
    if(doc.version!==upload.base)fail(409,changed);
    await checkWordParts(env,id,upload);
    const next={...doc,title:upload.title,format:'docx',package:upload,version:doc.version+1,updatedAt:new Date().toISOString()};
    delete next.body;delete next.upload;
    if(doc.version===0){
      requireDocumentFolder((await readDocumentCatalog(env)).value,upload.folderId);
      next.catalogPending=true;
    }else delete next.uploadStartedAt;
    try{await writeConnection(env,docKey(id),next,revision);}
    catch(error){
      const current=(await readConnection(env,docKey(id))).value;
      if(current?.package?.uploadId!==upload.uploadId)throw error;
      return reply({document:summary(await publishWord(env,current),actor,admin)});
    }
    return reply({document:summary(await publishWord(env,next),actor,admin)},doc.version?200:201);
  }
  if(match[2]!=='commit' && method==='PUT'){
    await stageWordPart(request,env,id,upload,Number(match[2]));
    const {value:latest}=await readConnection(env,docKey(id));
    if(latest?.deleted)await clearWordParts(env,id,latest.partCounts);
    if(latest?.upload?.uploadId!==upload.uploadId && latest?.package?.uploadId!==upload.uploadId)fail(409,changed);
    return new Response(null,{status:204,headers:{'Cache-Control':'private, no-store'}});
  }
  fail(405,'不支持此上传操作。');
}

export async function workspaceDocumentRoutes(request,env) {
  try {
    const actor=request.headers.get('oai-authenticated-user-id');
    if(!actor)fail(401,'请登录栖物。');
    const admin=isConfigAdmin(request,env),url=new URL(request.url),method=request.method;
    if(url.pathname===root+'/folders'||url.pathname.startsWith(root+'/folders/'))
      return await documentFolderRoutes(request,env,url.pathname.slice((root+'/folders').length),form,reply);
    const route=url.pathname.slice(root.length+1), slash=route.indexOf('/');
    const id=url.pathname===root?null:slash<0?route:route.slice(0,slash);
    if(id===null){
      if(method==='GET')return await list(env,url.searchParams.get('cursor'),actor,admin,url.searchParams.get('folderId'),
        url.searchParams.get('include')==='folders' && !url.searchParams.has('cursor'));
      if(method==='POST')return await create(env,await form(request,['id','title','format','content','folderId']),actor,admin);
      fail(405,'不支持此文档操作。');
    }
    if(!uuid.test(id))fail(404,'文档不存在。');
    const key=docKey(id);
    if(slash>=0 && route.slice(slash+1)==='collaboration'){
      if(method!=='POST')fail(405,'请使用 POST 同步批注。');
      const data=await form(request,['action','tabId','id','threadId','anchor','text','resolved','since'],12*1024);
      return reply(await documentCollaboration(env,id,actor,admin,data));
    }
    const {value:doc,revision}=await readConnection(env,key);
    if(slash>=0)return await wordRoute(request,env,id,route.slice(slash+1),actor,admin,doc,revision);
    if(!doc||(!doc.version || doc.deleted) && method!=='DELETE')fail(404,'文档不存在。');
    if(doc.catalogPending && method!=='DELETE' && !(await readDocumentCatalog(env)).value.entries.some(e=>e.id===id))fail(404,'文档尚未发布。');
    if(method==='GET'){
      const document=await full(doc,actor,admin);
      if(url.searchParams.get('location')==='1'){
        const entry=(await readDocumentCatalog(env)).value.entries.find(row=>row.id===id);
        if(!entry)fail(404,'文档不存在。');
        document.folderId=entry.folderId??null;
      }
      return reply({document});
    }
    if(!['PUT','DELETE','PATCH'].includes(method))fail(405,'不支持此文档操作。');
    if(method==='DELETE' && !admin && doc.createdBy!==actor)fail(403,'仅创建者或组织管理员可删除文档。');
    const data=await form(request,method==='DELETE'?['version']:method==='PATCH'?['version','title']:['version','title','format','content']);
    if(!Number.isSafeInteger(data.version)||data.version<0||data.version===0 && method!=='DELETE')fail(400,'文档版本无效。');
    if(data.version!==doc.version)fail(409,changed);
    if(method==='DELETE'){
      // Retain a tombstone so a delayed creation retry cannot resurrect the ID.
      if(!doc.deleted){
        await retireDocumentRoom(env,id,false);
        await writeConnection(env,key,{id,deleted:true,version:doc.version,createdBy:doc.createdBy,partCounts:doc.partCounts},revision);
      }
      await retireDocumentRoom(env,id,true);
      await clearWordParts(env,id,doc.partCounts);
      if(doc.partCounts)await trackDraft(env,id,false);
      await catalogEntry(env,id,false);
      return reply({ok:true});
    }
    if(method==='PATCH'){
      if(!doc.package)fail(400,'仅 Word 文档支持单独修改标题。');
      const {title}=values({title:data.title,content:'',format:'text'});
      const next={...doc,title,version:doc.version+1,updatedAt:new Date().toISOString()};
      delete next.upload;delete next.uploadStartedAt;
      await writeConnection(env,key,next,revision);
      return reply({document:summary(next,actor,admin)});
    }
    if(doc.format==='docx')fail(409,'请在 Word 图文编辑器中保存，或另存为文本文档。');
    const fields=values(data);
    const next={...doc,title:fields.title,format:fields.format,body:await pack(fields.content),version:doc.version+1,updatedAt:new Date().toISOString()};
    delete next.upload;delete next.uploadStartedAt;
    try{await writeConnection(env,key,next,revision);}
    catch(error){if(error.status===409)fail(409,changed);throw error;}
    return reply({document:{...summary(next,actor,admin),content:fields.content}});
  }catch(error){
    if(error instanceof SettingError)return reply({error:error.message},error.status);
    return reply({error:'文档服务暂时不可用，请稍后重试。'},503);
  }
}
