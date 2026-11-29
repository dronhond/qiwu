import {connectionOrg, readConnection, writeConnection, SettingError} from './configuration.mjs';
import {jsonBody, ApiError} from './storage.mjs';
import {getGroup, activeOrganizationMembers} from './organization.mjs';

const base = '/api/chat';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const catalog = 'chat-catalog';
const catalogPage = 24;
const messagePage = 8;
const maxAttempts = 16;
const encoder = new TextEncoder();

function fail(status, message) { throw new SettingError(status,message); }
function reply(value, status = 200) {
  return Response.json(value,{status,headers:{'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization'}});
}
async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes),b => b.toString(16).padStart(2,'0')).join('').slice(0,40);
}
function number(raw, fallback, min, max) {
  if (raw === null) return fallback;
  if (!/^\d{1,12}$/.test(raw) || Number(raw)<min || Number(raw)>max) fail(400,'聊天分页参数无效。');
  return Number(raw);
}
function fields(data, allowed) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !allowed.includes(key))) fail(400,'聊天请求字段无效。');
}
function label(value, max, title, multiline = false) {
  const forbidden = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (typeof value !== 'string' || !value.trim() || value.length>max || forbidden.test(value) || /[\uD800-\uDFFF]/u.test(value)) fail(400,title+'为空、过长或包含无效字符。');
  return value.trim();
}
function requireUuid(id) {
  if (typeof id !== 'string' || !uuid.test(id)) fail(400,'请求编号无效。');
}
function publicRoom(room, actor) {
  const last = room.tail.at(-1);
  const lastMessage = last ? {...last,text:Array.from(last.text).slice(0,100).join('')} : null;
  const {id,type,memberIds,createdAt} = room;
  const name = type === 'group' ? room.name : room.peerNames[memberIds.find(id => id!==actor)];
  return {id,type,name,memberIds,createdAt,updatedAt:lastMessage?.createdAt || createdAt,lastMessage};
}
async function roomRecord(env,id,actor) {
  const record = await readConnection(env,'chat-room-'+id);
  if (!record.value?.memberIds.includes(actor)) fail(404,'会话不存在或你未加入该会话。');
  return record;
}

// The latest page lives in the CAS-protected head. A full page is immutable:
// concurrent writers archive the same bytes before competing to advance the head.
async function appendPage(env,prefix,head,size,item) {
  if (head.tail.length<size) return [...head.tail,item];
  const key = prefix+'-'+(head.count/size-1);
  try { await writeConnection(env,key,head.tail,null); }
  catch (error) {
    if (error.status!==409) throw error;
    const {value} = await readConnection(env,key);
    if (JSON.stringify(value)!==JSON.stringify(head.tail)) fail(503,'聊天历史暂时无法验证。');
  }
  return [item];
}
async function pageAt(env,prefix,head,size,sequence) {
  if (sequence>head.count-head.tail.length) return head.tail;
  const page = await readConnection(env,prefix+'-'+Math.floor((sequence-1)/size));
  if (!Array.isArray(page.value) || page.value.length!==size) fail(503,'聊天历史暂时无法读取。');
  return page.value;
}
async function catalogRecord(env) {
  const record = await readConnection(env,catalog);
  return {value:record.value || {count:0,tail:[]},revision:record.revision};
}
async function indexRoom(env,room) {
  for (let retry=0; retry<maxAttempts; retry++) {
    const {value:head,revision} = await catalogRecord(env);
    // The room remembers where creation began, including after a lost reply.
    for (let seq=head.count; seq>room.indexStart;) {
      const page = await pageAt(env,catalog,head,catalogPage,seq);
      if (page.some(entry=>entry.id===room.id)) return;
      seq -= page.length;
    }
    const entry = {id:room.id,memberIds:room.memberIds};
    const tail = await appendPage(env,catalog,head,catalogPage,entry);
    try { await writeConnection(env,catalog,{count:head.count+1,tail},revision); return; }
    catch (error) { if (error.status!==409) throw error; }
  }
  fail(409,'多位成员正在创建会话，请重试。');
}

