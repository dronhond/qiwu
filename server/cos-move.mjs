import { ApiError, assertCosTargetFree, cosConfig, cosRequest, cosResponseError, cosURL, hex, jsonBody, xmlField } from './storage.mjs';
import { readConnection, writeConnection, SettingError } from './configuration.mjs';

const bytes = new TextEncoder();
const partSize = 128 * 1024 * 1024;
const maximumSize = 20 * 1024 ** 3;
const lifetime = 24 * 60 * 60 * 1000;
const leaseTime = 2 * 60 * 1000;
const cannotVerify = '无法验证 COS 返回的对象信息，已保留原文件。';
const uncertainCopy = '未能验证 COS 的复制回执。请刷新文件库核对两个位置，原文件未被清理。';
const sourceChanged = '原文件已变化，请刷新文件库并重新选择文件。';
const copyObject = ['复制文件','源路径 cos:GetObject、目标路径 cos:PutObject'];
const copyPart = ['复制分块','源路径 cos:GetObject、目标路径 cos:PutObject 及 cos:UploadPartCopy'];
const completeParts = ['合并目标文件分块','目标路径 cos:CompleteMultipartUpload'];

function reply(value, status = 200) {
  return Response.json(value, {status, headers:{'Cache-Control':'no-store'}});
}

async function digest(value) {
  return hex(await crypto.subtle.digest('SHA-256', bytes.encode(JSON.stringify(value))));
}

function checkKey(key) {
  if (typeof key !== 'string' || !key || bytes.encode(key).length > 1024 ||
      /[\u0000-\u001f\u007f\\]/.test(key) || /[\uD800-\uDFFF]/u.test(key) ||
      key.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new ApiError(400, '文件路径须为 1 至 1024 个 UTF-8 字节，且目录和文件名均不能为空或独立的点。');
  }
}

function etag(value) {
  const match = typeof value === 'string' && /^(?:"([a-zA-Z0-9-]{1,128})"|([a-zA-Z0-9-]{1,128}))$/.exec(value.trim());
  if (!match) throw new ApiError(502, cannotVerify);
  return '"' + (match[1] || match[2]) + '"';
}

// COS self-closes empty containers in some regions. Only accept the expected root,
// including when a copy operation returns an <Error> under HTTP 200.
function xmlRoot(input, root) {
  const xml = input.trim().replace(/^<\?xml[^?]*\?>\s*/, '');
  const outer = new RegExp('^<' + root + '(?:\\s+[^<>]*?)?\\s*(?:\\/>|>([\\s\\S]*)<\\/' + root + '>)$');
  const match = outer.exec(xml);
  if (!match) throw new ApiError(502, cannotVerify);
  return (match[1] || '').trim();
}

async function enabledVersioning(cos) {
  const response = await cosRequest(cos, 'GET', null, {versioning:''}, {operation:['读取桶版本控制状态','桶级 cos:GetBucketVersioning']});
  const config = xmlRoot(await response.text(), 'VersioningConfiguration');
  if (!config) return false;
  const status=xmlRoot(config,'Status');
  if (status === 'Enabled') return true;
  if (status === 'Suspended') throw new ApiError(409,'此桶已暂停版本控制，请在腾讯云控制台中管理版本和移动文件。');
  throw new ApiError(502,cannotVerify);
}

async function checkMode(cos,state) {
  if(await enabledVersioning(cos)!==Boolean(state.versioned)) throw new ApiError(409,'桶的版本控制状态已变化，请重新核对两个位置。');
}

function versionId(value,allowNull=false) {
  if(typeof value!=='string' || !/^[\x21-\x7e]{1,1024}$/.test(value) || (!allowNull && value==='null')) throw new ApiError(502,cannotVerify);
  return value;
}

