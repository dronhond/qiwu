import assert from 'node:assert/strict';
import test from 'node:test';
import {moveCosObject} from '../server/cos-move.mjs';

const partSize = 128 * 1024 ** 2;
const source = '美术/A#1 %+&.psd';
const destination = '归档/B #?%+.psd';
const modified = '2026-01-01T00:00:00.000Z';
const privateAcl = '<AccessControlPolicy><Owner><ID>owner</ID></Owner><AccessControlList><Grant><Grantee><ID>owner</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>';
const emptyTags = '<Tagging><TagSet/></Tagging>';
const cos = {COS_REGION:'ap-beijing',COS_BUCKET:'fixture-123',COS_SECRET_ID:'id',COS_SECRET_KEY:'fixture-key'};
const host = cos.COS_BUCKET + '.cos.' + cos.COS_REGION + '.myqcloud.com';
const makeResponse = (xml, status = 200, headers) => new Response(xml,{status, headers});

function fixture(t, size = 128) {
  const records = new Map();
  const env = {
    QIWU_ORG_ID:'org-a', QIWU_CONFIG_KEY:btoa('x'.repeat(32)),
    SETTINGS:{
      async get(key) {
        const rec = records.get(key);
        return rec && {etag:rec.etag,body:new Blob([rec.data]).stream()};
      },
      async put(key,data,{onlyIf}) {
        const prior = records.get(key);
        if (onlyIf.has('if-none-match') && prior) return null;
        if (onlyIf.has('if-match') && onlyIf.get('if-match') !== '"' + prior?.etag + '"') return null;
        const rec = {data,etag:crypto.randomUUID()};
        records.set(key,rec);
        return rec;
      }
    }
  };
  const objects = new Map([[source,{
    acl:privateAcl, tags:emptyTags, headers:{
      'content-length':String(size), 'last-modified':new Date(modified).toUTCString(), etag:'"original"',
      'x-cos-storage-class':'STANDARD_IA','x-cos-server-side-encryption':'AES256','x-cos-hash-crc64ecma':'9876',
      'x-cos-meta-author':'atelier','cache-control':'private','content-type':'application/octet-stream'
    }
  }]]);
  const log = [];
  const options = {version:'',failPart:false,badReceipt:false,loseDelete:false,denyDelete:false,noTagSet:false,writeCollision:false};
  function installCopy() {
    const copy = structuredClone(objects.get(source));
    copy.headers.etag = '"copied"';
    copy.headers['last-modified'] = new Date(Date.parse(modified)+5000).toUTCString();
    objects.set(destination,copy);
  }
  t.mock.method(globalThis,'fetch',async (url,request) => {
    const {hostname,pathname,searchParams:params} = new URL(url);
    assert.equal(hostname,host);
    const key = decodeURIComponent(pathname.slice(1));
    const method = request.method;
    const headers = Object.fromEntries(request.headers);
    const body = request.body;
    log.push({key,method,params,headers,body});
    assert.ok(headers.authorization);
    const rejected = options.reject?.({key,method,params,headers});
    if (rejected) return rejected;
    if (params.has('versioning')) return makeResponse('<VersioningConfiguration>' + options.version + '</VersioningConfiguration>');
    if (method === 'HEAD') return makeResponse(null,objects.has(key) ? 200 : 404,objects.get(key)?.headers);
    if (params.has('acl')) return makeResponse(objects.get(key).acl,200,options.presetAcl ? {'x-cos-acl':options.presetAcl} : {});
    if (params.has('tagging')) {
      if (options.noTagSet === 'bare') return makeResponse(null,404);
      if (options.noTagSet) return makeResponse('<Error><Code>NoSuchTagSet</Code></Error>',404);
      return makeResponse(objects.get(key).tags);
    }
    if (method === 'DELETE' && params.has('uploadId')) return makeResponse(null,204);
    if (method === 'PUT') {
      assert.equal(key,destination);
      assert.equal(headers['x-cos-copy-source-if-match'], '"original"');
      assert.equal(headers['x-cos-copy-source-if-unmodified-since'],new Date(modified).toUTCString());
      assert.equal(headers['x-cos-copy-source'], host + '/' + source.split('/').map(encodeURIComponent).join('/'));
      assert.equal(body,undefined);
      if (params.has('partNumber')) {
        if (options.failPart) return makeResponse(null,412);
        return makeResponse('<CopyPartResult><ETag>"part-' + params.get('partNumber') + '"</ETag></CopyPartResult>');
      }
      assert.equal(headers['x-cos-forbid-overwrite'],'true');
      if (options.badReceipt) return makeResponse('<Error><Code>InternalError</Code></Error>');
      if (options.writeCollision) objects.set(key,{headers:{etag:'"other"'}});
      if (objects.has(key)) return makeResponse(null,409);
      installCopy();
      return makeResponse('<CopyObjectResult><ETag>"copied"</ETag></CopyObjectResult>');
    }
    if (method === 'POST' && params.has('uploads')) {
      return makeResponse('<InitiateMultipartUploadResult><UploadId>mock-id</UploadId></InitiateMultipartUploadResult>');
    }
    if (method === 'POST' && params.has('uploadId')) {
      assert.equal(headers['x-cos-forbid-overwrite'],'true');
      if (objects.has(key)) return makeResponse(null,409);
      installCopy();
      return makeResponse('<CompleteMultipartUploadResult><ETag>"copied"</ETag></CompleteMultipartUploadResult>');
    }
    if (method === 'DELETE' && key === source) {
      if (options.denyDelete) return makeResponse(null,403);
      objects.delete(source);
      if (options.loseDelete) throw new Error('lost response');
      return makeResponse(null,204);
    }
    throw new Error('unexpected cloud request');
  });
  async function call(payload,actor='user-a',target='target') {
    const request = new Request('https://fixture.invalid/api/cos/move',{
      method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':actor},body:JSON.stringify(payload)
    });
    const res = await moveCosObject(request,env,cos,target);
    assert.equal(res.headers.get('cache-control'),'no-store');
    return {status:res.status,...await res.json()};
  }
  const start = (extra={}) => call({action:'prepare',source,destination,size,modified,etag:'"original"',...extra});
  const step = state => call({action:'step',token:state.token});
  const cleanup = state => call({action:'cleanup',token:state.token});
  async function copied(state) {
    for (let i=0; i<170 && state.phase === 'copy'; i++) state = await step(state);
    assert.equal(state.phase,'cleanup',JSON.stringify(state));
    return state;
  }
  return {objects,options,log,call,start,step,cleanup,copied};
}