async function createRoom(request,env,group,actor) {
  const data = await jsonBody(request,16*1024);
  const activeIds = new Set(group.members.filter(m=>m.status==='active').map(m=>m.id));
  let memberIds, name='', id;
  if (data?.type==='direct') {
    fields(data,['type','peerId']);
    if (data.peerId===actor || !activeIds.has(data.peerId)) fail(400,'请选择本组织内另一位活跃成员。');
    memberIds = [actor,data.peerId].sort();
    id = await hash([group.id,'direct',memberIds]);
  } else if (data?.type==='group') {
    if (!group.members.find(m=>m.id===actor)?.isAdmin) fail(403,'仅组织管理员可创建工作群。');
    fields(data,['type','requestId','name','memberIds']);
    requireUuid(data.requestId);
    name = label(data.name,60,'群名称');
    if (!Array.isArray(data.memberIds) || data.memberIds.length>32 || data.memberIds.some(id=>!activeIds.has(id))) fail(400,'请选择本组织内的活跃群成员，最多 32 人。');
    memberIds = [...new Set([actor,...data.memberIds])].sort();
    if (memberIds.length<2 || memberIds.length>32) fail(400,'每个工作群须包含 2 至 32 位成员。');
    id = await hash([group.id,'group',actor,data.requestId]);
  } else fail(400,'请选择私聊或工作群。');
  const key = 'chat-room-'+id;
  let record = await readConnection(env,key);
  if (!record.value) {
    const start = await catalogRecord(env);
    const peers = data.type==='direct' ? await activeOrganizationMembers(env,group.id,memberIds) : [];
    if (data.type==='direct' && peers.length!==2) fail(409,'成员状态已变化，请刷新后重试。');
    const room = {id,type:data.type,name,memberIds,peerNames:Object.fromEntries(peers.map(p=>[p.id,p.displayName])),
      createdAt:new Date().toISOString(),indexStart:start.value.count,indexed:false,count:0,tail:[]};
    try { record={value:room,revision:await writeConnection(env,key,room,null)}; }
    catch (error) {
      if (error.status!==409) throw error;
      record=await readConnection(env,key);
    }
  }
  let room=record.value;
  if (!room || room.name!==name || room.type!==data.type || JSON.stringify(room.memberIds)!==JSON.stringify(memberIds)) fail(409,'该请求编号已用于创建其他会话。');
  if (!room.indexed) {
    await indexRoom(env,room);
    try { await writeConnection(env,key,{...room,indexed:true},record.revision); }
    catch (error) {
      if (error.status!==409) throw error;
      room=(await roomRecord(env,id,actor)).value;
      if (!room.indexed) fail(409,'会话正在创建，请重试。');
    }
  }
  return reply({conversation:publicRoom(room,actor)},201);
}

async function rooms(env,actor,params) {
  const {value:head} = await catalogRecord(env);
  const limit=number(params.get('limit'),20,1,40);
  let cursor=number(params.get('cursor'),head.count,1,head.count);
  const ids=[];
  // A page may be empty for a member of a large organization. Return a cursor
  // in that case too, bounding the storage reads made by any one request.
  for (let p=0; cursor && ids.length<limit && p<8; p++) {
    const page=await pageAt(env,catalog,head,catalogPage,cursor);
    for (let i=(cursor-1)%catalogPage; i>=0 && ids.length<limit; i--) {
      if (page[i].memberIds.includes(actor)) ids.push(page[i].id);
      cursor--;
    }
  }
  const conversations=await Promise.all(ids.map(async id=>publicRoom((await roomRecord(env,id,actor)).value,actor)));
  return reply({conversations,nextCursor:cursor?String(cursor):null});
}
async function members(env,group,params) {
  const active=group.members.filter(m=>m.status==='active');
  const offset=number(params.get('cursor'),0,0,active.length);
  const limit=number(params.get('limit'),50,1,100);
  const selected=active.slice(offset,offset+limit).map(m=>m.id);
  return reply({members:await activeOrganizationMembers(env,group.id,selected),nextCursor:offset+limit<active.length?String(offset+limit):null});
}
async function messages(env,room,params) {
  const limit=number(params.get('limit'),30,1,100);
  if (params.has('before') && params.has('after')) fail(400,'请选择一个翻页方向。');
  const after=number(params.get('after'),null,0,room.count);
  const before=number(params.get('before'),room.count+1,1,room.count+1);
  const start=after===null ? Math.max(1,before-limit) : after+1;
  const end=after===null ? before-1 : Math.min(room.count,after+limit);
  const result=[];
  for (let seq=start;seq<=end;) {
    const page=await pageAt(env,'chat-msg-'+room.id,room,messagePage,seq);
    const offset=(seq-1)%messagePage;
    const slice=page.slice(offset,offset+end-seq+1);
    result.push(...slice);
    seq+=slice.length;
  }
  return reply({messages:result,hasMore:after===null ? start>1 : end<room.count});
}