// COS lists versions of each key newest first. Two exact-key entries are enough
// to prove that a just-created copy or delete marker directly follows our baseline.
async function versions(cos,key) {
  const response=await cosRequest(cos,'GET',null,{versions:'',prefix:key,'max-keys':'2','encoding-type':'url'},
    {operation:['核对对象版本记录','桶级 cos:GetBucketObjectVersions']});
  const xml=xmlRoot(await response.text(),'ListVersionsResult');
  if(xmlField(xml,'EncodingType')!=='url' || !['false','true'].includes(xmlField(xml,'IsTruncated'))) throw new ApiError(502,cannotVerify);
  const rows=[];
  const re=/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g;
  for(const [,type,entry] of xml.matchAll(re)){
    const rawKey=xmlField(entry,'Key');
    let name;
    try{if(rawKey===null)throw Error();name=decodeURIComponent(rawKey);}catch{throw new ApiError(502,cannotVerify);}
    if(!name.startsWith(key))throw new ApiError(502,cannotVerify);
    if(name!==key)continue;
    const latest=xmlField(entry,'IsLatest');
    if(latest!==(rows.length?'false':'true'))throw new ApiError(502,cannotVerify);
    rows.push({marker:type==='DeleteMarker', id:versionId(xmlField(entry,'VersionId'),true)});
  }
  if(/<(?:Version|DeleteMarker)(?:[\s/>])/.test(xml.replace(re,'')) || (xmlField(xml,'IsTruncated')==='true' && !xml.match(re)))throw new ApiError(502,cannotVerify);
  return rows;
}
function isPredecessor(entry,id){
  return id===null ? !entry : entry?.marker===true && entry.id===id;
}
async function destinationBaseline(cos,key) {
  const [current]=await versions(cos,key);
  if(current && !current.marker)throw new ApiError(409,'目标路径已有当前版本，请更改文件名或选择其他目录。');
  return current?.id ?? null;
}

function aclPolicy(xml, preset) {
  const policy = xmlRoot(xml, 'AccessControlPolicy');
  const owner = xmlField(xmlField(policy, 'Owner') || '', 'ID');
  const list = /<AccessControlList\s*\/>/.test(policy) ? '' : xmlField(policy, 'AccessControlList');
  if (!owner?.trim() || list===null) throw new ApiError(502, cannotVerify);
  if (!preset || preset === 'default' || preset === 'private') {
    const grants = (list || '').trim();
    // COS returns its canned ACL in the header in regions where the XML alone
    // can represent both a private object and one inheriting its parent ACL.
    if (!grants) return {owner, mode:preset || 'default'};
    const grantPattern=/<Grant>([\s\S]*?)<\/Grant>/g;
    const entries = [...grants.matchAll(grantPattern)];
    if(!entries.length || grants.replace(grantPattern,'').trim()) throw new ApiError(502,cannotVerify);
    const effectiveGrants=entries.map(([,grant])=>{
      const grantee=grant.match(/<Grantee(?:\s[^<>]*)?>([\s\S]*?)<\/Grantee>/)?.[1] || '';
      const id=xmlField(grantee,'ID'),uri=xmlField(grantee,'URI'),permission=xmlField(grant,'Permission');
      if(Boolean(id)===Boolean(uri) || !['READ','WRITE','READ_ACP','WRITE_ACP','FULL_CONTROL'].includes(permission))throw new ApiError(502,cannotVerify);
      return JSON.stringify([id?'ID':'URI',id || uri,permission]);
    }).sort();
    if(effectiveGrants.length===1 && effectiveGrants[0]===JSON.stringify(['ID',owner,'FULL_CONTROL']))return {owner,mode:preset || 'private'};
    // COS's explicit default means the source inherits these effective grants.
    // Compare them after copying since a different directory can inherit other grants.
    if(preset==='default')return {owner,mode:'default',effectiveGrants};
  }
  throw new ApiError(409, '此文件设置了自定义访问权限。请在腾讯云控制台保留相应授权后移动。');
}

