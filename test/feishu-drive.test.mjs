import test from 'node:test';
import assert from 'node:assert/strict';
import {feishuDriveRoutes} from '../server/feishu-drive.mjs';

function driveFixture(t) {
  const member = {
    accessToken:'fixture-user-access-token', openId:'open-fixture', appId:'cli_fixture',
    bindingId:'connection-a', rootToken:'teamRoot', folderUrl:'https://fixture.feishu.cn/drive/folder/teamRoot'
  };
  const env = {QIWU_ORG_ID:'org-a', QIWU_CONFIG_KEY:btoa('k'.repeat(32))};
  const pages = new Map();
  const calls = [];
  const mock = t.mock.method(globalThis,'fetch',async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin,'https://open.feishu.cn');
    assert.equal(options.headers.Authorization,'Bearer ' + member.accessToken);
    assert.equal(options.redirect,'error');
    const body = options.body && JSON.parse(options.body);
    const parent = body?.folder_token || url.searchParams.get('folder_token');
    const page = url.searchParams.get('page_token') || '';
    calls.push({path:url.pathname, parent, page, body});
    let data;
    if (url.pathname === '/open-apis/drive/v1/files') {
      data = pages.get(parent + ':' + page);
      assert.ok(data, 'unexpected folder/page '+parent+':'+page);
    } else if (url.pathname === '/open-apis/drive/v1/files/create_folder') {
      data = {token:'newFolder',url:'https://other.example/fake'};
    } else if (url.pathname === '/open-apis/docx/v1/documents') {
      data = {document:{document_id:'newDoc',title:body.title}};
    } else assert.fail('unexpected path');
    return Response.json({code:0,data});
  });
  async function call(suffix='/files', {folder,cursor,body,actor='qiwu-a'} = {}) {
    const url = new URL('https://qiwu.example/api/feishu' + suffix);
    if (folder !== undefined) url.searchParams.set('folder',folder);
    if (cursor !== undefined) url.searchParams.set('cursor',cursor);
    const headers = {'oai-authenticated-user-id':actor,'content-type':'application/json'};
    const request = new Request(url, {method:body ? 'POST' : 'GET', headers, body:body ? JSON.stringify(body) : undefined});
    const response = await feishuDriveRoutes(request,env,suffix,async()=>member);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const result = await response.json();
    assert.ok(!JSON.stringify(result).includes(member.accessToken));
    return {status:response.status, ...result};
  }
  function item(type,token,parent='teamRoot') {
    return {type,token,name:'名称 '+token,parent_token:parent,url:'https://unrelated.example/' + token};
  }
  pages.set('teamRoot:',{files:[item('folder','sub'),item('docx','directDoc')],has_more:true,next_page_token:'page2'});
  pages.set('teamRoot:page2',{files:[item('folder','laterFolder')],has_more:false});
  pages.set('sub:',{files:[item('folder','nested','sub')],has_more:false});
  pages.set('nested:',{files:[],has_more:false});
  pages.set('laterFolder:',{files:[],has_more:false});
  return {env, member, pages, calls, mock, call, item};
}

test('lists only direct items, preserves paging and only issues tenant URLs',async t=>{
  const {call,item,pages,calls}=driveFixture(t);
  pages.get('teamRoot:').files.push(item('shortcut','alias'),item('file','outside','anotherRoot'),
    item('folder','../bad'),{...item('folder','alias2'),shortcut_info:{target_token:'anotherFolder'}});
  const first=await call();
  assert.equal(first.status,200);
  assert.equal(first.items.length,2);
  assert.equal(first.items[1].url,'https://fixture.feishu.cn/docx/directDoc');
  assert.equal(calls[0].parent,'teamRoot');
  const second=await call('/files',{cursor:first.nextCursor});
  assert.equal(second.status,200);
  assert.equal(second.nextCursor,null);
  assert.equal(calls.at(-1).page,'page2');
  assert.equal((await call('/files',{folder:second.items[0].ref})).status,200);
  assert.deepEqual(calls.slice(-2).map(c=>[c.parent,c.page]),[['teamRoot','page2'],['laterFolder','']]);
  assert.equal((await call('/files',{folder:first.items[0].ref,cursor:first.nextCursor})).status,409);
});

test('directory and cursor references cannot be forged, substituted or shared across membership boundaries',async t=>{
  const {env,member,call,calls}=driveFixture(t);
  const first=await call();
  const ref=first.items[0].ref, cursor=first.nextCursor;
  for (const refValue of ['outsideFolder',first.items[1].ref,cursor,(ref[0]==='A'?'B':'A')+ref.slice(1)]) {
    assert.equal((await call('/files',{folder:refValue})).status,409);
  }
  assert.equal((await call('/files',{cursor:ref})).status,409);
  assert.equal((await call('/files',{folder:ref,actor:'qiwu-b'})).status,409);
  for (const [state,key] of [[env,'QIWU_ORG_ID'],[member,'openId'],[member,'bindingId'],[member,'rootToken'],[member,'appId']]) {
    const prior=state[key]; state[key]='changed';
    assert.equal((await call('/files',{folder:ref})).status,409);
    assert.equal((await call('/files',{cursor})).status,409);
    state[key]=prior;
  }
  assert.equal(calls.length,1);
});