test('small copy preserves access and metadata, requires confirmation, and survives replays',async t => {
  const f = fixture(t,0);
  f.options.noTagSet = true;
  const prepared = await f.start();
  assert.equal(prepared.phase,'copy');
  assert.equal((await f.call({action:'cleanup',token:prepared.token})).status,409);
  assert.equal((await f.call({action:'step',token:prepared.token},'other')).status,403);
  assert.equal((await f.call({action:'step',token:prepared.token},'user-a','other')).status,403);
  const copied = await f.copied(prepared);
  assert.equal((await f.start()).token,copied.token);
  assert.equal((await f.step(prepared)).token,copied.token);
  const writes = f.log.filter(r => r.method === 'PUT');
  assert.equal(writes.length,1);
  assert.deepEqual([writes[0].headers['x-cos-acl'],writes[0].headers['x-cos-server-side-encryption'],writes[0].headers['x-cos-storage-class']],['private','AES256','STANDARD_IA']);
  assert.equal(writes[0].headers['x-cos-metadata-directive'],'Copy');
  assert.equal(writes[0].headers['x-cos-tagging-directive'],'Copy');
  assert.ok(f.objects.has(source));
  assert.equal((await f.cleanup(copied)).phase,'done');
  const reintroduced = structuredClone(f.objects.get(destination));
  f.objects.set(source,reintroduced);
  assert.equal((await f.cleanup(copied)).phase,'done');
  assert.equal(f.objects.get(source),reintroduced);
  assert.equal(f.log.filter(r => r.method==='DELETE').length,1);
  assert.ok(f.log.every(r => !(r.method==='GET' && ![...r.params].length)));
});