async function objectTags(cos, key, expectedEtag, role) {
  const response = await cosRequest(cos, 'GET', key, {tagging:''}, {allowNotFound:true,operation:['读取' + role + '标签','cos:GetObjectTagging']});
  const text = await response.text();
  if (response.status === 404) {
    // Tencent's SDK also accepts a bare 404 for an empty tag set. Confirm that
    // the object still exists before treating this ambiguous response as empty.
    if (!text.trim() || /^not found$/i.test(text.trim())) {
      const stillPresent = await cosRequest(cos,'HEAD',key,{}, {operation:['复查' + role + '是否存在','cos:HeadObject']});
      if (etag(stillPresent.headers.get('etag')) !== expectedEtag) throw new ApiError(409,sourceChanged);
      return [];
    }
    if (xmlField(xmlRoot(text, 'Error'), 'Code') === 'NoSuchTagSet') return [];
    throw new ApiError(404, '无法读取文件标签，请刷新文件库。');
  }
  const tagging = xmlRoot(text, 'Tagging');
  const set = tagging && xmlRoot(tagging, 'TagSet');
  if (!set) return [];
  const entries = [...set.matchAll(/<Tag>([\s\S]*?)<\/Tag>/g)];
  if (set.replace(/<Tag>[\s\S]*?<\/Tag>/g, '').trim() || !entries.length) throw new ApiError(502, cannotVerify);
  return entries.map(([,tag]) => {
    const key = xmlField(tag, 'Key');
    const value = /<Value\s*\/>/.test(tag) ? '' : xmlField(tag, 'Value');
    if (!key || value === null) throw new ApiError(502, cannotVerify);
    return [key, value];
  }).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
}

function headDetails(headers) {
  const rawSize = headers.get('content-length');
  const modified = Date.parse(headers.get('last-modified'));
  if (!/^\d+$/.test(rawSize || '') || !Number.isSafeInteger(Number(rawSize)) || !Number.isFinite(modified)) {
    throw new ApiError(502, cannotVerify);
  }
  const tier = headers.get('x-cos-storage-class') || 'STANDARD';
  const encryption = headers.get('x-cos-server-side-encryption') || '';
  if (!['STANDARD','MAZ_STANDARD','STANDARD_IA','MAZ_STANDARD_IA','INTELLIGENT_TIERING','MAZ_INTELLIGENT_TIERING'].includes(tier) ||
      (encryption && encryption !== 'AES256') || [...headers.keys()].some(name =>
        /^(x-cos-(object-lock|server-side-encryption-customer|server-side-encryption-cos-kms|website-redirect|symlink)|x-cos-restore)/.test(name)) ||
      (headers.has('x-cos-object-type') && headers.get('x-cos-object-type').toLowerCase() !== 'normal')) {
    throw new ApiError(409, '该文件的存储类型、加密方式或保护属性需在腾讯云控制台中处理。');
  }
  const metadata = Object.fromEntries([...headers].filter(([name]) => name.startsWith('x-cos-meta-') ||
    ['content-type','content-disposition','content-encoding','content-language','cache-control','expires'].includes(name)));
  return {
    size:Number(rawSize), modified, etag:etag(headers.get('etag')), crc:headers.get('x-cos-hash-crc64ecma'),
    tier, encryption, metadata
  };
}

async function inspect(cos, key, role, versioned=false) {
  const head = await cosRequest(cos, 'HEAD', key, {}, {operation:['读取' + role + '属性','cos:HeadObject']});
  const details = headDetails(head.headers);
  const [aclResponse, tags] = await Promise.all([
    cosRequest(cos, 'GET', key, {acl:''}, {operation:['读取' + role + '访问控制列表','cos:GetObjectACL']}),
    objectTags(cos,key,details.etag,role)
  ]);
  const acl = aclPolicy(await aclResponse.text(),aclResponse.headers.get('x-cos-acl'));
  const {size, modified, etag, crc, tier, encryption, metadata} = details;
  const attributes = await digest([tier,encryption,metadata,acl,tags]);
  const stamp = await digest([size,modified,etag,crc,attributes]);
  let id=head.headers.get('x-cos-version-id');
  if(versioned){
    const [current]=await versions(cos,key);
    // Pre-versioning objects can have a literal null version and no HEAD version header.
    if(!current || current.marker || (head.headers.get('x-cos-version-id') ?? 'null')!==current.id) throw new ApiError(409,sourceChanged);
    id=current.id;
  }
  return {...details, acl, tags, attributes, stamp, version:id};
}

