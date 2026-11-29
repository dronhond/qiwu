import {orgFetch} from './org-context.js';

export const wordSizeLimit=16*1024*1024;
const base='./api/workspace-documents/';
const blockSize=512*1024;
let recent, sequence=0;

async function checked(path,options={}) {
  const result=await orgFetch(base+path,{cache:'no-store',...options});
  if(result.ok)return result;
  const details=await result.json().catch(()=>null);
  throw Object.assign(Error(details?.error||'Word 文档传输未完成，请重试。'),{status:result.status});
}
// Locate the original compressed bytes of large ZIP members without unpacking
// them. Changing preceding XML, timestamps or member order then leaves image
// chunks intact. Other ZIP layouts remain readable using fixed-size chunks.
function boundaries(bytes) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=i=>view.getUint16(i,true),u32=i=>view.getUint32(i,true);
  let end=bytes.length-22;
  const first=Math.max(0,end-65535);
  while(end>=first && (u32(end)!==0x06054b50 || end+22+u16(end+20)!==bytes.length))end--;
  if(end<first||u16(end+4)||u16(end+6)||u16(end+8)!==u16(end+10))return [];
  const count=u16(end+10), central=u32(end+16);
  if(count>10000||central+u32(end+12)!==end)return [];
  const spans=[];
  let pos=central;
  for(let i=0;i<count;i++){
    if(pos+46>end||u32(pos)!==0x02014b50)return [];
    const length=u32(pos+20),local=u32(pos+42);
    if(length>=blockSize/2){
      if(local+30>central||u32(local)!==0x04034b50)return [];
      const start=local+30+u16(local+26)+u16(local+28);
      if(start+length>central)return [];
      spans.push([start,start+length]);
    }
    pos+=46+u16(pos+28)+u16(pos+30)+u16(pos+32);
  }
  if(pos!==end)return [];
  spans.sort((a,b)=>a[0]-b[0]);
  if(spans.some(([start],i)=>i>0 && start<spans[i-1][1]))return [];
  return spans.flat();
}
async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
}
async function describe(bytes) {
  const blocks=[];
  let offset=0;
  for(const end of [...boundaries(bytes),bytes.length]){
    while(offset<end){
      const next=Math.min(offset+blockSize,end);
      blocks.push(bytes.subarray(offset,next));offset=next;
    }
  }
  const parts=await Promise.all(blocks.map(async block=>[block.length,await sha256(block)]));
  return {blocks,parts};
}
function remember(ticket,id,scope,packageId,bytes,parts){
  if(ticket===sequence && scope && packageId)recent={id,scope,packageId,bytes:new Uint8Array(bytes),parts};
}
function active(ticket) {
  if(ticket!==sequence)throw new DOMException('文档已切换。','AbortError');
}
function validParts(parts,size) {
  return Array.isArray(parts)&&parts.length>0&&parts.length<=192&&parts.every(p=>
    Array.isArray(p)&&p.length===2&&Number.isSafeInteger(p[0])&&p[0]>0&&p[0]<=blockSize&&/^[0-9a-f]{64}$/.test(p[1]))&&
    parts.reduce((sum,p)=>sum+p[0],0)===size;
}
export async function loadWordPackage(id,version) {
  const ticket=++sequence,path=encodeURIComponent(id)+'/package',query='?version='+encodeURIComponent(version);
  const cached=recent;
  if(cached?.id===id){
    // Always authorize the user, organization and current revision before reuse.
    const manifest=await (await checked(path+query+'&manifest=1')).json();
    active(ticket);
    if(cached.scope===manifest.scope && cached.packageId===manifest.packageId && cached.bytes.length===manifest.size)return new Uint8Array(cached.bytes);
    if(cached.scope===manifest.scope && validParts(manifest.parts,manifest.size)){
      const prior=cached.parts||(await describe(cached.bytes)).parts;
      active(ticket);
      const chunks=new Map();
      let offset=0;
      for(const [length,hash] of prior){
        chunks.set(hash,cached.bytes.subarray(offset,offset+length));offset+=length;
      }
      const missing=manifest.parts.map(([,hash],i)=>chunks.has(hash)?-1:i).filter(i=>i!==-1);
      const changed=missing.reduce((sum,i)=>sum+manifest.parts[i][0],0);
      if(missing.length<=8 && changed<manifest.size/2){
        let next=0;
        async function getMissing(){
          while(next<missing.length){
            active(ticket);
            const i=missing[next++], [length,hash]=manifest.parts[i];
            const chunk=new Uint8Array(await (await checked(path+'/'+i+query)).arrayBuffer());
            if(chunk.length!==length || await sha256(chunk)!==hash)throw Error('文档分块校验失败，请重新打开。');
            chunks.set(hash,chunk);
          }
        }
        await Promise.all(Array.from({length:Math.min(3,missing.length)},getMissing));
        active(ticket);
        const bytes=new Uint8Array(manifest.size);
        offset=0;
        for(const [length,hash] of manifest.parts){bytes.set(chunks.get(hash),offset);offset+=length;}
        remember(ticket,id,manifest.scope,manifest.packageId,bytes,manifest.parts);
        return bytes;
      }
    }
  }
  // Cold opens and large changes need only one streaming package download.
  const response=await checked(path+query);
  const bytes=new Uint8Array(await response.arrayBuffer());
  active(ticket);
  remember(ticket,id,response.headers.get('X-Qiwu-Word-Scope'),response.headers.get('X-Qiwu-Word-Package'),bytes);
  return bytes;
}
// Retain this upload ID with the draft. Retrying a lost acknowledgement can then
// complete the same upload without committing a second document revision.
export async function saveWordPackage({id,uploadId,title,version,folderId,bytes},onProgress) {
  if(!bytes.byteLength||bytes.byteLength>wordSizeLimit)throw Error('Word 文档须大于 0 字节且不超过 16 MiB。');
  const ticket=++sequence;
  const {parts,blocks}=await describe(bytes);
  const path=encodeURIComponent(id)+'/uploads';
  const payload={uploadId,title,version,size:bytes.byteLength,parts};
  if(!version)payload.folderId=folderId;
  const start=await checked(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const {document,chunkSize,partCount,missing,scope}=await start.json();
  if(document){remember(ticket,id,scope,uploadId,bytes,parts);return document;}
  if(chunkSize!==blockSize || partCount!==parts.length || !Array.isArray(missing) ||
      missing.some((i,n)=>!Number.isInteger(i)||i<0||i>=partCount||n>0&&i<=missing[n-1]))
    throw Error('无法确认文档分片信息，请刷新后重试。');
  const target=path+'/'+encodeURIComponent(uploadId);
  let next=0,complete=partCount-missing.length,failure;
  onProgress?.(complete,partCount);
  async function send() {
    while(!failure && next<missing.length){
      const index=missing[next++];
      try {
        await checked(target+'/'+index,{method:'PUT',headers:{'Content-Type':'application/octet-stream'},
          body:blocks[index]});
        onProgress?.(++complete,partCount);
      }catch(error){failure=error;}
    }
  }
  await Promise.all(Array.from({length:Math.min(3,missing.length)},send));
  if(failure)throw failure;
  const result=await checked(target+'/commit',{method:'POST'});
  const saved=(await result.json()).document;
  remember(ticket,id,scope,uploadId,bytes,parts);
  return saved;
}
export function downloadWordPackage(title,bytes) {
  const blob=new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
  const url=URL.createObjectURL(blob),link=document.createElement('a');
  link.download=(title.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[ .]+$/,'')||'栖物文档')+'.docx';
  link.href=url;document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