test('invalid keys, stale list identity, suspended buckets and occupied destinations never copy',async t => {
  const f = fixture(t);
  for (const path of [source,'','a/','../b','a//b','x\\y','a\u0000b','x'.repeat(1025)]) assert.equal((await f.start({destination:path})).status,400);
  assert.equal((await f.start({size:20*1024**3+1})).status,413);
  assert.equal((await f.start({etag:'"updated"'})).status,409);
  f.options.version = '<Status>Suspended</Status>';
  assert.equal((await f.start()).status,409);
  f.options.version = '';
  f.objects.set(destination,f.objects.get(source));
  assert.equal((await f.start()).status,409);
  assert.ok(f.log.every(r => ['GET','HEAD'].includes(r.method)));
});

test('metadata, ACL and content changes protect source before cleanup',async t => {
  const f = fixture(t);
  const saved = f.objects.get(source);
  saved.headers['x-cos-server-side-encryption'] = 'cos/kms';
  assert.equal((await f.start()).status,409);
  saved.headers['x-cos-server-side-encryption'] = 'AES256';
  saved.acl = privateAcl.replace('FULL_CONTROL','READ');
  assert.equal((await f.start()).status,409);
  saved.acl = privateAcl;
  const copied = await f.copied(await f.start());
  const newInfo = f.objects.get(destination);
  newInfo.headers['x-cos-meta-author'] = 'edited';
  assert.equal((await f.cleanup(copied)).status,409);
  newInfo.headers['x-cos-meta-author'] = 'atelier';
  saved.headers.etag = '"replacement"';
  assert.equal((await f.cleanup(copied)).status,409);
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
});

test('HTTP 200 carrying an XML copy error cannot reach cleanup',async t => {
  const f = fixture(t);
  f.options.badReceipt = true;
  const prepared = await f.start();
  const failed = await f.step(prepared);
  assert.equal(failed.status,502);
  assert.match(failed.error,/复制文件失败.*InternalError/);
  assert.equal((await f.cleanup(prepared)).status,409);
  assert.ok(f.objects.has(source));
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
});

test('denied move preflights identify the specific action and safe request ID', async t => {
  const f = fixture(t);
  const cases = [
    [r => r.params.has('versioning'), '读取桶版本控制状态', 'cos:GetBucketVersioning'],
    [r => r.key === source && r.method === 'HEAD', '读取原文件属性', 'cos:HeadObject'],
    [r => r.params.has('acl'), '读取原文件访问控制列表', 'cos:GetObjectACL'],
    [r => r.params.has('tagging'), '读取原文件标签', 'cos:GetObjectTagging'],
    [r => r.key === destination && r.method === 'HEAD', '检查目标路径', 'cos:HeadObject']
  ];
  for (const [matches,stage,cam] of cases) {
    f.options.reject = r => matches(r) && (r.method === 'HEAD'
      ? makeResponse(null,403,{'x-cos-request-id':'req-123','x-cos-error-code':'AccessDenied'})
      : makeResponse('<Error><Code>AccessDenied</Code><RequestId>req-123</RequestId><Message>fixture-key</Message><StringToSign>private-signature</StringToSign></Error>',403));
    const failed = await f.start();
    assert.equal(failed.status,403);
    assert.equal(failed.remediation,'cos-cam-policy');
    for (const token of [stage,cam,'AccessDenied','req-123']) assert.ok(failed.error.includes(token),failed.error);
    assert.doesNotMatch(failed.error,/fixture-key|private-signature/);
    assert.ok(f.log.every(r => ['HEAD','GET'].includes(r.method)));
  }
  f.options.reject = r => r.method === 'HEAD' && makeResponse(null,403);
  const bareHead = await f.start();
  assert.equal(bareHead.remediation,'cos-cam-policy');
  assert.match(bareHead.error,/未提供具体错误码/);
  f.options.reject = r => r.params.has('versioning') && makeResponse(null,403);
  const bareGet = await f.start();
  assert.equal(bareGet.status,403);
  assert.equal(bareGet.remediation,undefined);
});