async function sameSource(cos, state) {
  const details = await inspect(cos, state.source, '原文件',state.versioned);
  if (details.stamp !== state.sourceStamp || (state.versioned && details.version!==state.sourceVersion)) throw new ApiError(409, sourceChanged);
  return details;
}

function destinationHeaders(info) {
  const headers = {'x-cos-storage-class':info.tier};
  if (info.acl.mode === 'private') headers['x-cos-acl'] = 'private';
  if (info.encryption) headers['x-cos-server-side-encryption'] = info.encryption;
  return headers;
}

function sourceHeaders(cos, state) {
  return {
    'x-cos-copy-source':cos.host + cosURL(cos,state.source,{}).pathname + (state.versioned?'?versionId='+encodeURIComponent(state.sourceVersion):''),
    'x-cos-copy-source-if-match':state.etag,
    'x-cos-copy-source-if-unmodified-since':new Date(state.modified).toUTCString()
  };
}

async function copyReceipt(response, root, operation, cos, state) {
  const text = await response.text();
  if (/^(?:<\?xml[^?]*\?>\s*)?<Error[\s>]/.test(text.trim())) throw cosResponseError(response,text,operation,cos);
  try {
    const receipt=xmlRoot(text,root);
    const tag=etag(xmlField(receipt,'ETag'));
    if(state.versioned){
      if(root!=='CompleteMultipartUploadResult' && response.headers.get('x-cos-copy-source-version-id')!==state.sourceVersion) throw new ApiError(502,uncertainCopy);
      if(root!=='CopyPartResult'){
        const header=response.headers.get('x-cos-version-id'), body=xmlField(receipt,'VersionId');
        if(header!==null && body!==null && header!==body)throw new ApiError(502,uncertainCopy);
        state.destinationVersion=versionId(header ?? body);
      }
    }
    return tag;
  }
  catch { throw new ApiError(502, uncertainCopy); }
}

async function checkDestination(cos, state) {
  const info = await inspect(cos,state.destination,'目标文件');
  if(state.versioned){
    const [current,previous]=await versions(cos,state.destination);
    if(info.version!==state.destinationVersion || current?.marker!==false || current.id!==state.destinationVersion || !isPredecessor(previous,state.previousDestination)) {
      throw new ApiError(409,'目标位置出现了其他版本，请核对两个位置的版本记录。');
    }
  }
  if (info.etag !== state.receipt || info.size !== state.size || info.attributes !== state.attributes ||
      (state.crc !== null && info.crc !== state.crc) || (state.destinationStamp && state.destinationStamp !== info.stamp)) {
    throw new ApiError(409, '目标文件的内容、属性或权限与副本不符，请核对两个位置。原文件已保留。');
  }
  return info;
}

async function checkBeforeCopy(cos, state) {
  await checkMode(cos,state);
  const source = await sameSource(cos,state);
  await assertCosTargetFree(cos,state.destination);
  if(state.versioned && (await destinationBaseline(cos,state.destination))!==state.previousDestination)throw new ApiError(409,'目标位置的版本记录已变化，请重新选择目标。');
  return source;
}

