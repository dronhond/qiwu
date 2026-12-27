import {connectionOrg,readConnection,writeConnection,discardConnections,SettingError} from './configuration.mjs';
import {readDocumentCatalog} from './document-folders.mjs';
import {getGroup} from './organization.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const leaseMs=40_000,renewAfter=15_000;
const encoder=new TextEncoder();
const roomKey=id=>'doc-room-'+id;
const pageKey=id=>'doc-notes-'+id;
const fail=(status,message)=>{throw new SettingError(status,message);};
const missing=()=>fail(404,'文档不存在。');
const busy=()=>fail(409,'多人正在更新批注，请重试。');
const canResolve=(room,thread,actor,admin)=>admin||room.owner===actor||thread.messages[0].authorId===actor;

function fields(data,allowed) {
  if(!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).some(key=>!allowed.includes(key)))
    fail(400,'批注字段无效。');
}
function identifier(value) {
  if(typeof value!=='string'||!uuid.test(value))fail(400,'批注或页面编号无效。');
}
function validText(value,limit) {
  return typeof value==='string' && value.length<=limit && value.isWellFormed() &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}
function validate(data) {
  identifier(data.tabId);
  const common=['action','tabId'];
  switch(data.action){
    case 'leave':fields(data,common);return;
    case 'sync':
      fields(data,[...common,'since']);
      if(data.since!==undefined && (typeof data.since!=='string'||data.since.length>64))fail(400,'批注版本无效。');
      return;
    case 'resolve':
      fields(data,[...common,'threadId','resolved']);
      identifier(data.threadId);
      if(typeof data.resolved!=='boolean')fail(400,'请选择要更新的批注状态。');
      return;
    case 'create':case 'reply':
      fields(data,[...common,'id','text',data.action==='create'?'anchor':'threadId']);
      identifier(data.id);
      if(!validText(data.text,1000)||!data.text.trim())fail(400,'请填写 1 至 1000 字的批注。');
      data.text=data.text.trim();
      if(data.action==='reply'){identifier(data.threadId);return;}
      if(data.anchor==null){data.anchor=null;return;}
      fields(data.anchor,['quote','prefix','suffix','start','version']);
      const {quote,prefix,suffix,start,version}=data.anchor;
      if(!validText(quote,500)||!quote.trim()||!validText(prefix,40)||!validText(suffix,40)||
        !Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(version)||version<1)
        fail(400,'请重新选取不超过 500 字的正文。');
      data.anchor={quote,prefix,suffix,start,version};
      return;
    default:fail(400,'不支持此批注操作。');
  }
}

async function published(env,id) {
  const {value:doc}=await readConnection(env,'workspace-doc-'+id);
  if(!doc?.version||doc.deleted)missing();
  if(doc.catalogPending && !(await readDocumentCatalog(env)).value.entries.some(entry=>entry.id===id))missing();
  return doc;
}

// The room is a small, organization-scoped index. Its CAS also fences writes
// racing document deletion. Mark it before committing the document tombstone:
// if deletion is interrupted, subsequent calls verify the underlying document.
export async function retireDocumentRoom(env,id,deleted) {
  const key=roomKey(id);
  for(let i=0;i<16;i++){
    const {value:room,revision}=await readConnection(env,key);
    if(room?.deleted || (!deleted && room?.closing))return;
    const next=deleted?{deleted:true}:{...room,closing:true};
    try{await writeConnection(env,key,next,revision);}
    catch(error){if(error.status===409)continue;throw error;}
    if(deleted)await discardPages(env,room?.pages||[]);
    return;
  }
  busy();
}

// Expiring one tab must not take the same reader's other tabs offline.
// Only renew when necessary, so frequent syncs usually require no writes.
function updatePresence(room,actor,env,data,previouslyOpen) {
  const now=Date.now(),leaving=data.action==='leave';
  const old=room.tabs;
  const tabs=old.filter(row=>row.until>now && !(leaving&&row.id===actor&&row.tab===data.tabId));
  const match=tabs.find(row=>row.id===actor&&row.tab===data.tabId);
  let changed=old.length!==tabs.length;
  // A newer leave may have removed this tab while its heartbeat was in flight.
  // A CAS retry must not bring a previously registered reader back online.
  if(!leaving && (match?match.until<=now+leaseMs-renewAfter:!previouslyOpen)){
    const row={id:actor,displayName:env.QIWU_ACTOR_NAME||'组织成员',role:env.QIWU_ACTOR_POSITION||'',
      tab:data.tabId,until:now+leaseMs};
    if(match)Object.assign(match,row);
    else{
      const own=tabs.filter(item=>item.id===actor);
      if(own.length>=8){
        const oldest=own.reduce((a,b)=>a.until<b.until?a:b);
        tabs.splice(tabs.indexOf(oldest),1);
      }
      if(tabs.length>=96)fail(429,'同时打开这份文档的页面过多，请稍后重试。');
      tabs.push(row);
    }
    changed=true;
  }
  room.tabs=tabs;
  return changed;
}
async function visibleReaders(env,room,actor) {
  const readers=new Map();
  for(const {id,displayName,role} of room.tabs)readers.set(id,{id,displayName,role});
  if(readers.size>1){
    const team=await getGroup(env,connectionOrg(env));
    const allowed=new Set(team?.members.filter(m=>m.status==='active'&&(m.isAdmin||m.permissions.includes('documents'))).map(m=>m.id));
    for(const id of readers.keys())if(id!==actor&&!allowed.has(id))readers.delete(id);
  }
  return [...readers.values()];
}