test('credentials, expiration and copy ACL failures remain distinguishable', async t => {
  const f = fixture(t);
  for (const [code,status,hint] of [
    ['SignatureDoesNotMatch',403,'签名'],['InvalidAccessKeyId',403,'SecretId'],
    ['ExpiredToken',400,'临时密钥'],['RequestTimeTooSkewed',403,'时钟']
  ]) {
    f.options.reject = () => makeResponse('<Error><Code>' + code + '</Code><RequestId>fixture-key</RequestId></Error>',status);
    const failed = await f.start();
    assert.equal(failed.status,403);
    assert.equal(failed.remediation,undefined);
    assert.ok(failed.error.includes(code) && failed.error.includes(hint));
    assert.doesNotMatch(failed.error,/fixture-key|CAM 授权/);
  }
  for (const [message,hint] of [
    ['InvalidAccessKeyId','SecretId'],['SignatureDoesNotMatch','签名'],['ExpiredToken','临时密钥'],
    ['Request has expired','时钟'],['RequestTimeTooSkewed','时钟'],['InvalidObjectState','恢复状态'],
    ['You are denied by bucket referer rule','防盗链'],['AccessForbidden','跨域']
  ]) {
    f.options.reject = () => makeResponse('<Error><Code>AccessDenied</Code><Message>' + message + '.</Message></Error>',403);
    const failed = await f.start();
    assert.equal(failed.status,403);
    assert.equal(failed.remediation,undefined);
    assert.ok(failed.error.includes(hint),failed.error);
  }
  f.options.reject = null;
  const prepared = await f.start();
  f.options.reject = r => r.method === 'PUT' && makeResponse('<Error><Code>AccessDenied</Code><Message>q-signature=hidden</Message></Error>');
  const failed = await f.step(prepared);
  assert.equal(failed.status,403);
  assert.equal(failed.remediation,'cos-cam-policy');
  assert.match(failed.error,/复制文件失败.*HTTP 200.*cos:GetObject.*cos:PutObject/);
  assert.doesNotMatch(failed.error,/q-signature/);
  const replay = await f.cleanup(prepared);
  assert.equal(replay.status,409);
  assert.equal(replay.remediation,'cos-cam-policy');
  assert.ok(f.objects.has(source));
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
});

test('multipart copy sends byte ranges and properties to COS without proxying object bytes',async t => {
  const f = fixture(t,partSize + 9);
  f.objects.get(source).tags = '<Tagging><TagSet><Tag><Key>组 别</Key><Value>A&amp;B</Value></Tag></TagSet></Tagging>';
  const copied = await f.copied(await f.start());
  const init = f.log.find(r => r.params.has('uploads'));
  assert.equal(init.headers['x-cos-tagging'],encodeURIComponent('组 别') + '=A%26B');
  assert.equal(init.headers['x-cos-meta-author'],'atelier');
  assert.equal(init.headers['x-cos-forbid-overwrite'],'true');
  assert.equal(init.headers['x-cos-server-side-encryption'],'AES256');
  assert.equal(init.headers['cache-control'],'private');
  const parts = f.log.filter(r => r.params.has('partNumber'));
  assert.deepEqual(parts.map(r => r.headers['x-cos-copy-source-range']),['bytes=0-'+(partSize-1),'bytes='+partSize+'-'+(partSize+8)]);
  const manifest = f.log.find(r => r.method === 'POST' && r.params.has('uploadId'));
  assert.match(manifest.body,/<PartNumber>2<\/PartNumber><ETag>"part-2"/);
  assert.equal(f.log.filter(r=>r.body !== undefined).length,1);
  assert.equal(copied.total,copied.completed);
  assert.equal((await f.cleanup(copied)).phase,'done');
});

