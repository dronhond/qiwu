import {readConnection,writeConnection,SettingError} from './configuration.mjs';
import {documentAccessMember} from './organization.mjs';
import {readDocumentCatalog} from './document-folders.mjs';
import {unpackDocumentText} from './workspace-documents.mjs';
import {readWordPackage,wordMaxSize} from './word-parts.mjs';
import {readDocxText} from './word-text.mjs';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pageSize=24, textPage=16000;
const bad=(status,message)=>{throw new SettingError(status,message);};
const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const hasOnly=(data,fields)=>object(data) && Object.keys(data).every(k=>fields.includes(k));
const json=(data,status=200,extra={})=>Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',...extra}});

async function jsonBody(request){
  if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')bad(415,'请使用 JSON。');
  const reader=request.body?.getReader();
  if(!reader)bad(400,'缺少请求正文。');
  const bytes=new Uint8Array(24*1024);
  let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if(size+value.length>bytes.length){void reader.cancel().catch(()=>{});bad(413,'请求内容过大。');}
      bytes.set(value,size);size+=value.length;
    }
  }finally{reader.releaseLock();}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)));}
  catch{bad(400,'JSON 格式无效。');}
}
function grantKey(accountId){
  if(!uuid.test(accountId))bad(403,'请登录栖物。');
  return 'doc-grants-'+accountId;
}
export async function listDocumentGrants(env,accountId){
  return (await readConnection(env,grantKey(accountId))).value??[];
}
export async function getDocumentGrant(env,accountId,grantId){
  return (await listDocumentGrants(env,accountId)).find(g=>g.id===grantId)??null;
}
async function changeGrants(env,accountId,update){
  const key=grantKey(accountId);
  for(let i=0;i<4;i++){
    const {value,revision}=await readConnection(env,key);
    const grants=value??[];
    if(!update(grants))return;
    try{await writeConnection(env,key,grants,revision);return;}
    catch(error){if(error.status!==409)throw error;}
  }
  bad(409,'授权已变化，请刷新后重试。');
}
export async function createDocumentGrant(env,accountId,data,grantId=crypto.randomUUID()){
  if(!hasOnly(data,['label','documentIds','folderIds'])||!uuid.test(grantId))bad(400,'授权信息无效。');
  const {documentIds,folderIds}=data,label=typeof data.label==='string'?data.label.trim():'';
  if(typeof label!=='string'||!label||label.length>100||/[\u0000-\u001f\u007f]/.test(label))bad(400,'请输入 1 至 100 字的授权名称。');
  for(const ids of [documentIds,folderIds]){
    if(!Array.isArray(ids)||ids.length>100||ids.some(id=>typeof id!=='string'||!uuid.test(id))||new Set(ids).size!==ids.length)bad(400,'授权选择无效。');
  }
  if(documentIds.length+folderIds.length<1 || documentIds.length+folderIds.length>100)bad(400,'请选择 1 至 100 份文档或文件夹。');
  const {value:catalog}=await readDocumentCatalog(env);
  if(documentIds.some(id=>!catalog.entries.some(e=>e.id===id))||folderIds.some(id=>!catalog.folders.some(f=>f.id===id)))bad(404,'选择的文档或文件夹已不存在。');
  let grant={id:grantId,label,documentIds,folderIds,createdAt:new Date().toISOString()};
  await changeGrants(env,accountId,grants=>{
    const existing=grants.find(g=>g.id===grantId);
    if(existing){
      if(existing.label!==label || JSON.stringify(existing.documentIds)!==JSON.stringify(documentIds) || JSON.stringify(existing.folderIds)!==JSON.stringify(folderIds))bad(409,'授权编号已被使用。');
      grant=existing;return false;
    }
    if(grants.length>=12)bad(422,'此组织最多保留 12 项授权，请先撤销不用的授权。');
    grants.push(grant);return true;
  });
  return grant;
}
export async function revokeDocumentGrant(env,accountId,id){
  if(!uuid.test(id))bad(400,'授权编号无效。');
  await changeGrants(env,accountId,grants=>{
    const at=grants.findIndex(g=>g.id===id);
    if(at<0)return false;
    grants.splice(at,1);return true;
  });
}
function visibleEntries(catalog,grant){
  const documents=new Set(grant.documentIds),folders=new Set(grant.folderIds);
  const parents=new Map(catalog.folders.map(f=>[f.id,f.parentId]));
  function sharedFolder(id){
    for(let i=0;i<parents.size && parents.has(id);i++){
      if(folders.has(id))return true;
      id=parents.get(id);
    }
    return false;
  }
  return catalog.entries.filter(e=>documents.has(e.id)||sharedFolder(e.folderId));
}
async function page(env,entries,cursor){
  if(!Number.isSafeInteger(cursor)||cursor<0)bad(400,'分页位置无效。');
  const slice=entries.slice(cursor,cursor+pageSize);
  const documents=await Promise.all(slice.map(async e=>{
    const {value:doc}=await readConnection(env,'workspace-doc-'+e.id);
    return doc?.version && !doc.deleted?{id:e.id,title:doc.title,format:doc.format,version:doc.version,updatedAt:doc.updatedAt,folderId:e.folderId??null}:null;
  }));
  return {documents:documents.filter(Boolean),nextCursor:cursor+pageSize<entries.length?cursor+pageSize:null};
}
export async function documentAccessRoutes(request,env){
  try{
    const owner=request.headers.get('oai-authenticated-user-id');
    if(!owner)bad(401,'请登录栖物。');
    const url=new URL(request.url),path=url.pathname.slice('/api/doc-access'.length);
    if(path==='' && request.method==='GET')return json({grants:await listDocumentGrants(env,owner)});
    if(path==='' && request.method==='POST')return json({grant:await createDocumentGrant(env,owner,await jsonBody(request))},201);
    if(path==='/options' && request.method==='GET'){
      const {value:catalog}=await readDocumentCatalog(env);
      return json({...await page(env,[...catalog.entries].reverse(),Number(url.searchParams.get('cursor')??0)),folders:catalog.folders});
    }
    if(path.startsWith('/') && request.method==='DELETE'){
      await revokeDocumentGrant(env,owner,path.slice(1));return json({ok:true});
    }
    bad(404,'授权操作不存在。');
  }catch(error){return json({error:error instanceof SettingError?error.message:'授权服务暂时不可用。'},error.status||503);}
}