test('preserves only exact Feishu tenant resource URLs and discards credentials, ports, query parameters and fragments',async t=>{
  const {call,pages,item}=driveFixture(t);
  const candidates=[
    'https://shared-team.feishu.cn/docx/sharedDoc?tracking=ignored#section',
    'http://shared-team.feishu.cn/docx/sharedDoc',
    'https://member@shared-team.feishu.cn/docx/sharedDoc',
    'https://shared-team.feishu.cn:443/docx/sharedDoc',
    'https://sub.shared-team.feishu.cn/docx/sharedDoc',
    'https://shared-team.feishu.cn.evil.example/docx/sharedDoc',
    'https://shared-team.feishu.cn/drive/folder/sharedDoc',
    'https://shared-team.feishu.cn/docx/anotherDoc',
    'https://shared-team.feishu.cn/irrelevant/../docx/sharedDoc'
  ];
  for (const [i,url] of candidates.entries()) {
    pages.set('teamRoot:',{files:[{...item('docx','sharedDoc'),url}],has_more:false});
    const result=await call();
    assert.equal(result.items[0].url,'https://'+(i===0?'shared-team':'fixture')+'.feishu.cn/docx/sharedDoc');
  }
});

test('rechecks the full ancestry before listing or writing after an independent folder move',async t=>{
  const {call,pages,calls}=driveFixture(t);
  const first=await call();
  const sub=await call('/files',{folder:first.items[0].ref});
  assert.equal(sub.status,200);
  const folder=sub.items[0].ref;
  assert.equal((await call('/files',{folder})).status,200);
  pages.set('teamRoot:',{files:[],has_more:false});
  calls.length=0;
  assert.equal((await call('/files',{folder})).status,409);
  assert.equal((await call('/create',{body:{folder,type:'docx',name:'不应创建'}})).status,409);
  assert.deepEqual(calls.map(c=>c.parent),['teamRoot','teamRoot']);
});

test('creates folders and rich documents in the selected team folder with the official APIs',async t=>{
  const {call,calls}=driveFixture(t);
  const folder=(await call()).items[0].ref;
  const doc=await call('/create',{body:{folder,type:'docx',name:'  分镜设计  '}});
  assert.equal(doc.status,201);
  assert.deepEqual(calls.at(-1).body,{folder_token:'sub',title:'分镜设计'});
  assert.equal(calls.at(-1).path,'/open-apis/docx/v1/documents');
  assert.equal(doc.item.url,'https://fixture.feishu.cn/docx/newDoc');
  const created=await call('/create',{body:{folder:null,type:'folder',name:'美术资料'}});
  assert.equal(created.status,201);
  assert.equal(created.item.url,'https://fixture.feishu.cn/drive/folder/newFolder');
  assert.deepEqual(calls.at(-1).body,{folder_token:'teamRoot',name:'美术资料'});
  assert.equal(calls.at(-1).path,'/open-apis/drive/v1/files/create_folder');
  const count=calls.length;
  for (const body of [{type:'other',name:'x'},{type:'folder',name:'中'.repeat(86)},
    {type:'docx',name:'z'.repeat(801)},{type:'docx',name:'\n '},{type:'folder',name:'bad\u0000name'}]) {
    assert.equal((await call('/create',{body})).status,400);
  }
  assert.equal((await call('/create',{body:{type:'folder',name:'x',folder:'anotherRoot'}})).status,409);
  assert.equal(calls.length,count);
});

test('provides actionable permission and uncertain creation errors without leaking upstream tokens or retrying writes',async t=>{
  const {call,mock,member}=driveFixture(t);
  mock.mock.mockImplementation(()=>Response.json({code:1061004,msg:member.accessToken},{status:403}));
  assert.equal((await call()).status,403);
  mock.mock.mockImplementation(()=>Response.json({code:99991401,msg:member.accessToken},{status:400}));
  const restricted=await call();
  assert.equal(restricted.status,403);
  assert.match(restricted.error,/IP 白名单/);
  mock.mock.mockImplementation(()=>{throw Error(member.accessToken);});
  const result=await call('/create',{body:{type:'docx',name:'草稿'}});
  assert.equal(result.status,502);
  assert.match(result.error,/刷新目录/);
  assert.equal(mock.mock.callCount(),3);
});