test('after a COS denial, the same task can be continued and still requires explicit cleanup', async t => {
  const f = fixture(t);
  const prepared = await f.start();
  const writes = () => f.log.filter(r => r.method === 'PUT').length;
  f.options.reject = r => r.method === 'PUT' && makeResponse('<Error><Code>AccessDenied</Code></Error>',403);
  const failure = await f.step(prepared);
  assert.equal(failure.status,403);
  assert.equal(failure.remediation,'cos-cam-policy');
  assert.equal(writes(),1);
  assert.ok(f.objects.has(source) && !f.objects.has(destination));
  assert.equal((await f.cleanup(prepared)).status,409);
  assert.equal((await f.start()).token,prepared.token);
  assert.equal(writes(),1);
  f.options.reject = null;
  const afterDenial = f.log.length;
  const copied = await f.copied(prepared);
  const requests = f.log.slice(afterDenial);
  const copyIndex = requests.findIndex(r => r.method === 'PUT');
  assert.ok(requests.slice(0,copyIndex).some(r => r.params.has('versioning')));
  for (const path of [source,destination]) assert.ok(requests.slice(0,copyIndex).some(r => r.method === 'HEAD' && r.key === path));
  assert.ok(f.objects.has(source) && f.objects.has(destination));
  assert.equal(writes(),2);
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
  assert.equal((await f.cleanup(copied)).phase,'done');
});

test('resuming denied multipart copy preserves completed parts and rechecks intervening writers', async t => {
  const f = fixture(t,partSize+9);
  const upload = await f.step(await f.start());
  const onePart = await f.step(upload);
  const denyPart = r => r.params.get('partNumber') === '2' && makeResponse('<Error><Code>AccessDenied</Code></Error>',403);
  f.options.reject = denyPart;
  assert.equal((await f.step(onePart)).status,403);
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
  f.options.reject = null;
  f.objects.set(destination,{headers:{etag:'"other"'}});
  assert.equal((await f.step(onePart)).status,409);
  assert.equal(f.objects.get(destination).headers.etag,'"other"');
  const numbers = f.log.filter(r => r.params.has('partNumber')).map(r => r.params.get('partNumber'));
  assert.deepEqual(numbers,['1','2']);
  assert.ok(f.objects.has(source));
  assert.ok(f.log.filter(r => r.method === 'DELETE').every(r => r.key === destination && r.params.has('uploadId')));
});

test('20 GiB multipart can cancel, and a conflicting part is aborted at COS',async t => {
  const f = fixture(t,20 * 1024**3);
  let state = await f.step(await f.start());
  assert.equal(state.total,163);
  assert.equal((await f.call({action:'abort',token:state.token})).phase,'aborted');
  state = await f.step(await f.start());
  f.options.failPart = true;
  assert.equal((await f.step(state)).status,409);
  const deletions = f.log.filter(r => r.method === 'DELETE');
  assert.equal(deletions.length,2);
  assert.ok(deletions.every(r => r.key === destination && r.params.has('uploadId')));
  assert.ok(f.objects.has(source));
});

test('a lost delete response can be reconciled without repeating DELETE',async t => {
  const f = fixture(t);
  const copied = await f.copied(await f.start());
  f.options.loseDelete = true;
  assert.equal((await f.cleanup(copied)).status,502);
  assert.equal((await f.cleanup(copied)).phase,'done');
  assert.equal(f.log.filter(r => r.method === 'DELETE').length,1);
});

test('new confirmation is required after failed cleanup and stale tokens are read-only',async t => {
  const f = fixture(t);
  const copied = await f.copied(await f.start());
  f.options.denyDelete = true;
  const failed = await f.cleanup(copied);
  assert.equal(failed.status,403);
  assert.match(failed.error,/清理原文件.*cos:DeleteObject/);
  assert.ok(f.objects.has(source) && f.objects.has(destination));
  f.options.denyDelete = false;
  const recovered = await f.cleanup(copied);
  assert.equal(recovered.phase,'cleanup');
  assert.notEqual(recovered.token,copied.token);
  assert.equal((await f.cleanup(copied)).phase,'cleanup');
  assert.ok(f.objects.has(source));
  assert.equal((await f.cleanup(recovered)).phase,'done');
});

