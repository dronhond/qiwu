import assert from 'node:assert/strict';
import test from 'node:test';
import {api} from '../server/api.mjs';
import {effectiveStorageEnv, readConnection, writeConnection, writeSetting} from '../server/configuration.mjs';
import {bucketPolicy} from '../public/cos-form.js';

const appOrigin = 'https://workspace.test';
const targetHeader = 'X-Qiwu-Storage-Target';
const cos = {bucket:'shared-assets-1250000000',region:'ap-beijing',secretId:'Fixture',secretKey:'fixture-only'};

function settingsFixture() {
  const records = new Map();
  return {
    QIWU_CONFIG_KEY:Buffer.alloc(32, 3).toString('base64'),
    SETTINGS:{
      async get(path) {
        const record = records.get(path);
        return record ? {etag:record.etag, size:record.bytes.length, body:record.bytes} : null;
      },
      async put(path, bytes, {onlyIf}) {
        const old = records.get(path);
        if (old && onlyIf.has('if-none-match')) return null;
        if (onlyIf.has('if-match') && onlyIf.get('if-match') !== '"'+old?.etag+'"') return null;
        const etag = crypto.randomUUID();
        records.set(path,{etag,bytes});
        return {etag};
      }
    },
    COS_BUCKET:'old-assets-1250000000',COS_REGION:'ap-shanghai',COS_SECRET_ID:'Old',COS_SECRET_KEY:'old-fixture',
    S3_ENDPOINT:'https://fixture.invalid', S3_BUCKET:'old', BUCKET:{}
  };
}

function call(env, path, options={}) {
  const headers = new Headers(options.headers);
  headers.set('oai-authenticated-user-id','fixture-user');
  headers.set('Origin',appOrigin);
  return api(new Request(appOrigin + path,{...options,headers}),env);
}

test('only the migrated organization inherits global connections and storage bindings', async()=>{
  const env = settingsFixture();
  const legacy = {...env,QIWU_ORG_ID:'legacy',QIWU_LEGACY_ORG:true};
  const newOrg = {...env,QIWU_ORG_ID:'org-a',QIWU_LEGACY_ORG:true};
  const names = ['cos','repo-github','repo-gitee','tencent-documents'];
  for (const name of names) {
    const value = name === 'cos' ? cos : {legacyFixture:name};
    await writeSetting(env,name,value,null);
    assert.deepEqual((await readConnection(legacy,name)).value,value);
    assert.equal((await readConnection(newOrg,name)).value,null);
    assert.equal((await readConnection({...legacy,QIWU_LEGACY_ORG:false},name)).value,null);
  }
  assert.deepEqual(await effectiveStorageEnv(newOrg),{QIWU_ORG_ID:'org-a'});
  const migrated = await effectiveStorageEnv(legacy);
  assert.equal(migrated.COS_BUCKET,cos.bucket);
  assert.equal(migrated.S3_BUCKET,'old');
  assert.equal(migrated.BUCKET,env.BUCKET);
  const config = await (await call(newOrg,'/api/config/cos')).json();
  assert.deepEqual({bucket:config.bucket,region:config.region,source:config.source,configured:config.configured},
    {bucket:'',region:'',source:'none',configured:false});
  const emptyVault = await call(newOrg,'/api/files');
  assert.equal((await emptyVault.json()).backend,'unconfigured');
  assert.match(emptyVault.headers.get(targetHeader),/^[a-f0-9]{64}$/);
  for (const id of [undefined,'../legacy','']) {
    assert.equal((await call({...env,QIWU_ORG_ID:id},'/api/files')).status,403);
  }
});

