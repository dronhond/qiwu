import {connectionOrg,settingKey,SettingError} from './configuration.mjs';

export const wordChunkSize=512*1024;
export const wordMaxSize=16*1024*1024;
const headerSize=17;
const maxParts=192;
const encoder=new TextEncoder();
const fail=(status,message)=>{throw new SettingError(status,message);};
const conflict=()=>fail(409,'此文档的上传版本已变化，请重新保存。');
function pathFor(env,id,bank,index) {
  return 'organizations/'+connectionOrg(env)+'/documents/v1/'+id+'/'+bank+'/'+index;
}
function partSize(upload,index) {
  if(upload.parts)return upload.parts[index][0];
  return Math.min(wordChunkSize,upload.size-index*wordChunkSize);
}
function location(upload,index) {
  return upload.refs?.[index]||[upload.bank,index,upload.generation];
}
function identity(part) { return part[0]+':'+part[1]; }
export function validateWordManifest(parts,size) {
  if(parts===undefined)return;
  // Two boundaries per large ZIP member, plus the normal 512 KiB slices.
  const maxForSize=1+2*Math.floor(size/(wordChunkSize/2))+Math.floor((size-1)/wordChunkSize);
  if(!Array.isArray(parts)||!parts.length||parts.length>Math.min(maxParts,maxForSize) ||
    parts.some(p=>!Array.isArray(p)||p.length!==2||!Number.isSafeInteger(p[0])||p[0]<1||p[0]>wordChunkSize||
      typeof p[1]!=='string'||!/^[0-9a-f]{64}$/.test(p[1])) || parts[0][0]<4 ||
    parts.reduce((total,p)=>total+p[0],0)!==size)fail(400,'文档分块清单无效。');
}
// Only reference committed pieces in this document. Allocate new pieces away
// from all its live slots; late requests are fenced by each slot's generation.
export function planWordParts(upload,current,counts,parts) {
  upload.partCount=parts?.length||Math.ceil(upload.size/wordChunkSize);
  if(!parts&&!current?.refs){
    upload.bank=current?.bank===0?1:0;
    counts[upload.bank]=Math.max(counts[upload.bank],upload.partCount);
    return;
  }
  if(parts)upload.parts=parts;
  const byHash=new Map(),occupied=new Set();
  for(let i=0;i<(current?.partCount||0);i++){
    const ref=location(current,i);
    occupied.add(ref[1]*2+ref[0]);
    if(current.parts)byHash.set(identity(current.parts[i]),ref);
  }
  let slot=0;
  upload.refs=Array.from({length:upload.partCount},(_,index)=>{
    const prior=parts&&byHash.get(identity(parts[index]));
    if(prior)return prior;
    while(occupied.has(slot))slot++;
    const bank=slot%2,indexInBank=Math.floor(slot++/2);
    counts[bank]=Math.max(counts[bank],indexInBank+1);
    return [bank,indexInBank,upload.generation];
  });
}
export function missingWordParts(upload) {
  return upload.refs.flatMap((ref,index)=>ref[2]===upload.generation?[index]:[]);
}
async function sha256(bytes){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
}
function algorithm(path,generation,iv) {
  return {name:'AES-GCM',iv,additionalData:encoder.encode(path+'#'+generation)};
}
async function stored(env,path) {
  const item=await env.SETTINGS.get(path);
  if(!item)return null;
  if(item.size>wordChunkSize+headerSize+16)fail(503,'文档分块大小无效。');
  const bytes=new Uint8Array(await new Response(item.body).arrayBuffer());
  if(bytes.length<headerSize+16 || bytes[0]!==1 || bytes.length>wordChunkSize+headerSize+16)
    fail(503,'文档分块格式无效。');
  return {bytes,revision:item.etag,generation:new DataView(bytes.buffer).getUint32(1)};
}
async function decrypt(key,path,record) {
  const data=await crypto.subtle.decrypt(algorithm(path,record.generation,record.bytes.subarray(5,17)),key,record.bytes.subarray(headerSize));
  return new Uint8Array(data);
}
async function readBody(request,expected) {
  const length=request.headers.get('Content-Length');
  if(length!==null && Number(length)!==expected)fail(400,'上传分块长度不符。');
  const reader=request.body?.getReader();
  if(!reader)fail(400,'缺少上传分块。');
  const bytes=new Uint8Array(expected);
  let offset=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      if(offset+value.length>expected){void reader.cancel().catch(()=>{});fail(413,'上传分块过大。');}
      bytes.set(value,offset);offset+=value.length;
    }
  }finally{reader.releaseLock();}
  if(offset!==expected)fail(400,'上传分块不完整。');
  return bytes;
}
// Two reusable banks per document bound the storage used by abandoned or
// superseded uploads. The generation and conditional write protect a bank from
// late requests after it is reused. Only committed metadata makes it readable.
export async function stageWordPart(request,env,id,upload,index) {
  if(!Number.isInteger(index) || index<0 || index>=upload.partCount)fail(400,'分块编号无效。');
  const bytes=await readBody(request,partSize(upload,index));
  if(index===0 && (bytes[0]!==0x50||bytes[1]!==0x4b||bytes[2]!==3||bytes[3]!==4))
    fail(400,'请选择有效的 Word DOCX 文件。');
  const [bank,slot,generation]=location(upload,index);
  if(upload.parts && await sha256(bytes)!==upload.parts[index][1])fail(409,'文档分块内容与清单不一致。');
  if(generation!==upload.generation)return;
  const path=pathFor(env,id,bank,slot),key=await settingKey(env);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt(algorithm(path,upload.generation,iv),key,bytes);
  const packed=new Uint8Array(headerSize+cipher.byteLength);
  packed[0]=1;new DataView(packed.buffer).setUint32(1,upload.generation);
  packed.set(iv,5);packed.set(new Uint8Array(cipher),headerSize);
  for(let attempt=0;attempt<3;attempt++){
    const prev=await stored(env,path);
    if(prev && prev.generation>upload.generation)conflict();
    if(prev?.generation===upload.generation){
      const prior=await decrypt(key,path,prev);
      if(prior.length!==bytes.length || !prior.every((b,i)=>b===bytes[i]))conflict();
      return;
    }
    const onlyIf=new Headers(prev?{'If-Match':'"'+prev.revision+'"'}:{'If-None-Match':'*'});
    if(await env.SETTINGS.put(path,packed,{onlyIf}))return;
  }
  conflict();
}
async function readPart(env,key,id,upload,index) {
  const [bank,slot,generation]=location(upload,index);
  const path=pathFor(env,id,bank,slot),record=await stored(env,path);
  if(!record || record.generation!==generation)fail(409,'文档分块尚未就绪，请重新上传或打开最新版本。');
  const result=await decrypt(key,path,record);
  if(result.length!==partSize(upload,index))fail(503,'文档分块长度校验失败。');
  return result;
}
export async function checkWordParts(env,id,upload) {
  const key=await settingKey(env);
  for(let start=0;start<upload.partCount;start+=4){
    const batch=[];
    for(let index=start;index<Math.min(start+4,upload.partCount);index++){
      if(index!==0 && location(upload,index)[2]!==upload.generation)continue;
      batch.push(readPart(env,key,id,upload,index).then(bytes=>{
        if(index===0 && (bytes[0]!==80||bytes[1]!==75||bytes[2]!==3||bytes[3]!==4))fail(400,'请选择有效的 Word DOCX 文件。');
      }));
    }
    await Promise.all(batch);
  }
}
export async function readWordPiece(env,id,upload,index) {
  if(!upload.parts || !Number.isSafeInteger(index)||index<0||index>=upload.partCount)fail(404,'文档分块不存在。');
  return new Response(await readPart(env,await settingKey(env),id,upload,index),{headers:{
    'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization',
    'Content-Type':'application/octet-stream','X-Content-Type-Options':'nosniff'
  }});
}
export async function readWordPackage(env,id,upload,scope) {
  const key=await settingKey(env);
  let index=0;
  const body=new ReadableStream({async pull(controller) {
    controller.enqueue(await readPart(env,key,id,upload,index++));
    if(index===upload.partCount)controller.close();
  }});
  return new Response(body,{headers:{'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization',
    'X-Qiwu-Word-Scope':scope,'X-Qiwu-Word-Package':upload.uploadId,
    'Content-Type':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Disposition':'attachment; filename="document.docx"','Content-Length':String(upload.size),'X-Content-Type-Options':'nosniff'}});
}
// The document tombstone is committed first and permanently prevents ID reuse.
export async function clearWordParts(env,id,counts) {
  const paths=[];
  for(const [bank,count] of (counts||[]).entries()){
    for(let index=0;index<count;index++)paths.push(pathFor(env,id,bank,index));
  }
  if(paths.length)await env.SETTINGS.delete(paths);
}