test('accepts the Tencent SDK default ACL header and legacy empty-tag 404',async t => {
  const f = fixture(t);
  f.options.presetAcl = 'default';
  f.options.noTagSet = 'bare';
  // An owner grant in the XML may be accompanied by the inherited ACL preset.
  const copied = await f.copied(await f.start());
  assert.equal(f.log.find(r => r.method === 'PUT').headers['x-cos-acl'],undefined);
  assert.equal((await f.cleanup(copied)).phase,'done');
});

const readGrant='<Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Group"><URI>http://cam.qcloud.com/groups/global/AllUsers</URI></Grantee><Permission>READ</Permission></Grant>';
const inheritedAcl=privateAcl.replace('</AccessControlList>',readGrant+'</AccessControlList>');

test('an explicit default ACL preserves inherited grants without applying an object ACL',async t=>{
  const f=fixture(t);
  f.objects.get(source).acl=inheritedAcl;
  for(const preset of [undefined,'private','public-read']){
    f.options.presetAcl=preset;
    assert.equal((await f.start()).status,409);
  }
  f.options.presetAcl='default';
  f.objects.get(source).acl=inheritedAcl.replace('<ID>owner</ID>','<ID></ID>');
  assert.equal((await f.start()).status,502);
  f.objects.get(source).acl=inheritedAcl;
  const copied=await f.step(await f.start());
  f.objects.get(destination).acl=privateAcl.replace('<AccessControlList>','<AccessControlList>'+readGrant);
  const verified=await f.step(copied);
  assert.equal(verified.phase,'cleanup');
  assert.equal(f.log.find(r=>r.method==='PUT').headers['x-cos-acl'],undefined);
  assert.equal((await f.cleanup(verified)).phase,'done');
});

test('different inherited grants on the target block original cleanup',async t=>{
  const f=fixture(t);
  f.options.presetAcl='default';
  f.objects.get(source).acl=inheritedAcl;
  const copied=await f.step(await f.start());
  f.objects.get(destination).acl=privateAcl;
  assert.equal((await f.step(copied)).status,409);
  assert.ok(f.objects.has(source));
  assert.equal(f.log.filter(r=>r.method==='DELETE').length,0);
});

test('a destination created between HEAD and CopyObject is not overwritten',async t => {
  const f = fixture(t);
  const prepared = await f.start();
  f.options.writeCollision = true;
  assert.equal((await f.step(prepared)).status,409);
  assert.equal(f.objects.get(destination).headers.etag,'"other"');
  assert.ok(f.objects.has(source));
  assert.ok(f.log.every(r => r.method !== 'DELETE'));
});

