export const chatGPTScopes='documents.read offline_access';

// Match the server allowlist exactly. Never normalize a different URI into an allowed one.
export function validChatGPTCallback(value){
  return typeof value==='string'&&/^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,160})$/.test(value)&&new URL(value).href===value;
}

export async function registerChatGPTClient(oauth,callback,{base=location.href,request=fetch}={}){
  if(!validChatGPTCallback(callback))throw Error('请原样粘贴 ChatGPT 显示的回调 URL。');
  const issuer=new URL('./',base).href.slice(0,-1);
  if(oauth?.issuer!==issuer||oauth.registration_endpoint!==issuer+'/oauth/register'||
     !oauth.code_challenge_methods_supported?.includes('S256')||!oauth.token_endpoint_auth_methods_supported?.includes('none'))
    throw Error('注册配置不匹配，请重新检测。');

  // ChatGPT generates the S256 challenge later, at authorization time.
  const payload={client_name:'ChatGPT',redirect_uris:[callback],token_endpoint_auth_method:'none',
    response_types:['code'],grant_types:['authorization_code','refresh_token'],scope:chatGPTScopes};
  let response,data;
  try{
    response=await request(oauth.registration_endpoint,{method:'POST',mode:'same-origin',credentials:'omit',
      redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    data=await response.json();
  }catch{throw Error('无法连接注册服务，请检查网络后重试。');}
  if(response.status!==201){
    if(data?.error==='invalid_redirect_uri')throw Error('回调 URL 未通过验证，请从 ChatGPT 重新复制。');
    throw Error('注册失败（HTTP '+response.status+'），请重新检测后再试。');
  }
  if(typeof data?.client_id!=='string'||!data.client_id.trim()||data.client_id.length>8192||
     data.token_endpoint_auth_method!=='none'||'client_secret' in data||
     !Array.isArray(data.redirect_uris)||data.redirect_uris.length!==1||data.redirect_uris[0]!==callback)
    throw Error('注册结果与当前配置不匹配，请重新检测。');
  return data.client_id;
}
