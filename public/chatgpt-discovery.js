// Probe the same public, unauthenticated discovery flow used by external clients.
// Never follow a metadata URL returned by an untrusted service.
export async function checkChatGPT(base,request=fetch) {
  const root=new URL('./',base),issuer=root.href.slice(0,-1),server=issuer+'/mcp';
  const metadata=root.origin+'/.well-known/oauth-protected-resource'+new URL(server).pathname;
  const legacy=issuer+'/.well-known/oauth-protected-resource';
  const discovery=root.origin+'/.well-known/oauth-authorization-server'+root.pathname.slice(0,-1);
  const controller=new AbortController();
  const limit=setTimeout(()=>controller.abort(),8500);
  const options={cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal};
  async function get(url,reason){
    try{
      const response=await request(url,options);
      if(response.ok)return await response.json();
    }catch{}
    throw Error(reason);
  }
  try{
    const [probe,oauth]=await Promise.all([
      request(server,{...options,method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}).catch(()=>{throw Error('无法访问 MCP 服务，请检查网络或代理。');}),
      get(discovery,'未发现 OAuth 配置，请检查站点根目录下的发现路由。')
    ]);
    const challenge=probe.headers.get('www-authenticate')||'';
    const advertised=challenge.match(/\bresource_metadata="([^"]+)"/i)?.[1];
    if(probe.status!==401 || !/^Bearer\b/i.test(challenge) || ![metadata,legacy].includes(advertised))
      throw Error('入口没有返回预期的 OAuth 认证要求，请检查站点转发规则。');
    const resource=await get(advertised,'无法读取资源信息，请检查 MCP 入口和公开访问设置。');
    if(resource?.resource!==server || !Array.isArray(resource.authorization_servers) ||
       !resource.authorization_servers.includes(issuer))throw Error('文档资源地址与当前站点不一致。');
    if(oauth?.issuer!==issuer || oauth.authorization_endpoint!==issuer+'/oauth/authorize' ||
       oauth.token_endpoint!==issuer+'/oauth/token' || oauth.registration_endpoint!==issuer+'/oauth/register' ||
       !oauth.code_challenge_methods_supported?.includes('S256') ||
       !['documents.read','offline_access'].every(v=>oauth.scopes_supported?.includes(v)))
      throw Error('OAuth 配置不完整，请核对回调、注册和令牌配置。');
    return {server,oauth};
  }finally{clearTimeout(limit);controller.abort();}
}