function versionedFixture(t,size=128,sourceVersion='src+1/=') {
  const f=fixture(t,size), histories=new Map([[source,[]],[destination,[]]]);
  const original=f.objects.get(source);
  const flags={};
  function add(key,id,marker=false){
    histories.get(key).unshift({id,marker});
    if(marker)f.objects.delete(key);
    else {
      const object=structuredClone(original);
      object.headers['x-cos-version-id']=id;
      if(key===destination)object.headers.etag='"copied"';
      f.objects.set(key,object);
    }
  }
  add(source,sourceVersion);
  f.options.version='<Status>Enabled</Status>';
  f.options.reject=({method,key,params,headers})=>{
    if(params.has('versions')){
      if(flags.noVersionList)return makeResponse('<Error><Code>AccessDenied</Code></Error>',403);
      const prefix=params.get('prefix'), entries=histories.get(prefix);
      assert.equal(params.get('max-keys'),'2');
      assert.equal(params.get('encoding-type'),'url');
      const rows=entries.slice(0,2).map(({id,marker},i)=>{
        const type=marker?'DeleteMarker':'Version';
        return '<'+type+'><Key>'+encodeURIComponent(prefix)+'</Key><VersionId>'+id+'</VersionId><IsLatest>'+(i===0)+'</IsLatest></'+type+'>';
      }).join('');
      return makeResponse('<ListVersionsResult><EncodingType>url</EncodingType><IsTruncated>'+(entries.length>2)+'</IsTruncated>'+rows+'</ListVersionsResult>');
    }
    if(method==='PUT'){
      assert.equal(headers['x-cos-copy-source'],host+'/'+source.split('/').map(encodeURIComponent).join('/')+'?versionId='+encodeURIComponent(sourceVersion));
      const copyHeaders={'x-cos-copy-source-version-id':flags.wrongReceipt?'other-source':sourceVersion};
      if(params.has('partNumber'))return makeResponse('<CopyPartResult><ETag>"part-'+params.get('partNumber')+'"</ETag></CopyPartResult>',200,copyHeaders);
      if(flags.competingDestination)add(destination,'racing-destination');
      add(destination,'copied-1');
      return makeResponse('<CopyObjectResult><ETag>"copied"</ETag><VersionId>copied-1</VersionId></CopyObjectResult>',200,copyHeaders);
    }
    if(method==='POST' && params.has('uploadId')){
      add(destination,'copied-1');
      return makeResponse('<CompleteMultipartUploadResult><ETag>"copied"</ETag></CompleteMultipartUploadResult>',200,{'x-cos-version-id':'copied-1'});
    }
    if(method==='DELETE' && key===source){
      assert.equal([...params].length,0,'history must never be permanently deleted');
      if(flags.dropBeforeDelete)throw Error('transport unavailable before send');
      if(flags.racingSource)add(source,'racing-source');
      add(source,'marker-1',true);
      if(flags.loseDelete)throw Error('response lost');
      return makeResponse(null,204,{'x-cos-version-id':'marker-1','x-cos-delete-marker':'true'});
    }
  };
  return {...f,flags,histories,add};
}

test('enabled buckets pin a small copy to the source version, verify the target and keep source history',async t=>{
  const f=versionedFixture(t);
  f.add(destination,'earlier-destination');
  f.add(destination,'prior-marker',true);
  const prepared=await f.start();
  assert.equal(prepared.versioned,true);
  const copied=await f.copied(prepared);
  const done=await f.cleanup(copied);
  assert.equal(done.phase,'done',JSON.stringify(done));
  assert.equal(done.versioned,true);
  assert.equal((await f.cleanup(copied)).phase,'done');
  assert.deepEqual(f.histories.get(source).map(x=>x.id),['marker-1','src+1/=']);
  assert.deepEqual(f.histories.get(destination).map(x=>x.id),['copied-1','prior-marker','earlier-destination']);
  assert.equal(f.log.filter(r=>r.method==='DELETE').length,1);
});

test('enabled multipart checks every source version receipt and can move an explicit historical null version',async t=>{
  const f=versionedFixture(t,partSize+1,'null');
  delete f.objects.get(source).headers['x-cos-version-id'];
  const state=await f.copied(await f.start());
  assert.equal((await f.cleanup(state)).phase,'done');
  assert.equal(f.log.filter(x=>x.params.has('partNumber')).length,2);
  assert.equal(f.histories.get(source)[1].id,'null');
});

test('versioned copies reject intervening same-content writes before copying',async t=>{
  const f=versionedFixture(t);
  const prepared=await f.start();
  f.add(source,'later-same-etag');
  assert.equal((await f.step(prepared)).status,409);
  assert.equal(f.log.filter(x=>x.method==='PUT').length,0);
});

test('mismatched source version receipts cannot authorize cleanup',async t=>{
  const f=versionedFixture(t);
  f.flags.wrongReceipt=true;
  assert.equal((await f.step(await f.start())).status,502);
  assert.equal(f.log.filter(x=>x.method==='DELETE').length,0);
});

