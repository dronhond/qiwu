import { parseRequestJSON } from './input.mjs';
import {readConnection,writeConnection,isConfigAdmin,SettingError} from './configuration.mjs';

const root='/api/drives';
const key='shared-drives';
const fields=['title','url','kind','accessCode','note'];
const maxDrives=100;
const maxBodyBytes=16384;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fail(status,message) {throw new SettingError(status,message);}
function reply(data,status=200) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization','X-Content-Type-Options':'nosniff'}});
}
async function form(request,allowed) {
  if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')fail(415,'请以 JSON 提交网盘信息。');
  if(Number(request.headers.get('Content-Length'))>maxBodyBytes)fail(413,'网盘信息过长。');
  const reader=request.body?.getReader();
  if(!reader)fail(400,'缺少网盘信息。');
  const bytes=new Uint8Array(maxBodyBytes);
  let length=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if(length+value.length>maxBodyBytes){
        void reader.cancel().catch(()=>{});
        fail(413,'网盘信息过长。');
      }
      bytes.set(value,length);length+=value.length;
    }
  }finally{reader.releaseLock();}
  let data;
  try{data=parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));}
  catch{fail(400,'网盘信息格式无效。');}
  if(!data || typeof data!=='object' || Array.isArray(data) || !Object.hasOwn(data,'revision') ||
     Object.keys(data).some(k=>!allowed.includes(k) && k!=='revision'))fail(400,'网盘字段或版本无效，请刷新后重试。');
  return data;
}
function field(value,limit,label) {
  if(typeof value!=='string'||value.length>limit||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))fail(400,label+'格式或长度无效。');
  return value.trim();
}
function driveEntry(data,previous) {
  const merged={kind:'folder',accessCode:'',note:'',...previous,...data};
  const title=field(merged.title,80,'名称');
  if(!title)fail(400,'请填写网盘入口名称。');
  if(!['file','folder'].includes(merged.kind))fail(400,'请选择文件或文件夹。');
  const source=field(merged.url,2048,'共享链接');
  let url;
  try{url=new URL(source);}catch{}
  if(!/^https:\/\/[^/]/i.test(source)||/[\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(merged.url)||!url?.hostname||url.protocol!=='https:'||url.username||url.password||url.href.length>2048)
    fail(400,'请填写完整的 HTTPS 共享链接，链接中不能包含登录账号或密码。');
  return {id:previous?.id??crypto.randomUUID(),title,url:url.href,kind:merged.kind,
    accessCode:field(merged.accessCode,64,'提取码'),note:field(merged.note,500,'备注')};
}

// The portal checks current organization membership and files access on every request.
// URLs are kept as references and are only opened by the member's browser.
export async function driveRoutes(request,env) {
  try{
    if(!request.headers.get('oai-authenticated-user-id')?.trim())fail(401,'请登录栖物。');
    const path=new URL(request.url).pathname,method=request.method;
    const id=path===root?null:path.slice(root.length+1);
    if(id!==null&&!uuid.test(id))fail(404,'网盘入口不存在。');
    const canManage=isConfigAdmin(request,env);
    if(method!=='GET' && !canManage)fail(403,'仅组织管理员可管理网盘入口。');
    const {value,revision}=await readConnection(env,key);
    const drives=value?.drives??[];
    if(method==='GET' && id===null)return reply({drives,revision,canManage});
    if(!(method==='POST'&&id===null || ['PATCH','DELETE'].includes(method)&&id!==null))fail(405,'不支持此网盘操作。');
    const data=await form(request,method==='DELETE'?[]:fields);
    if(data.revision!==revision)fail(409,'网盘列表已更新，请刷新后重新操作。');
    if(method==='POST'){
      if(drives.length>=maxDrives)fail(422,'每个组织最多保存 100 个网盘入口。');
      drives.push(driveEntry(data));
    }else{
      const index=drives.findIndex(item=>item.id===id);
      if(index===-1)fail(404,'网盘入口不存在。');
      if(method==='DELETE')drives.splice(index,1);
      else drives[index]=driveEntry(data,drives[index]);
    }
    const savedRevision=await writeConnection(env,key,{drives},revision);
    return reply({drives,revision:savedRevision,canManage},method==='POST'?201:200);
  }catch(error){
    if(error instanceof SettingError)return reply({error:error.message},error.status);
    return reply({error:'网盘列表暂时不可用，请稍后重试。'},503);
  }
}