async function send(request,env,room,actor,actorName) {
  const data=await jsonBody(request,16*1024);
  fields(data,['requestId','text']);
  requireUuid(data.requestId);
  const text=label(data.text,2000,'消息',true);
  const id=await hash([room.value.id,actor,data.requestId]);
  const receiptKey='chat-send-'+id, key='chat-room-'+room.value.id, prefix='chat-msg-'+room.value.id;
  const fingerprint=await hash(text);
  // A receipt reserves a candidate sequence. It advances only when another
  // message permanently occupies that slot. A lost write reply is therefore
  // recoverable in one page lookup, even years after the original send.
  for (let retry=0; retry<maxAttempts; retry++) {
    const receipt=await readConnection(env,receiptKey);
    if (receipt.value && receipt.value.fingerprint!==fingerprint) fail(409,'该请求编号已用于另一条消息。');
    const head=room.value;
    let sequence=receipt.value?.sequence;
    if (sequence && sequence<=head.count) {
      const page=await pageAt(env,prefix,head,messagePage,sequence);
      const saved=page[(sequence-1)%messagePage];
      if (saved.id===id) return reply({message:saved});
    }
    if (sequence>head.count+1) { room=await roomRecord(env,head.id,actor); continue; }
    if (sequence!==head.count+1) {
      sequence=head.count+1;
      try { await writeConnection(env,receiptKey,{sequence,fingerprint},receipt.revision); }
      catch (error) {
        if (error.status!==409) throw error;
        room=await roomRecord(env,head.id,actor);
        continue;
      }
    }
    const message={id,sequence,senderId:actor,senderName:actorName,text,createdAt:new Date().toISOString()};
    const tail=await appendPage(env,prefix,head,messagePage,message);
    try { await writeConnection(env,key,{...head,tail,count:sequence},room.revision); return reply({message},201); }
    catch (error) { if (error.status!==409) throw error; }
    room=await roomRecord(env,head.id,actor);
  }
  fail(409,'此会话同时收到多条消息，请重试发送。');
}

export async function chatRoutes(request,env) {
  try {
    const actor=request.headers.get('oai-authenticated-user-id');
    if (!actor) fail(401,'请先登录工作台。');
    const group=await getGroup(env,connectionOrg(env));
    if (!group?.members.some(m=>m.id===actor && m.status==='active')) fail(403,'请先加入当前组织。');
    const {pathname,searchParams,origin}=new URL(request.url);
    if (request.method!=='GET' && request.headers.get('origin')!==origin) fail(403,'请从当前工作台操作。');
    if (pathname===base+'/members' && request.method==='GET') return await members(env,group,searchParams);
    if (pathname===base+'/conversations') {
      if (request.method==='GET') return await rooms(env,actor,searchParams);
      if (request.method==='POST') return await createRoom(request,env,group,actor);
      fail(405,'不支持该聊天请求方法。');
    }
    const match=/^\/api\/chat\/conversations\/([a-f0-9]{40})\/messages$/.exec(pathname);
    if (!match) fail(404,'聊天接口不存在。');
    const room=await roomRecord(env,match[1],actor);
    if (request.method==='GET') return await messages(env,room.value,searchParams);
    if (request.method==='POST') {
      if (room.value.type==='direct' && room.value.memberIds.some(id=>!group.members.some(m=>m.id===id && m.status==='active'))) fail(409,'对方已离开或暂停使用此组织，无法发送私信。');
      return await send(request,env,room,actor,env.QIWU_ACTOR_NAME || actor);
    }
    fail(405,'不支持该聊天请求方法。');
  } catch (error) {
    if (error instanceof ApiError || error instanceof SettingError) return reply({error:error.message},error.status);
    return reply({error:'聊天服务暂时不可用，请重试。'},503);
  }
}
