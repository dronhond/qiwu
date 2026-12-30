import { parseRequestJSON } from './input.mjs';
import {connectionOrg, readConnection, writeConnection, SettingError} from './configuration.mjs';
import {activeOrganizationMembers,getGroup} from './organization.mjs';

const root = '/api/projects';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const indexKey = 'projects-index';
const indexPageSize = 128;
const historyPageSize = 8;
const listLimit = 24;
const stale = '项目状态已变化，请刷新后重试。';
const resultStatus = {submit:'review', accept:'accepted', return:'active'};

function fail(status, message) { throw new SettingError(status, message); }
function reply(data, status=200) {
  return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','Vary':'Cookie, X-Qiwu-Organization'}});
}

async function form(request, allowed) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(415,'请以 JSON 提交项目。');
  const max = 16384;
  if (Number(request.headers.get('content-length')) > max) fail(413,'项目填写内容过长。');
  const reader = request.body?.getReader();
  if (!reader) fail(400,'请填写项目信息。');
  const buffer = new Uint8Array(max);
  let length = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (value.length + length > max) {
        void reader.cancel().catch(()=>{});
        fail(413,'项目填写内容过长。');
      }
      buffer.set(value,length);
      length += value.length;
    }
  } finally { reader.releaseLock(); }
  let data;
  try { data = parseRequestJSON(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,length))); }
  catch { fail(400,'项目数据格式无效。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(k=>!allowed.includes(k))) fail(400,'项目字段无效。');
  if (typeof data.requestId !== 'string' || !uuid.test(data.requestId)) fail(400,'请求编号无效。');
  return data;
}

function field(value, name, limit, required=false) {
  if (typeof value !== 'string') fail(400,name+'格式无效。');
  const text = value.trim();
  if (text.length > limit || (required && !text) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) fail(400,name+'长度或内容无效。');
  return text;
}

function deadline(input) {
  if (input === '') return '';
  if (typeof input !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(input)) fail(400,'截止日期无效。');
  const date = new Date(input+'T00:00:00Z');
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0,10) !== input) fail(400,'截止日期无效。');
  return input;
}

// A full index page or audit page is immutable. Competing writers archive the
// same old page, then the conditional write of the live record decides the winner.
async function archive(env, key, page) {
  try { await writeConnection(env,key,page,null); }
  catch (error) {
    if (error.status !== 409) throw error;
    const saved = await readConnection(env,key);
    if (JSON.stringify(saved.value) !== JSON.stringify(page)) fail(503,'项目历史记录不一致，请联系管理员。');
  }
}

async function indexHead(env) {
  const record = await readConnection(env,indexKey);
  return {head:record.value || {number:0,ids:[]},revision:record.revision};
}
async function olderIndex(env, number) {
  const {value} = await readConnection(env,'projects-index-'+number);
  if (!value) fail(503,'项目索引暂时无法读取。');
  return value;
}

async function addToIndex(env, id, firstPage) {
  for (let attempt=0; attempt<8; attempt++) {
    const {head,revision} = await indexHead(env);
    // A retry after an unconfirmed save can see its ID on an archived page.
    if (head.ids.includes(id)) return;
    for (let n=head.number-1; n>=firstPage; n--) {
      if ((await olderIndex(env,n)).includes(id)) return;
    }
    let next;
    if (head.ids.length >= indexPageSize) {
      await archive(env,'projects-index-'+head.number,head.ids);
      next = {number:head.number+1,ids:[id]};
    } else next = {number:head.number,ids:[...head.ids,id]};
    try { await writeConnection(env,indexKey,next,revision); return; }
    catch (error) { if (error.status !== 409) throw error; }
  }
  fail(409,'其他成员同时发布了项目，请重试。');
}

async function fullProject(env, record) {
  const {pageCount,indexStart,history,...fields} = record;
  const older = await Promise.all(Array.from({length:pageCount},async (_,n)=>{
    const {value} = await readConnection(env,'project-'+fields.id+'-h'+n);
    if (!value) fail(503,'项目历史暂时无法读取。');
    return value;
  }));
  return {...fields,assignee:fields.assignee ?? null,history:older.flat().concat(history)};
}

