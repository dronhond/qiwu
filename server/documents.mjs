import { parseRequestJSON } from './input.mjs';
import { readConnection, writeConnection, isConfigAdmin, SettingError } from './configuration.mjs';

const endpoint = 'https://docs.qq.com/api/v6/doc/mcp';
const configurationName = 'tencent-documents';
const maxReadBytes = 3 * 1024 * 1024;
const noStore = {'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};
const reply = (value,status=200) => Response.json(value,{status,headers:noStore});

async function readTextLimited(body,maxBytes) {
  if(!body) return '';
  const reader=body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0, text='';
  try {
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.length;
      if(bytes>maxBytes){void reader.cancel().catch(()=>{});throw new SettingError(413,'内容超过本次可处理的大小。');}
      text+=decoder.decode(value,{stream:true});
    }
    return text+decoder.decode();
  } finally {reader.releaseLock();}
}

function remoteError(code) {
  if(Number(code)===400008)return new SettingError(422,'腾讯文档账号可用额度不足，请在腾讯文档检查账号额度。');
  if(Number(code)===400016)return new SettingError(422,'此处支持普通在线文档，请检查链接是否为文档正文。');
  if([401,403,400006,400007].includes(Number(code)))return new SettingError(422,'腾讯文档拒绝该操作，请检查个人 Token、文档权限和账号开放能力。');
  if([404,-32601].includes(Number(code)))return new SettingError(422,'此文档或操作暂不可用，请核对普通在线文档的链接与权限。');
  if(Number(code)===429)return new SettingError(429,'腾讯文档请求过于频繁，请稍后重试。');
  return new SettingError(502,'腾讯文档未确认操作，请重新读取文档后再试。');
}

async function withDocumentService(token, operation) {
  const headers = new Headers({'Authorization':token,'Content-Type':'application/json','Accept':'application/json, text/event-stream'});
  let serial=0;
  async function rpc(method,params,notification=false) {
    const id=notification?undefined:++serial;
    const r=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',method,params,id}),
      redirect:'error',signal:AbortSignal.timeout(18000)});
    if(!r.ok){await r.body?.cancel();throw remoteError(r.status);}
    if(notification){await r.body?.cancel();return;}
    const format=r.headers.get('content-type')||'';
    const stream=r.body?.getReader();
    if(!stream)throw remoteError(502);
    let total=0,buffer='';
    const decoder=new TextDecoder();
    function result(envelope) {
      if(envelope.error)throw remoteError(envelope.error.code);
      if(envelope.result==null)throw remoteError(502);
      return envelope.result;
    }
    try {
      for(;;){
        const {done,value}=await stream.read();
        if(!done){total+=value.length;if(total>maxReadBytes)throw new SettingError(413,'该文档超过在线阅读大小上限。');buffer+=decoder.decode(value,{stream:true});}
        else buffer+=decoder.decode();
        if(format.includes('text/event-stream')){
          // Wait for a complete SSE event; upstream can keep the connection open after its reply.
          const events=buffer.replace(/\r\n/g,'\n').split('\n\n');
          buffer=done?'':events.pop();
          for(const event of events){
            const data=event.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
            if(!data)continue;
            const envelope=JSON.parse(data);
            if(envelope.id===id)return result(envelope);
          }
        }else if(done){
          const envelope=JSON.parse(buffer);
          if(envelope.id!==id)throw remoteError(502);
          return result(envelope);
        }
        if(done)throw remoteError(502);
      }
    }finally{void stream.cancel().catch(()=>{});stream.releaseLock();if(method==='initialize'&&r.headers.has('mcp-session-id'))headers.set('Mcp-Session-Id',r.headers.get('mcp-session-id'));}
  }
  try {
    const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'qiwu-studio',version:'1.0'}});
    if(!init?.protocolVersion)throw remoteError(502);
    headers.set('MCP-Protocol-Version',init.protocolVersion);
    await rpc('notifications/initialized',{},true);
    return await operation(async(name,args)=>{
      const returned=await rpc('tools/call',{name,arguments:args});
      let value=returned.structuredContent;
      if(!value){const text=returned.content?.find(c=>c.type==='text')?.text;try{value=JSON.parse(text);}catch{throw remoteError(502);}}
      if(returned.isError || value.err_msg || value.code!=null && Number(value.code)!==0)throw remoteError(value.code);
      const data=value.data ?? value;
      if(data.err_msg)throw remoteError(data.code);
      return data;
    });
  } catch(e) {
    if(e instanceof SettingError)throw e;
    throw new SettingError(502,'腾讯文档服务未返回完整响应，请核对连接并刷新原文。');
  } finally {
    if(headers.has('Mcp-Session-Id')) {
      try{const end=await fetch(endpoint,{method:'DELETE',headers,redirect:'error',signal:AbortSignal.timeout(2500)});await end.body?.cancel();}catch{}
    }
  }
}

