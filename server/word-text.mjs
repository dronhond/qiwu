import {SettingError} from './configuration.mjs';

const xmlLimit=8*1024*1024;
const bad=()=>{throw new SettingError(422,'无法读取 Word 正文，请用 Word 或栖物重新保存 DOCX。');};
const large=()=>{throw new SettingError(413,'Word 正文超过 8 MiB，无法提取。');};
const decoder=new TextDecoder('utf-8',{fatal:true});

// Locate only the main story in the ZIP directory. Images, embeddings, comments
// and other parts never need to be inflated to serve this read-only tool.
async function documentXml(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=i=>view.getUint16(i,true),u32=i=>view.getUint32(i,true);
  let end=bytes.length-22;
  const min=Math.max(0,end-65535);
  while(end>=min && !(u32(end)===0x06054b50 && end+22+u16(end+20)===bytes.length))end--;
  if(end<min || u16(end+4) || u16(end+6))bad();
  let at=u32(end+16);
  const count=u16(end+10);
  if(at+u32(end+12)!==end || count!==u16(end+8))bad();
  for(let i=0;i<count;i++){
    if(at+46>end || u32(at)!==0x02014b50)bad();
    const nameSize=u16(at+28),next=at+46+nameSize+u16(at+30)+u16(at+32);
    if(next>end)bad();
    if(nameSize===17 && String.fromCharCode(...bytes.subarray(at+46,at+63))==='word/document.xml'){
      const size=u32(at+24),packedSize=u32(at+20),method=u16(at+10),local=u32(at+42);
      if(size>xmlLimit)large();
      if((u16(at+8)&1) || ![0,8].includes(method) || local+30>at || u32(local)!==0x04034b50)bad();
      const start=local+30+u16(local+26)+u16(local+28);
      if(start+packedSize>at)bad();
      const packed=bytes.subarray(start,start+packedSize);
      if(method===0){if(size!==packedSize)bad();return decoder.decode(packed);}
      const stream=new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const reader=stream.getReader();
      const result=new Uint8Array(size);
      let used=0;
      try{
        for(;;){
          const {done,value}=await reader.read();
          if(done)break;
          if(used+value.length>size){void reader.cancel().catch(()=>{});bad();}
          result.set(value,used);used+=value.length;
        }
      }finally{reader.releaseLock();}
      if(used!==size)bad();
      return decoder.decode(result);
    }
    at=next;
  }
  bad();
}

const entities={amp:'&',lt:'<',gt:'>',apos:"'",quot:'"'};
function xmlChars(text){
  return text.replace(/&([^&;<\s]{1,16});/g,(_,key)=>{
    if(Object.hasOwn(entities,key))return entities[key];
    if(!/^#(?:x[0-9a-fA-F]+|[0-9]+)$/.test(key))bad();
    const n=key[1]==='x'?parseInt(key.slice(2),16):Number(key.slice(1));
    if(n>0x10ffff || !n || (n>=0xd800 && n<=0xdfff))bad();
    return String.fromCodePoint(n);
  });
}

const wordNamespaces=new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main','http://purl.oclc.org/ooxml/wordprocessingml/main']);
const skip=new Set(['del','moveFrom','drawing','pict','object','txbxContent','instrText']);
function mainStory(xml){
  // Sticky tokenization consumes from the current position only. XML entities
  // are limited to character references; DTDs and external resources are rejected.
  const token=/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[\w.:-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/gy;
  const stack=[],namespaces=new Map(),out=[];
  let pos=0,root=false,hasBody=false,paragraphs=0,nodes=0;
  while(pos<xml.length){
    token.lastIndex=pos;
    const match=token.exec(xml);if(!match)bad();
    pos=token.lastIndex;
    const raw=match[0],parent=stack.at(-1);
    if(raw.startsWith('<?')||raw.startsWith('<!--'))continue;
    if(!raw.startsWith('<') || raw.startsWith('<![CDATA[')){
      if(parent?.text)out.push(raw.startsWith('<')?raw.slice(9,-3):xmlChars(raw));
      continue;
    }
    if(raw.startsWith('</')){
      if(!parent || raw.slice(2,-1).trim()!==parent.name)bad();
      for(const [p,prior] of parent.changed){if(prior===undefined)namespaces.delete(p);else namespaces.set(p,prior);}
      stack.pop();continue;
    }
    if(stack.length>=256 || ++nodes>250000)throw new SettingError(422,'Word 正文结构过于复杂，无法提取。');
    const name=/^<([\w.:-]+)/.exec(raw)[1];
    const split=name.indexOf(':'),prefix=split<0?'':name.slice(0,split),local=name.slice(split+1);
    const changed=[];
    for(const attr of raw.matchAll(/\s([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)){
      if(attr[1]==='xmlns'||attr[1].startsWith('xmlns:')){
        const p=attr[1]==='xmlns'?'':attr[1].slice(6);
        changed.push([p,namespaces.get(p)]);namespaces.set(p,attr[2]??attr[3]);
      }
    }
    const word=wordNamespaces.has(namespaces.get(prefix));
    if(!parent){if(root || !word || local!=='document')bad();root=true;}
    const body=parent?.body || (stack.length===1 && word && local==='body');
    if(body)hasBody=true;
    const hidden=parent?.hidden || (word && skip.has(local));
    const visible=body && word && !hidden;
    if(visible && local==='p'){if(paragraphs++)out.push('\n');}
    if(visible && paragraphs){
      if(local==='tab')out.push('\t');
      if(local==='br'||local==='cr')out.push('\n');
    }
    if(!raw.endsWith('/>'))stack.push({name,changed,body,hidden,text:visible && local==='t'});
    else for(const [p,prior] of changed){if(prior===undefined)namespaces.delete(p);else namespaces.set(p,prior);}
  }
  if(stack.length || !root || !hasBody)bad();
  return out.join('');
}
export async function readDocxText(bytes){
  try{return mainStory(await documentXml(bytes));}
  catch(error){if(error instanceof SettingError)throw error;bad();}
}