test('a destination created in the versioned copy race stays in history and blocks cleanup',async t=>{
  const f=versionedFixture(t);
  f.flags.competingDestination=true;
  const step=await f.step(await f.start());
  assert.equal((await f.step(step)).status,409);
  assert.ok(f.objects.has(source));
  assert.equal(f.histories.get(destination)[1].id,'racing-destination');
  assert.equal(f.log.filter(x=>x.method==='DELETE').length,0);
});

test('lost soft-delete response is reconciled by marker and previous version without repeating DELETE',async t=>{
  const f=versionedFixture(t), copied=await f.copied(await f.start());
  f.flags.loseDelete=true;
  assert.equal((await f.cleanup(copied)).status,502);
  assert.equal((await f.cleanup(copied)).phase,'done');
  assert.equal(f.log.filter(x=>x.method==='DELETE').length,1);
});

test('external deletion cannot be adopted after a failed preflight; a changed target blocks source deletion',async t=>{
  const f=versionedFixture(t), copied=await f.copied(await f.start());
  f.add(source,'external-marker',true);
  assert.equal((await f.cleanup(copied)).status,409);
  assert.equal((await f.cleanup(copied)).status,409);
  f.add(destination,'same-payload-later-version');
  assert.equal((await f.cleanup(copied)).status,409);
  assert.equal(f.log.filter(x=>x.method==='DELETE').length,0);
});

test('unconfirmed versioned DELETE with the original still current needs fresh confirmation',async t=>{
  const f=versionedFixture(t), copied=await f.copied(await f.start());
  f.flags.dropBeforeDelete=true;
  assert.equal((await f.cleanup(copied)).status,502);
  f.flags.dropBeforeDelete=false;
  const recovered=await f.cleanup(copied);
  assert.equal(recovered.phase,'cleanup');
  assert.notEqual(recovered.token,copied.token);
  assert.equal((await f.cleanup(copied)).phase,'cleanup');
  assert.deepEqual(f.histories.get(source).map(v=>v.id),['src+1/=']);
  assert.equal((await f.cleanup(recovered)).phase,'done');
  assert.deepEqual(f.histories.get(source).map(v=>v.id),['marker-1','src+1/=']);
});

test('a version raced immediately before soft-delete prevents successful reconciliation and preserves all versions',async t=>{
  const f=versionedFixture(t), copied=await f.copied(await f.start());
  f.flags.racingSource=true;
  assert.equal((await f.cleanup(copied)).status,409);
  assert.equal((await f.cleanup(copied)).status,409);
  assert.deepEqual(f.histories.get(source).map(x=>x.id),['marker-1','racing-source','src+1/=']);
  assert.equal(f.log.filter(x=>x.method==='DELETE').length,1);
});

test('changing the bucket mode or denying list versions stops the write',async t=>{
  const f=versionedFixture(t);
  f.flags.noVersionList=true;
  const denied=await f.start();
  assert.equal(denied.status,403);
  assert.match(denied.error,/cos:GetBucketObjectVersions/);
  f.flags.noVersionList=false;
  const prepared=await f.start();
  f.options.version='';
  assert.equal((await f.step(prepared)).status,409);
  assert.equal(f.log.filter(x=>x.method==='PUT').length,0);
});

test('same-token concurrent operations cannot both start a write or delete',async t => {
  const f = fixture(t);
  const prepared = await f.start();
  const pair = await Promise.all([f.step(prepared),f.step(prepared)]);
  assert.ok(pair.some(r => r.status === 200));
  assert.equal(f.log.filter(r => r.method === 'PUT').length,1);
  const copied = await f.copied(pair.find(r => r.status===200));
  const cleanup = await Promise.all([f.cleanup(copied),f.cleanup(copied)]);
  assert.ok(cleanup.some(r => r.phase==='done'));
  assert.equal(f.log.filter(r => r.method === 'DELETE').length,1);
});