function documentURL(text) {
  let url;
  if(typeof text==='string' && /^https:\/\/docs\.qq\.com\//i.test(text) && !/[\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text)){
    try{url=new URL(text);}catch{}
  }
  const path=url?.pathname.match(/^\/doc\/([A-Za-z0-9_-]{2,160})\/?$/);
  if(url?.origin!=='https://docs.qq.com'||url.username||url.password||!path)throw new SettingError(400,'请填写 https://docs.qq.com/doc/ 开头的普通在线文档链接。');
  return {id:path[1],url:'https://docs.qq.com/doc/'+path[1]};
}
function safeSummary(request,env,items,revision) {
  return {canManage:isConfigAdmin(request,env),revision,documents:items.map(({id,title,url})=>({id,title,url}))};
}
async function form(request) {
  if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw new SettingError(415,'请提交 JSON 数据。');
  try{return parseRequestJSON(await readTextLimited(request.body,80*1024));}
  catch(e){if(e instanceof SettingError)throw e;}
  throw new SettingError(400,'输入格式无效，请重试。');
}
function validVersion(x) {
  return Number.isSafeInteger(x) && x>0;
}
function positionIndex(position) {
  const value=typeof position==='number'||typeof position==='string'&&/^\d+$/.test(position)?Number(position):NaN;
  if(!Number.isSafeInteger(value)||value<0)throw remoteError(502);
  return value;
}
function confirmedEdit(data){
  const version=Number(data.new_version);
  if(!validVersion(version))throw remoteError(502);
  return {ok:true,version};
}
export async function documentRoutes(request,env) {
  try {
    if(!request.headers.get('oai-authenticated-user-id')?.trim())throw new SettingError(401,'请登录栖物。');
    const url=new URL(request.url),method=request.method,path=url.pathname;
    if(method!=='GET'&&request.headers.get('origin')!==url.origin)throw new SettingError(403,'请从当前工作台操作。');
    if(path==='/api/docs/config'&&method!=='GET'&&!isConfigAdmin(request,env))throw new SettingError(403,'仅管理员可以管理文档连接。');
    const {value,revision}=await readConnection(env,configurationName);
    const items=value?.items||[];
    if(path==='/api/docs/config'&&method==='GET')return reply(safeSummary(request,env,items,revision));
    if(path==='/api/docs/config' && (method==='PUT'||method==='DELETE')){
      const body=await form(request);
      if(body.revision!==revision)throw new SettingError(409,'文档连接已被修改，请刷新后重试。');
      let next;
      if(method==='PUT'){
        const ref=documentURL(body.url);
        const title=typeof body.title==='string'?body.title.trim():'';
        const token=typeof body.token==='string'?body.token.trim():'';
        if(!title||title.length>96||!/^[\x21-\x7e]{1,4096}$/.test(token))throw new SettingError(400,'请填写文档名称和有效的腾讯文档个人 Token。');
        if(!items.some(x=>x.id===ref.id)&&items.length>=12)throw new SettingError(400,'当前工作台最多连接 12 份文档。');
        const state=await withDocumentService(token,call=>call('doc.get_last_operable_pos',{file_url:ref.url}));
        positionIndex(state.position);
        const record={...ref,title,token};
        next=items.some(x=>x.id===ref.id)?items.map(x=>x.id===ref.id?record:x):[...items,record];
      }else{
        if(!items.some(x=>x.id===body.id))throw new SettingError(404,'文档连接不存在。');
        next=items.filter(x=>x.id!==body.id);
      }
      const saved=await writeConnection(env,configurationName,{items:next},revision);
      return reply(safeSummary(request,env,next,saved));
    }
    const read=path==='/api/docs/read'&&method==='GET', edit=path==='/api/docs/edit'&&method==='POST';
    if(!read&&!edit)throw new SettingError(404,'文档接口不存在。');
    const body=edit?await form(request):{};
    const item=items.find(x=>x.id===(read?url.searchParams.get('id'):body.id));
    if(!item)throw new SettingError(404,'该文档尚未连接到栖物。');
    const args={file_url:item.url};
    if(read){
      const result=await withDocumentService(item.token,call=>call('doc.convert_to_html',args));
      if(typeof result.html!=='string')throw remoteError(502);
      return reply({html:result.html,version:Number(result.read_result?.version??result.version)||null});
    }
    if(!validVersion(body.version))throw new SettingError(409,'请重新读取文档以获取最新版本。');
    if(typeof body.text!=='string'||body.text.length>32000)throw new SettingError(400,'每次修改最多支持 32,000 个字符。');
    const conflict=()=>new SettingError(409,'文档有更新，请刷新原文后重新确认修改。');
    const version_info={base_version:body.version,is_latest:false};
    const result=await withDocumentService(item.token,async call=>{
      if(body.operation==='append'){
        if(!body.text.trim())throw new SettingError(400,'请填写要追加的内容。');
        const pos=await call('doc.get_last_operable_pos',args);
        if(Number(pos.version)!==body.version)throw conflict();
        return call('doc.insert_markdown',{...args,idx:positionIndex(pos.position),markdown:body.text,version_info});
      }
      if(body.operation!=='replace'||typeof body.oldText!=='string'||!body.oldText.trim()||body.oldText.length>12000)throw new SettingError(400,'请填写要替换的原文。');
      const found=await call('doc.find',{...args,text:body.oldText});
      if(Number(found.read_result?.version)!==body.version)throw conflict();
      const hits=found.text_and_locations;
      if(hits?.length!==1)throw new SettingError(409,hits?.length?'匹配到多处原文，请选择更长且唯一的文字。':'没有找到这段原文，请刷新后重试。');
      const range=hits[0].range;
      if(!Number.isSafeInteger(range?.begin)||!Number.isSafeInteger(range?.end)||range.begin<0||range.end<=range.begin)throw remoteError(502);
      return call('doc.replace_text',{...args,ranges:[range],text:body.text,version_info});
    });
    return reply(confirmedEdit(result));
  } catch(e){
    if(e instanceof SettingError)return reply({error:e.message},e.status);
    return reply({error:'文档服务暂时不可用，请稍后重试。'},503);
  }
}