test('repository and document lists use the active organization and keep independent revisions', async()=>{
  const env = settingsFixture();
  const a = {...env,QIWU_ORG_ID:'org-a'}, b = {...env,QIWU_ORG_ID:'org-b'};
  for (const provider of ['github','gitee']) {
    const key = 'repo-'+provider;
    const data = {owner:'studio-a', repo:'art',branch:'main',token:'private-fixture'};
    const revision = await writeConnection(a,key,data,null);
    const path = '/api/repos/'+provider+'/config';
    assert.equal((await (await call(a,path)).json()).slug,'studio-a/art');
    assert.equal((await (await call(b,path)).json()).configured,false);
    await assert.rejects(writeConnection(b,key,data,revision),{status:409});
    await writeConnection(b,key,{...data,owner:'studio-b'},null);
    assert.equal((await (await call(b,path)).json()).slug,'studio-b/art');
    assert.equal((await readConnection(a,key)).revision,revision);
  }
  const doc = {id:'doc-a',title:'组织 A 的文档',url:'https://docs.qq.com/doc/fixture',token:'private-fixture'};
  await writeConnection(a,'tencent-documents',{items:[doc]},null);
  const docs = await (await call(a,'/api/docs/config')).json();
  assert.deepEqual(docs.documents,[{id:doc.id,title:doc.title,url:doc.url}]);
  assert.deepEqual((await (await call(b,'/api/docs/config')).json()).documents,[]);
});

test('two organizations pointing to one bucket cannot reuse each other’s file target', async(t)=>{
  const fetch = t.mock.method(globalThis,'fetch',async()=>new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'));
  const env = settingsFixture();
  const targets = [];
  for (const id of ['org-a','org-b']) {
    const org = {...env,QIWU_ORG_ID:id};
    await writeConnection(org,'cos',cos,null);
    const list = await call(org,'/api/files');
    assert.equal(list.status,200);
    targets.push(list.headers.get(targetHeader));
    assert.equal((await list.json()).backend,'cos');
  }
  const [first,second] = targets;
  assert.notEqual(first,second);
  const b = {...env,QIWU_ORG_ID:'org-b'};
  const sign = target => call(b,'/api/cos/sign',{method:'POST',headers:{[targetHeader]:target,'Content-Type':'application/json'},
    body:JSON.stringify({operation:'download',key:'art.png'})});
  assert.equal((await sign(first)).status,409);
  for(const target of [null,first]){
    const headers={'Content-Type':'application/json'};
    if(target)headers[targetHeader]=target;
    const move=await call(b,'/api/cos/move',{method:'POST',headers,
      body:JSON.stringify({action:'prepare',source:'draft.png',destination:'完成/draft.png',size:12,modified:'2026-01-01T00:00:00Z'})});
    assert.equal(move.status,409);
  }
  assert.equal((await call(b,'/api/object?key=art.png',{method:'DELETE',headers:{[targetHeader]:first}})).status,409);
  assert.equal((await call(b,'/api/files?cursor=x',{headers:{[targetHeader]:first}})).status,409);
  assert.equal((await sign(second)).status,200);
  assert.equal(fetch.mock.callCount(),2);
});

test('CAM policy binds actions to the entered bucket, region and owner APPID',()=>{
  const resource = (bucket,region)=>JSON.parse(bucketPolicy(bucket,region)).statement[0];
  assert.deepEqual(resource('one-1250000001','ap-beijing').resource,['qcs::cos:ap-beijing:uid/1250000001:one-1250000001/*']);
  const next = resource('two-2500000000','ap-guangzhou');
  assert.deepEqual(next.resource,['qcs::cos:ap-guangzhou:uid/2500000000:two-2500000000/*']);
  assert.ok(next.action.every(action=>!action.includes('*')));
  for(const action of ['GetBucket','GetBucketVersioning','GetBucketObjectVersions','HeadObject','GetObject','PutObject','DeleteObject',
    'GetObjectACL','PutObjectACL','GetObjectTagging','PutObjectTagging','InitiateMultipartUpload',
    'UploadPart','UploadPartCopy','ListMultipartUploads','ListParts','CompleteMultipartUpload','AbortMultipartUpload']){
    assert.ok(next.action.includes('cos:'+action),action);
  }
  assert.equal(bucketPolicy('no-account','ap-beijing'),'');
  assert.equal(bucketPolicy('one-1250000001','*'),'');
});