const annotations={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const intSchema={type:'integer',minimum:0};
const tools=[
  {name:'search',description:'Search the titles of currently authorized Qiwu documents. Use an empty query to list them. If nextCursor is present, call again with that cursor to search further.',
    inputSchema:{type:'object',properties:{query:{type:'string',maxLength:200},cursor:intSchema},required:['query'],additionalProperties:false},annotations},
  {name:'fetch',description:'Read the latest saved text, Markdown or Word main-body text for an authorized document by ID. Continue long documents using nextOffset and the same version.',
    inputSchema:{type:'object',properties:{id:{type:'string'},offset:intSchema,version:{type:'integer',minimum:1}},required:['id'],additionalProperties:false},annotations}
];
const versions=['2026-07-28','2025-11-25','2025-06-18','2025-03-26'];
const serverInfo={name:'qiwu-documents',version:'1.0.0'};
function documentUrl(request,env,id){
  const url=new URL(env.QIWU_COOKIE_PATH||'/',request.url);
  url.searchParams.set('document',id);url.hash='documents';
  return url.href;
}
async function callTool(request,env,grant,name,args){
  const {value:catalog}=await readDocumentCatalog(env);
  const entries=visibleEntries(catalog,grant);
  if(name==='search'){
    if(!hasOnly(args,['query','cursor'])||typeof args.query!=='string'||args.query.length>200)bad(400,'标题查询无效。');
    const items=await page(env,entries.reverse(),args.cursor??0);
    const query=args.query.trim().normalize('NFKC').toLowerCase();
    const results=items.documents.filter(d=>d.title.normalize('NFKC').toLowerCase().includes(query)).map(d=>({
      id:d.id,title:d.title,url:documentUrl(request,env,d.id),format:d.format,version:d.version,updatedAt:d.updatedAt
    }));
    return {results,nextCursor:items.nextCursor};
  }
  if(!hasOnly(args,['id','offset','version'])||typeof args.id!=='string'||!uuid.test(args.id))bad(400,'文档编号无效。');
  const offset=args.offset??0;
  if(!Number.isSafeInteger(offset)||offset<0||(offset>0||args.version!==undefined)&&(!Number.isSafeInteger(args.version)||args.version<1))bad(400,'续读需要提供当前版本及有效位置。');
  if(!entries.some(e=>e.id===args.id))bad(404,'文档不可用或不在授权范围内。');
  const {value:doc}=await readConnection(env,'workspace-doc-'+args.id);
  if(!doc?.version||doc.deleted)bad(404,'文档不可用或不在授权范围内。');
  if(args.version!==undefined && doc.version!==args.version)bad(409,'版本已更新，请从头读取最新版。');
  let text;
  if(doc.format==='docx'){
    if(!doc.package || doc.package.size>wordMaxSize)bad(422,'Word 正文不可用。');
    const response=await readWordPackage(env,doc.id,doc.package,'authorized-document');
    text=await readDocxText(new Uint8Array(await response.arrayBuffer()));
    // Reading an image-heavy package can overlap a move, deletion or new save.
    const [current,latest]=await Promise.all([readDocumentCatalog(env),readConnection(env,'workspace-doc-'+doc.id)]);
    if(!visibleEntries(current.value,grant).some(e=>e.id===doc.id)||latest.value?.deleted||!latest.value)bad(404,'文档不可用或不在授权范围内。');
    if(latest.value.version!==doc.version)bad(409,'版本已更新，请从头读取最新版。');
  }else text=await unpackDocumentText(doc.body);
  if(offset>text.length || offset && /[\uDC00-\uDFFF]/.test(text.charAt(offset)))bad(400,'续读位置无效。');
  let end=Math.min(text.length,offset+textPage);
  if(end<text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end)))end--;
  return {id:doc.id,title:doc.title,url:documentUrl(request,env,doc.id),text:text.slice(offset,end),
    version:doc.version,format:doc.format,updatedAt:doc.updatedAt,nextOffset:end<text.length?end:null};
}
export async function documentMcpRoute(request,env,identity,resourceMetadataUrl){
  const origin=request.headers.get('Origin');
  if(origin && origin!=='https://chatgpt.com' && origin!==new URL(request.url).origin)return json({error:'请求来源无效。'},403);
  const denied=()=>json({error:'栖物文档需要有效授权。'},401,{
    'WWW-Authenticate':'Bearer resource_metadata="'+resourceMetadataUrl+'", scope="documents.read"'
  });
  let id=null;
  const rpcError=(code,message,status=200,data)=>json({jsonrpc:'2.0',id,error:{code,message,...(data&&{data})}},status);
  try{
    if(!identity)return denied();
    const member=await documentAccessMember(env,identity.accountId,identity.organizationId);
    if(!member || !member.epoch || member.epoch!==identity.epoch)return denied();
    const scoped={...env,QIWU_ORG_ID:member.orgId,QIWU_LEGACY_ORG:member.legacy};
    const grant=await getDocumentGrant(scoped,member.id,identity.grantId);
    if(!grant)return denied();
    if(request.method!=='POST')return json({error:'请使用 POST。'},405,{Allow:'POST'});
    let body;
    try{body=await jsonBody(request);}catch(e){return rpcError(-32700,e.message,e.status);}
    if(!object(body)||body.jsonrpc!=='2.0'||typeof body.method!=='string'||
      (body.id!==undefined && typeof body.id!=='string' && !Number.isSafeInteger(body.id)))return rpcError(-32600,'Invalid request',400);
    id=body.id??null;
    if(id===null){
      if(!body.method.startsWith('notifications/'))return rpcError(-32600,'Missing request id',400);
      return new Response(null,{status:202,headers:{'Cache-Control':'no-store'}});
    }
    const params=body.params??{};
    if(!object(params))return rpcError(-32602,'Invalid parameters');
    const header=request.headers.get('MCP-Protocol-Version');
    const declared=params._meta?.['io.modelcontextprotocol/protocolVersion'];
    if((header && !versions.includes(header)) || (declared && !versions.includes(declared)))return rpcError(-32022,'Unsupported protocol version',400,{supported:versions,requested:declared||header});
    if((header && declared && header!==declared) ||
      (request.headers.has('MCP-Method') && request.headers.get('MCP-Method')!==body.method) ||
      (request.headers.has('MCP-Name') && request.headers.get('MCP-Name')!==params.name))return rpcError(-32600,'MCP envelope mismatch',400);
    const modern=declared===versions[0]||header===versions[0];
    const complete=modern?{resultType:'complete'}:{};
    const ok=result=>json({jsonrpc:'2.0',id,result});
    switch(body.method){
      case 'initialize':
        return ok({protocolVersion:versions.slice(1).includes(params.protocolVersion)?params.protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo});
      case 'server/discover':
        return ok({resultType:'complete',supportedVersions:versions,capabilities:{tools:{}},_meta:{'io.modelcontextprotocol/serverInfo':serverInfo},ttlMs:0,cacheScope:'private'});
      case 'ping':return ok(complete);
      case 'tools/list':return ok({...complete,tools,...(modern&&{ttlMs:0,cacheScope:'private'})});
      case 'tools/call':{
        if(!tools.some(t=>t.name===params.name))return rpcError(-32602,'Unknown tool');
        try{
          const result=await callTool(request,scoped,grant,params.name,params.arguments);
          if(params.name==='fetch' && result.format==='docx'){
            const [currentMember,currentGrant]=await Promise.all([documentAccessMember(env,identity.accountId,identity.organizationId),getDocumentGrant(scoped,member.id,grant.id)]);
            if(currentMember?.epoch!==identity.epoch || !currentGrant)return denied();
          }
          return ok({...complete,content:[{type:'text',text:JSON.stringify(result)}]});
        }catch(error){
          if(!(error instanceof SettingError))throw error;
          return ok({...complete,isError:true,content:[{type:'text',text:error.message}]});
        }
      }
      default:return rpcError(-32601,'Method not found');
    }
  }catch{return rpcError(-32603,'文档服务暂时不可用。',503);}
}