async function list(env, cursor, permissions) {
  const {head} = await indexHead(env);
  let number=head.number, offset=head.ids.length;
  if (cursor!==null) {
    const match = /^(\d{1,9})\.(\d{1,3})$/.exec(cursor);
    if (!match) fail(400,'项目分页无效。');
    number=Number(match[1]); offset=Number(match[2]);
    if (number>head.number || offset<1 || offset>indexPageSize) fail(400,'项目分页无效。');
  }
  const ids=[];
  while (offset && ids.length<listLimit) {
    const page = number===head.number ? head.ids : await olderIndex(env,number);
    if (offset>page.length) fail(400,'项目分页无效。');
    const start=Math.max(0,offset-(listLimit-ids.length));
    ids.push(...page.slice(start,offset).reverse());
    offset=start;
    if (!offset && number>0) { number--; offset=indexPageSize; }
  }
  const projects=await Promise.all(ids.map(async id=>{
    const {value} = await readConnection(env,'project-'+id);
    if (!value) fail(503,'项目暂时无法读取。');
    const {title,dueDate,status,version,createdAt,updatedAt,createdBy,publishedByName}=value;
    return {id,title,dueDate,status,version,createdAt,updatedAt,createdBy,publishedByName,assignee:value.assignee ?? null};
  }));
  return reply({projects,...permissions,nextCursor:offset?number+'.'+offset:null});
}

function event(requestId, actor, action, note) {
  return {requestId,...actor,action,note,at:new Date().toISOString()};
}
function matchesRetry(project, data, actor, action, note) {
  const saved=project.history[data.version];
  return saved?.requestId===data.requestId && saved.actorId===actor.actorId && saved.action===action &&
    (action==='assign' ? (saved.assignee?.id ?? null)===data.assigneeId : saved.note===note);
}
function checkAssigneeId(id) {
  if(id!==null && (typeof id!=='string' || !uuid.test(id))) fail(400,'请选择本组织的项目负责人。');
}
async function resolveAssignee(env,id) {
  if(id===null)return null;
  const [member]=await activeOrganizationMembers(env,connectionOrg(env),id);
  if(!member)fail(422,'所选成员当前不在本组织的活跃成员名单中，请重新选择负责人。');
  return {id:member.id,displayName:member.displayName};
}
async function assigneeList(env,after) {
  const org=connectionOrg(env);
  const group=await getGroup(env,org);
  if(!group)fail(404,'组织不存在。');
  if(after!==null && !uuid.test(after))fail(400,'成员分页无效。');
  const ids=group.members.filter(m=>m.status==='active' && (!after || m.id>after)).map(m=>m.id).sort();
  const page=ids.slice(0,listLimit);
  return reply({members:await activeOrganizationMembers(env,org,page),nextCursor:ids.length>page.length?page.at(-1):null});
}
async function publish(request, env, actor) {
  const data=await form(request,['requestId','title','description','dueDate','assigneeId']);
  const id=data.requestId;
  const title=field(data.title,'项目名称',100,true);
  const description=field(data.description ?? '','项目说明',2000);
  const dueDate=deadline(data.dueDate ?? '');
  const assigneeId=data.assigneeId ?? null;
  checkAssigneeId(assigneeId);
  const key='project-'+id;
  let {value:record}=await readConnection(env,key);
  if(!record){
    const assignee=await resolveAssignee(env,assigneeId);
    const first={...event(id,actor,'publish',''),assignee};
    const {head}=await indexHead(env);
    record={id,title,description,dueDate,assignee,createdAt:first.at,updatedAt:first.at,status:'active',version:1,
      createdBy:actor.actorId,publishedByName:actor.actorName,history:[first],pageCount:0,indexStart:head.number};
    try { await writeConnection(env,key,record,null); }
    catch (error) {
      record=(await readConnection(env,key)).value;
      if(!record)throw error;
    }
  }
  const project=await fullProject(env,record);
  if (record.createdBy!==actor.actorId || record.title!==title || record.description!==description ||
      record.dueDate!==dueDate || (project.history[0].assignee?.id ?? null)!==assigneeId) fail(409,'该发布请求已被使用，请刷新。');
  await addToIndex(env,id,record.indexStart);
  return reply({project},201);
}

