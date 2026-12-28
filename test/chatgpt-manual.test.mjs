import test from 'node:test';
import assert from 'node:assert/strict';
import {registerChatGPTClient} from '../public/chatgpt-manual.js';

const issuer='https://work.test/qiwu',base=issuer+'/?document=private#doc-access';
const oauth={issuer,registration_endpoint:issuer+'/oauth/register',
  code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']};
const shared='https://chatgpt.com/connector_platform_oauth_redirect',personal='https://chatgpt.com/connector/oauth/';

test('Manual registration only sends public client metadata to the mounted endpoint',async()=>{
  for(const callback of [shared,personal+'AbC_9-x',personal+'a'.repeat(160)]){
    const request=async(url,options)=>{
      assert.equal(url,oauth.registration_endpoint);
      assert.equal(options.method,'POST');
      assert.equal(options.mode,'same-origin');
      assert.equal(options.credentials,'omit');
      assert.equal(options.redirect,'error');
      assert.equal(options.referrerPolicy,'no-referrer');
      assert.deepEqual(options.headers,{'Content-Type':'application/json'});
      const payload=JSON.parse(options.body);
      assert.deepEqual(payload,{client_name:'ChatGPT',redirect_uris:[callback],token_endpoint_auth_method:'none',
        response_types:['code'],grant_types:['authorization_code','refresh_token'],scope:'documents.read offline_access'});
      return Response.json({...payload,client_id:'mock-id'},{status:201});
    };
    assert.equal(await registerChatGPTClient(oauth,callback,{base,request}),'mock-id');
  }
});

test('Invalid ChatGPT callbacks and untrusted registration endpoints make no requests',async()=>{
  let calls=0;
  const request=async()=>{calls++;};
  for(const callback of ['',personal,personal+'a'.repeat(161),personal+'bad%2Fpath',shared+'/',shared+'?x',shared+'#',
    shared+' ',shared.replace('https:','http:'),shared.replace('.com/','.com.example/'),shared.replace('.com/','.com@elsewhere.test/')])
    await assert.rejects(registerChatGPTClient(oauth,callback,{base,request}),/回调 URL/);
  for(const patch of [{issuer:'https://work.test'},{registration_endpoint:'https://elsewhere.test/oauth/register'},
    {registration_endpoint:issuer+'/oauth/register?x'},{code_challenge_methods_supported:['plain']},
    {token_endpoint_auth_methods_supported:['client_secret_basic']}])
    await assert.rejects(registerChatGPTClient({...oauth,...patch},shared,{base,request}),/注册配置/);
  assert.equal(calls,0);
});

test('A mismatched registration response cannot supply a client ID',async()=>{
  for(const patch of [{client_id:''},{redirect_uris:[personal+'other']},{client_secret:'unexpected'},
    {token_endpoint_auth_method:'client_secret_post'}]){
    const request=async()=>Response.json({client_id:'mock-id',redirect_uris:[shared],
      token_endpoint_auth_method:'none',...patch},{status:201});
    await assert.rejects(registerChatGPTClient(oauth,shared,{base,request}),/注册结果/);
  }
});