// Messages are append-only. Only the final page changes on a reply, and
// resolving a thread changes just the index. Publish a new page by CAS so
// simultaneous writers cannot overwrite each other or duplicate a retry.
async function discardPages(env,pages) {
  // A cleanup failure must not turn a committed comment into a failed send.
  try{await discardConnections(env,pages.map(pageKey));}
  catch{console.warn('Unable to remove an unreferenced document comment page.');}
}
async function stagePage(env,room,last,message) {
  const page=[...last,message],next=crypto.randomUUID();
  let previous=null;
  if(last.length && encoder.encode(JSON.stringify(page)).length<=60*1024)previous=room.pages.pop();
  if(room.pages.length>=16)fail(422,'这份文档的批注容量已满。');
  await writeConnection(env,pageKey(next),previous?page:[message],null);
  room.pages.push(next);
  return {previous,next};
}
function threadsFor(room,pages,actor,admin) {
  const threads=new Map(),resolved=new Set(room.resolved);
  for(const page of pages)for(const {threadId,anchor,...message} of page){
    if(anchor!==undefined){
      const thread={id:message.id,anchor,resolved:resolved.has(message.id),messages:[message]};
      thread.canResolve=canResolve(room,thread,actor,admin);
      threads.set(message.id,thread);
    }else threads.get(threadId).messages.push(message);
  }
  return [...threads.values()];
}
function change(room,threads,actor,admin,env,data) {
  const target=threads.find(thread=>thread.id===data.threadId);
  if(data.action==='resolve'){
    if(!target)fail(404,'找不到这条批注。');
    if(!target.canResolve)fail(403,'仅批注发起人、文档创建者或组织管理员可以处理此批注。');
    if(target.resolved===data.resolved)return null;
    target.resolved=data.resolved;
    room.resolved=threads.filter(thread=>thread.resolved).map(thread=>thread.id);
    return {changed:true};
  }
  const create=data.action==='create';
  for(const thread of threads){
    const same=thread.messages.find(message=>message.id===data.id);
    if(!same)continue;
    if(same.authorId===actor&&same.text===data.text &&
      (create ? thread.id===data.id && JSON.stringify(thread.anchor)===JSON.stringify(data.anchor)
              : thread.id===data.threadId && thread.id!==data.id))return null;
    fail(409,'批注编号已使用，请重试。');
  }
  const message={id:data.id,authorId:actor,authorName:env.QIWU_ACTOR_NAME||'组织成员',
    text:data.text,createdAt:new Date().toISOString()};
  if(create){
    if(threads.length>=256)fail(422,'这份文档的批注数量已满。');
    threads.push({id:data.id,anchor:data.anchor,resolved:false,messages:[message],canResolve:true});
    return {message:{...message,anchor:data.anchor}};
  }
  if(!target)fail(404,'找不到这条批注。');
  if(target.resolved)fail(409,'此批注已解决，请重新打开后回复。');
  target.messages.push(message);
  return {message:{...message,threadId:data.threadId}};
}

export async function documentCollaboration(env,id,actor,admin,data) {
  validate(data);
  const key=roomKey(id),mutating=!['sync','leave'].includes(data.action);
  let previouslyOpen=false;
  for(let attempt=0;attempt<16;attempt++){
    const {value,revision}=await readConnection(env,key);
    if(value?.deleted)missing();
    let room=value;
    if(!room?.owner || room.closing){
      const doc=await published(env,id);
      if(!room?.owner)room={owner:doc.createdBy,revision:'0',tabs:[],pages:[],resolved:[],closing:!!room?.closing};
    }
    const wasOpen=room.tabs.some(row=>row.id===actor&&row.tab===data.tabId);
    const presenceChanged=updatePresence(room,actor,env,data,previouslyOpen);
    previouslyOpen||=wasOpen;
    let threads,update,staged;
    if(mutating || (data.action==='sync' && data.since!==room.revision)){
      const pages=await Promise.all(room.pages.map(async page=>(await readConnection(env,pageKey(page))).value));
      if(pages.some(page=>!page)){
        // A writer can replace the last page while this reader is loading it.
        if((await readConnection(env,key)).revision!==revision)continue;
        fail(503,'暂时无法读取文档批注，请稍后重试。');
      }
      threads=threadsFor(room,pages,actor,admin);
      if(mutating)update=change(room,threads,actor,admin,env,data);
      if(update?.message)staged=await stagePage(env,room,pages.at(-1)||[],update.message);
      if(update)room.revision=crypto.randomUUID();
    }
    if(presenceChanged||update){
      try{await writeConnection(env,key,room,revision);}
      catch(error){
        // A lost acknowledgement may already have committed this page. Only
        // discard a staged page after a definitive precondition failure.
        if(error.status!==409)throw error;
        if(staged)await discardPages(env,[staged.next]);
        continue;
      }
      if(staged?.previous)await discardPages(env,[staged.previous]);
    }
    if(data.action==='leave')return {ok:true};
    return {revision:room.revision,viewers:await visibleReaders(env,room,actor),threads};
  }
  busy();
}