async function advance(cos, state) {
  if (state.phase === 'verify') {
    if(state.versioned)await checkMode(cos,state);
    const info = await checkDestination(cos,state);
    await sameSource(cos,state);
    state.destinationStamp = info.stamp;
    state.phase = 'cleanup';
    return;
  }
  const destination = state.destination;
  if (state.uploadId && state.parts.length < Math.ceil(state.size / partSize)) {
    if (state.recheckPart) {
      await checkBeforeCopy(cos,state);
      delete state.recheckPart;
    }
    const i = state.parts.length;
    const start = i * partSize;
    const end = Math.min(state.size, start + partSize) - 1;
    const response = await cosRequest(cos,'PUT',destination,{uploadId:state.uploadId,partNumber:String(i + 1)},{
      operation:copyPart, headers:{...sourceHeaders(cos,state),'x-cos-copy-source-range':'bytes=' + start + '-' + end}
    });
    state.parts.push(await copyReceipt(response,'CopyPartResult',copyPart,cos,state));
    return;
  }
  const info = await checkBeforeCopy(cos,state);
  const protect = {'x-cos-forbid-overwrite':'true'};
  if (state.size <= partSize) {
    const response = await cosRequest(cos,'PUT',destination,{},{
      operation:copyObject, headers:{...sourceHeaders(cos,state),...protect,...destinationHeaders(info),'x-cos-metadata-directive':'Copy','x-cos-tagging-directive':'Copy'}
    });
    state.receipt = await copyReceipt(response,'CopyObjectResult',copyObject,cos,state);
  } else if (!state.uploadId) {
    const headers = {...info.metadata,...destinationHeaders(info),...protect};
    if (info.tags.length) headers['x-cos-tagging'] = info.tags.map(([k,v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
    const response = await cosRequest(cos,'POST',destination,{uploads:''},{headers,operation:['初始化目标文件分块','目标路径 cos:InitiateMultipartUpload']});
    const id = xmlField(xmlRoot(await response.text(),'InitiateMultipartUploadResult'),'UploadId');
    if (!id || id.length > 1024 || /[\u0000-\u001f\u007f]/.test(id)) throw new ApiError(502, uncertainCopy);
    state.uploadId = id;
    return;
  } else {
    const entries = state.parts.map((part,i) => '<Part><PartNumber>' + (i + 1) + '</PartNumber><ETag>' + part + '</ETag></Part>');
    const response = await cosRequest(cos,'POST',destination,{uploadId:state.uploadId},{
      operation:completeParts, headers:{...protect,'content-type':'application/xml'},
      body:'<CompleteMultipartUpload>' + entries.join('') + '</CompleteMultipartUpload>'
    });
    state.receipt = await copyReceipt(response,'CompleteMultipartUploadResult',completeParts,cos,state);
    state.uploadId = null;
  }
  state.phase = 'verify';
}

async function abortParts(cos, state) {
  if (!state.uploadId) return;
  try { await cosRequest({...cos,signal:AbortSignal.timeout(12_000)}, 'DELETE', state.destination, {uploadId:state.uploadId},
    {operation:['取消目标文件分块','目标路径 cos:AbortMultipartUpload']}); }
  catch (error) { if (error.status !== 404) throw error; }
  state.uploadId = null;
}

function progress(state, name) {
  if (state.phase === 'done' || state.phase === 'aborted') return reply({phase:state.phase,source:state.source,destination:state.destination,versioned:Boolean(state.versioned)});
  const many = state.size > partSize;
  const total = many ? Math.ceil(state.size / partSize) + 3 : 2;
  const completed = state.phase === 'cleanup' ? total : state.phase === 'verify' ? total - 1 :
    state.uploadId ? 1 + state.parts.length : 0;
  return reply({
    phase:state.phase === 'verify' ? 'copy' : state.phase,
    token:[name,state.id,state.seq].join('.'), completed, total, source:state.source, destination:state.destination,versioned:Boolean(state.versioned)
  });
}

async function prepare(cos,env,target,actor,body) {
  const {source,destination,size,modified} = body;
  checkKey(source);
  checkKey(destination);
  if (source === destination) throw new ApiError(400,'原路径与目标路径相同。');
  if (!Number.isSafeInteger(size) || size < 0 || typeof modified !== 'string' || !Number.isFinite(Date.parse(modified))) {
    throw new ApiError(400,'缺少有效的文件大小或修改时间，请刷新文件库。');
  }
  if (size > maximumSize) throw new ApiError(413,'单个文件最大支持 20 GiB。');
  const name = 'move-' + (await digest([target,actor,source,destination])).slice(0,48);
  const current = await readConnection(env,name);
  const old = current.value;
  if (old?.lease?.until > Date.now()) throw new ApiError(409,'文件操作正在处理中，请稍后刷新核对进度。');
  if (old && old.until > Date.now() && ['copy','verify','cleanup'].includes(old.phase)) {
    if (old.size !== size || Math.floor(Date.parse(modified)/1000) !== Math.floor(old.modified/1000) ||
        (body.etag && etag(body.etag) !== old.etag)) throw new ApiError(409,sourceChanged);
    return progress(old,name);
  }
  const versioned=await enabledVersioning(cos);
  const info = await inspect(cos,source,'原文件',versioned);
  if (info.size !== size || Math.floor(Date.parse(modified)/1000) !== Math.floor(info.modified/1000) ||
      (body.etag && etag(body.etag) !== info.etag)) throw new ApiError(409,sourceChanged);
  await assertCosTargetFree(cos,destination);
  const previousDestination=versioned?await destinationBaseline(cos,destination):null;
  if (old?.uploadId) await abortParts(cos,old);
  const state = {
    id:crypto.randomUUID(), seq:0, actor,target,source,destination, phase:'copy', parts:[], until:Date.now()+lifetime,
    size:info.size, modified:info.modified, etag:info.etag, crc:info.crc, attributes:info.attributes, sourceStamp:info.stamp,
    versioned,...(versioned?{sourceVersion:info.version,previousDestination}:{})
  };
  await writeConnection(env,name,state,current.revision);
  return progress(state,name);
}

async function cleanup(cos,state,recovering,recordDeleteIntent) {
  await checkMode(cos,state);
  await checkDestination(cos,state);
  if(state.versioned){
    const [current,previous]=await versions(cos,state.source);
    if(current?.marker){
      if(!recovering || previous?.marker!==false || previous.id!==state.sourceVersion ||
          (state.markerVersion && current.id!==state.markerVersion))throw new ApiError(409,'原路径的删除标记或版本记录已变化，请核对历史版本。');
      state.phase='done';
      return;
    }
    if(state.markerVersion || !current || current.id!==state.sourceVersion)throw new ApiError(409,sourceChanged);
    await sameSource(cos,state);
    if(recovering){delete state.pendingDelete;return;}
    // Persist only after all preflights. Recovery may recognize a marker after a
    // lost DELETE response, but never adopt a marker seen before attempting DELETE.
    await checkMode(cos,state);
    state.pendingDelete=true;
    await recordDeleteIntent();
    const result=await cosRequest(cos,'DELETE',state.source,{},{operation:['为原文件添加删除标记','源路径 cos:DeleteObject']});
    if(result.headers.get('x-cos-delete-marker')!=='true')throw new ApiError(502,'未能核对 COS 删除标记回执，请刷新后检查版本记录。');
    state.markerVersion=versionId(result.headers.get('x-cos-version-id'));
    const [marker,prior]=await versions(cos,state.source);
    if(marker?.marker!==true || marker.id!==state.markerVersion || prior?.marker!==false || prior.id!==state.sourceVersion)throw new ApiError(409,'原位置出现了其他版本，请核对删除标记与历史版本。');
    await checkDestination(cos,state);
    state.phase='done';
    return;
  }
  try {
    // Distinguish an absent object from an unavailable ACL/tagging subresource.
    await cosRequest(cos,'HEAD',state.source,{}, {operation:['复查原文件是否存在','源路径 cos:HeadObject']});
  } catch (error) {
    if (error.status !== 404) throw error;
    state.phase = 'done';
    return;
  }
  await sameSource(cos,state);
  if (recovering) return; // A lost DELETE receipt needs a new, explicit confirmation.
  // Ordinary COS DELETE has no documented If-Match. This call is only made from
  // the user's explicit cleanup action after rechecking both copies.
  await cosRequest(cos,'DELETE',state.source,{}, {operation:['清理原文件（副本已验证）','源路径 cos:DeleteObject']});
  state.phase = 'done';
}

export async function moveCosObject(request,env,storageEnv,target) {
  let action;
  try {
    if (request.method !== 'POST') throw new ApiError(405,'请使用 POST 提交文件操作。');
    const actor = request.headers.get('oai-authenticated-user-id');
    if (!actor) throw new ApiError(401,'请先登录工作台。');
    const cos = cosConfig(storageEnv);
    if (!cos) throw new ApiError(400,'此操作仅支持腾讯云 COS 文件。');
    // Bound active COS calls well inside the durable lease, including cancellation.
    cos.signal = AbortSignal.timeout(45_000);
    const body = await jsonBody(request,16*1024);
    action = body?.action;
    if (action === 'prepare') return await prepare(cos,env,target,actor,body);
    if (!['step','cleanup','abort'].includes(action)) throw new ApiError(400,'文件操作无效。');
    const match = typeof body.token === 'string' && /^(move-[a-f0-9]{48})\.([a-f0-9-]{36})\.(\d{1,6})$/.exec(body.token);
    if (!match) throw new ApiError(400,'文件操作凭据无效。');
    const [,name,id,cursor] = match;
    const record = await readConnection(env,name);
    const state = record.value;
    if (!state || state.id !== id || state.actor !== actor || state.target !== target) throw new ApiError(403,'此操作凭据与当前账号、组织或存储桶不匹配。');
    if (state.lease?.until > Date.now()) throw new ApiError(409,'文件操作正在处理中，请稍后重试。');
    if (state.until <= Date.now() && action !== 'abort') throw new ApiError(410,'本次操作已过期，请刷新并核对两个位置。');
    if (state.phase === 'failed') {
      if (action !== 'abort') throw new ApiError(409, (state.message || uncertainCopy) + ' 核对两个位置后，请移除本机进度记录并重新发起操作。', state.remediation);
    }
    if (state.phase === 'done' || state.phase === 'aborted' || Number(cursor) < state.seq) return progress(state,name);
    if (Number(cursor) !== state.seq || (action === 'cleanup' && state.phase !== 'cleanup')) throw new ApiError(409,'文件操作进度已变化，请重新检查两个位置。');
    if (action === 'step' && state.phase === 'cleanup') return progress(state,name);
    const recovering = state.versioned ? state.pendingDelete===true : state.lease?.action === 'cleanup' || state.uncertainDelete;
    state.lease = {action, until:Date.now()+leaseTime};
    let revision = await writeConnection(env,name,state,record.revision);
    try {
      if (action === 'abort') { await abortParts(cos,state); state.phase = 'aborted'; }
      else if (action === 'cleanup') {
        await cleanup(cos,state,recovering,async()=>{revision=await writeConnection(env,name,state,revision);});
        state.uncertainDelete = false;
      }
      else await advance(cos,state);
    } catch (error) {
      if (action === 'step' && error.cosRequestDenied) {
        // No write was accepted. Keep the token and completed part receipts so
        // a user's next step can recheck both paths and retry the denied call.
        if (state.uploadId) state.recheckPart = true;
      } else if (action === 'step' && !state.receipt) {
        state.phase = 'failed';
        state.message = error.status === 409 ? '源文件已变化或目标已存在。请刷新核对两个位置，原文件已保留。' :
          error instanceof ApiError ? error.message : uncertainCopy;
        state.remediation = error.remediation;
        try { await abortParts(cos,state); }
        catch { state.message += ' 分块清理尚未确认，请重试取消操作。'; }
      } else if (action === 'cleanup') {
        state.uncertainDelete = true;
        if(state.versioned && error.cosRequestDenied && !recovering && !state.markerVersion)delete state.pendingDelete;
      }
      state.lease = null;
      await writeConnection(env,name,state,revision);
      if (state.phase === 'failed') throw new ApiError(error.status || 502,state.message,state.remediation);
      throw error;
    }
    state.seq++;
    state.lease = null;
    const {id:operationId,seq,actor:owner,target:bucket,source,destination,phase,until} = state;
    const saved = phase === 'done' || phase === 'aborted'
      ? {id:operationId, seq, actor:owner, target:bucket, source, destination, phase, until,versioned:Boolean(state.versioned)}
      : state;
    await writeConnection(env,name,saved,revision);
    return progress(state,name);
  } catch (error) {
    if (error instanceof ApiError || error instanceof SettingError) return reply({error:error.message,remediation:error.remediation},error.status);
    const message = action === 'cleanup' ? '原位置清理结果未确认，请刷新核对两个位置。' : uncertainCopy;
    return reply({error:message},502);
  }
}
