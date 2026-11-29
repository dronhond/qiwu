const maxBody=48*1024;
const wordType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const wordNamespace='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const strictWordNamespace='http://purl.oclc.org/ooxml/wordprocessingml/main';
const encoder=new TextEncoder();
const xmlHeader='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
async function zipLibrary() {
  await import('./vendor/jszip.min.js');
  return globalThis.JSZip;
}
function xmlText(text){
  return text.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu,'')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
async function wordBlob(body){
  const Zip=await zipLibrary(),zip=new Zip();
  zip.file('[Content_Types].xml',xmlHeader+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels',xmlHeader+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  const paragraphs=body.replace(/\r\n?/g,'\n').split('\n').map(line=>{
    const text=line.split('\t').map(value=>'<w:t xml:space="preserve">'+xmlText(value)+'</w:t>').join('<w:tab/>');
    return '<w:p><w:r>'+text+'</w:r></w:p>';
  });
  zip.file('word/document.xml',xmlHeader+'<w:document xmlns:w="'+wordNamespace+'"><w:body>'+paragraphs.join('')+'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>');
  return zip.generateAsync({type:'blob',mimeType:wordType,compression:'DEFLATE'});
}
export async function downloadDocument({title,body},format) {
  if(!['txt','md','docx'].includes(format))throw Error('暂不支持此下载格式。');
  const blob=format==='docx'?await wordBlob(body):new Blob([body],{type:format==='md'?'text/markdown;charset=utf-8':'text/plain;charset=utf-8'});
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;link.download=(title.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[ .]+$/,'')||'栖物文档')+'.'+format;
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
function wordXml(entry) {
  // Bound actual inflated output even when a ZIP entry declares the wrong size.
  return new Promise((resolve,reject)=>{
    const limit=4*1024*1024,decoder=new TextDecoder('utf-8',{fatal:true});
    const parts=[],stream=entry.internalStream('uint8array');
    let bytes=0;
    stream.on('data',chunk=>{
      try{
        bytes+=chunk.length;
        if(bytes>limit)throw Error('Word 正文结构过大，请导出为纯文本后导入。');
        parts.push(decoder.decode(chunk,{stream:true}));
      }catch(error){stream.pause();reject(error);}
    });
    stream.on('error',reject);
    stream.on('end',()=>{try{parts.push(decoder.decode());resolve(parts.join(''));}catch(error){reject(error);}});
    stream.resume();
  });
}
async function readWord(file) {
  const Zip=await zipLibrary();
  const zip=await Zip.loadAsync(await file.arrayBuffer()).catch(()=>{throw Error('无法打开此 DOCX，请确认文件完整且未加密。');});
  const entry=zip.file('word/document.xml');
  if(!entry)throw Error('文件中没有 Word 文档正文。');
  const source=await wordXml(entry);
  if(/<!DOCTYPE/i.test(source))throw Error('不支持包含 DTD 的 Word 文档。');
  const doc=new DOMParser().parseFromString(source,'application/xml'),ns=doc.documentElement.namespaceURI;
  if(![wordNamespace,strictWordNamespace].includes(ns) || doc.documentElement.localName!=='document' || doc.getElementsByTagName('parsererror').length)
    throw Error('Word 文档的正文格式无效。');
  const body=doc.getElementsByTagNameNS(ns,'body')[0];
  if(!body)throw Error('文件中没有 Word 文档正文。');
  const walker=doc.createTreeWalker(body,NodeFilter.SHOW_ELEMENT,{
    acceptNode:node=>node.namespaceURI===ns && ['del','moveFrom','drawing','pict','object','txbxContent'].includes(node.localName)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT
  });
  const lines=[];
  let node;
  while((node=walker.nextNode())){
    if(node.namespaceURI!==ns)continue;
    if(node.localName==='p')lines.push('');
    else if(lines.length){
      if(node.localName==='t')lines[lines.length-1]+=node.textContent;
      else if(node.localName==='tab')lines[lines.length-1]+='\t';
      else if(['br','cr'].includes(node.localName))lines[lines.length-1]+='\n';
    }
  }
  return lines.join('\n');
}
export async function importDocument(file) {
  const match=/\.(txt|md|docx)$/i.exec(file.name);
  if(!match)throw Error('请选择 TXT、Markdown 或 Word DOCX 文件。');
  const word=match[1].toLowerCase()==='docx';
  if(file.size>(word?8*1024*1024:2*maxBody+3))throw Error(word?'请选择 8 MiB 以内的 Word 文件。':'文档正文最多为 48 KiB。');
  let body;
  if(word)body=await readWord(file);
  else{
    const bytes=new Uint8Array(await file.arrayBuffer());
    const charset=bytes[0]===255 && bytes[1]===254?'utf-16le':bytes[0]===254 && bytes[1]===255?'utf-16be':'utf-8';
    try{body=new TextDecoder(charset,{fatal:true}).decode(bytes);}catch{throw Error('请先将文本另存为 UTF-8 编码后导入。');}
  }
  body=body.replace(/\r\n?/g,'\n');
  if(encoder.encode(body).length>maxBody)throw Error('导入后的正文超过 48 KiB，请拆分为数篇文档。');
  return {title:file.name.slice(0,match.index).trim()||'未命名文档',body};
}
