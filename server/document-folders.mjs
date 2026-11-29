import {readConnection,writeConnection,SettingError} from './configuration.mjs';

const catalogKey='workspace-doc-catalog';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail=(status,message)=>{throw new SettingError(status,message);};
export async function readDocumentCatalog(env){
  const record=await readConnection(env,catalogKey);
  let value=record.value;
  if(value?.gzip){
    const bytes=Uint8Array.from(atob(value.gzip),c=>c.charCodeAt(0));
    value=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
  }
  value??={sequence:0,entries:[]};
  value.folders??=[];
  return {value,revision:record.revision};
}
export async function writeDocumentCatalog(env,state,revision){
  const bytes=new TextEncoder().encode(JSON.stringify(state));
  if(bytes.length<58*1024)return writeConnection(env,catalogKey,state,revision);
  const data=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  if(data.length>48*1024-64)fail(422,'组织目录已满，请缩短文件夹名称或移除未使用的目录。');
  return writeConnection(env,catalogKey,{gzip:btoa(String.fromCharCode(...data))},revision);
}
export function requireDocumentFolder(state,id){
  if(id===null||id===undefined)return null;
  if(typeof id!=='string'||!uuid.test(id))fail(400,'文件夹编号无效。');
  const folder=state.folders.find(f=>f.id===id);
  if(!folder)fail(404,'文件夹不存在，请刷新目录。');
  return folder;
}
function folderName(value){
  if(typeof value!=='string')fail(400,'请填写文件夹名称。');
  const name=value.trim().normalize('NFC');
  if(!name || name.length>64 || /[\u0000-\u001f\u007f/\\]/.test(name) || ['.','..'].includes(name))fail(400,'请使用 1 至 64 个字符命名文件夹，名称不能包含斜杠。');
  return name;
}
function checkLocation(state,id,parentId,name){
  let parent=requireDocumentFolder(state,parentId);
  while(parent){
    if(parent.id===id)fail(409,'文件夹不能移入自身或它的子文件夹。');
    parent=requireDocumentFolder(state,parent.parentId);
  }
  const key=name.normalize('NFKC').toLowerCase();
  if(state.folders.some(f=>f.id!==id && f.parentId===parentId && f.name.normalize('NFKC').toLowerCase()===key))fail(409,'此位置已有同名文件夹。');
}
async function changeCatalog(env,change){
  for(let attempt=0;attempt<8;attempt++){
    const {value,revision}=await readDocumentCatalog(env);
    const updated=change(value);
    if(!updated)return value;
    try{await writeDocumentCatalog(env,value,revision);return value;}
    catch(error){if(error.status!==409)throw error;}
  }
  fail(409,'目录正在被修改，请刷新后重试。');
}
export async function documentFolderRoutes(request,env,suffix,readForm,reply){
  const method=request.method;
  if(suffix==='' && method==='GET')return reply({folders:(await readDocumentCatalog(env)).value.folders});
  if(suffix==='/move-document' && method==='POST'){
    const data=await readForm(request,['documentId','from','to']);
    if(!uuid.test(data.documentId)||!Object.hasOwn(data,'from')||!Object.hasOwn(data,'to'))fail(400,'请指定文档、原目录和目标目录。');
    const doc=(await readConnection(env,'workspace-doc-'+data.documentId)).value;
    if(!doc?.version || doc.deleted)fail(404,'文档不存在。');
    await changeCatalog(env,state=>{
      requireDocumentFolder(state,data.to);
      const entry=state.entries.find(e=>e.id===data.documentId);
      if(!entry)fail(404,'文档不存在。');
      const current=entry.folderId??null;
      if(current===data.to)return false;
      if(current!==data.from)fail(409,'这份文档已被移动，请刷新目录。');
      if(data.to===null)delete entry.folderId;else entry.folderId=data.to;
      return true;
    });
    return reply({ok:true});
  }
  if(suffix==='' && method==='POST'){
    const data=await readForm(request,['id','name','parentId']);
    if(!uuid.test(data.id))fail(400,'文件夹编号无效。');
    const name=folderName(data.name),parentId=data.parentId??null;
    const state=await changeCatalog(env,state=>{
      const exists=state.folders.find(f=>f.id===data.id);
      if(exists){
        if(exists.name===name && exists.parentId===parentId)return false;
        fail(409,'已有相同编号的文件夹，请重试。');
      }
      if(state.folders.length>=256)fail(422,'每个组织可创建 256 个文档文件夹。');
      checkLocation(state,data.id,parentId,name);
      state.folders.push({id:data.id,name,parentId,version:1});
      return true;
    });
    return reply({folders:state.folders},201);
  }
  const id=suffix.slice(1);
  if(!uuid.test(id) || !['PATCH','DELETE'].includes(method))fail(404,'文件夹操作不存在。');
  const data=await readForm(request,method==='DELETE'?['version']:['version','name','parentId']);
  const state=await changeCatalog(env,state=>{
    const folder=requireDocumentFolder(state,id);
    if(data.version!==folder.version)fail(409,'文件夹已被修改，请刷新目录。');
    if(method==='DELETE'){
      if(state.folders.some(f=>f.parentId===id) || state.entries.some(e=>e.folderId===id))fail(409,'只能删除空文件夹，请先移出其中的文档和子文件夹。');
      state.folders=state.folders.filter(f=>f.id!==id);
    }else{
      const name=Object.hasOwn(data,'name')?folderName(data.name):folder.name;
      const parentId=Object.hasOwn(data,'parentId')?data.parentId:folder.parentId;
      checkLocation(state,id,parentId,name);
      Object.assign(folder,{name,parentId,version:folder.version+1});
    }
    return true;
  });
  return reply({folders:state.folders});
}