async function transition(request, env, actor, id, action) {
  const assigning=action==='assign';
  const data=await form(request,['requestId','version',assigning?'assigneeId':'note']);
  if(assigning)checkAssigneeId(data.assigneeId);
  const note=assigning?'':field(data.note ?? '',action==='return'?'退回原因':'操作说明',1000,action!=='accept');
  if (!Number.isSafeInteger(data.version) || data.version<1) fail(400,'项目版本无效。');
  const key='project-'+id;
  const {value:prior,revision}=await readConnection(env,key);
  if (!prior) fail(404,'项目不存在。');
  if (prior.version!==data.version) {
    const project=await fullProject(env,prior);
    if (matchesRetry(project,data,actor,action,note)) return reply({project});
    fail(409,stale);
  }
  if (!assigning && prior.status!==(action==='submit'?'active':'review')) fail(409,stale);
  const nextEvent=event(data.requestId,actor,action,note);
  const next={...prior,version:prior.version+1,updatedAt:nextEvent.at,history:[...prior.history]};
  if(assigning){
    next.assignee=await resolveAssignee(env,data.assigneeId);
    nextEvent.assignee=next.assignee;
  }else next.status=resultStatus[action];
  if (next.history.length===historyPageSize) {
    await archive(env,key+'-h'+next.pageCount,next.history);
    next.pageCount++;
    next.history=[];
  }
  next.history.push(nextEvent);
  try { await writeConnection(env,key,next,revision); }
  catch (error) {
    const {value}=await readConnection(env,key);
    if (value && value.version>data.version) {
      const project=await fullProject(env,value);
      if (matchesRetry(project,data,actor,action,note)) return reply({project});
    }
    if (error.status===409) fail(409,stale);
    throw error;
  }
  return reply({project:await fullProject(env,next)});
}

export async function projectRoutes(request, env) {
  try {
    connectionOrg(env);
    const actorId=request.headers.get('oai-authenticated-user-id');
    if (!actorId) fail(401,'请登录栖物。');
    const actor={actorId,actorName:env.QIWU_ACTOR_NAME || actorId};
    const admin=env.QIWU_SESSION_IS_ADMIN===true;
    const permissions={canPublish:admin || env.QIWU_PROJECT_PUBLISH===true,canAccept:admin || env.QIWU_PROJECT_ACCEPT===true};
    const url=new URL(request.url);
    if (url.pathname===root && request.method==='GET') return await list(env,url.searchParams.get('cursor'),permissions);
    if (url.pathname===root+'/assignees' && request.method==='GET') {
      if (!permissions.canPublish) fail(403,'你没有分配项目负责人的权限。');
      return await assigneeList(env,url.searchParams.get('after'));
    }
    if (request.method==='GET' && url.pathname.startsWith(root+'/')) {
      const id=url.pathname.slice(root.length+1);
      if (!uuid.test(id)) fail(404,'项目不存在。');
      const {value}=await readConnection(env,'project-'+id);
      if (!value) fail(404,'项目不存在。');
      return reply({project:await fullProject(env,value),...permissions});
    }
    if (request.method!=='POST') fail(405,'不支持该请求方法。');
    if (request.headers.get('origin')!==url.origin) fail(403,'请从当前工作台操作。');
    if (url.pathname===root) {
      if (!permissions.canPublish) fail(403,'你没有发布项目的权限。');
      return await publish(request,env,actor);
    }
    const match=/^\/api\/projects\/([^/]+)\/(submit|accept|return|assign)$/.exec(url.pathname);
    if (!match || !uuid.test(match[1])) fail(404,'项目接口不存在。');
    if (match[2]==='assign' && !permissions.canPublish) fail(403,'你没有分配项目负责人的权限。');
    if (['accept','return'].includes(match[2]) && !permissions.canAccept) fail(403,'你没有验收项目的权限。');
    return await transition(request,env,actor,match[1],match[2]);
  } catch (error) {
    if (error instanceof SettingError) return reply({error:error.message},error.status);
    return reply({error:'项目服务暂时不可用，请重试。'},503);
  }
}
