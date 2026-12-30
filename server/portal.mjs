import { api } from './api.mjs';
import { protectData } from './http-policy.mjs';
import { organizationRoutes, authenticatedUser } from './organization.mjs';
import { projectRoutes } from './projects.mjs';
import { driveRoutes } from './drives.mjs';
import { workspaceDocumentRoutes } from './workspace-documents.mjs';
import { feishuAuthRoutes } from './feishu-auth.mjs';
import { feishuDriveRoutes } from './feishu-drive.mjs';
import { mailRelayRoute } from './mail-relay.mjs';
import { chatRoutes } from './chat.mjs';
import { docMachineEndpoint, docMetadataEndpoint, docPublicEndpoint, portalOriginAllowed } from './doc-endpoints.mjs';
import { docOAuthRoutes, docConsentRoutes, resolveDocAccessToken, docProtectedMetadataURL } from './doc-oauth.mjs';
import { documentAccessRoutes, documentMcpRoute } from './doc-access.mjs';

function denied(status, message) {
  return Response.json({error:message}, {status,headers:{'Cache-Control':'no-store'}});
}

export async function portal(request, env) {
  return protectData(await dispatch(request,env));
}

async function dispatch(request, env) {
  const url = new URL(request.url);
  if(url.pathname==='/api/internal/verification-email') return mailRelayRoute(request,env);
  if (!portalOriginAllowed(request.method,url.pathname,request.headers.get('origin'),url.origin)) {
    return denied(403, '请从当前工作台操作。');
  }
  try {
    if(docPublicEndpoint(url.pathname)){
      const path=url.pathname;
      const browser=request.headers.get('Origin')==='https://chatgpt.com' && (docMachineEndpoint(path)||docMetadataEndpoint(path));
      if(browser && request.method==='OPTIONS'){
        return new Response(null,{status:204,headers:{
          'Access-Control-Allow-Origin':'https://chatgpt.com',
          'Access-Control-Allow-Methods':docMetadataEndpoint(path)?'GET, HEAD':path==='/mcp'?'GET, HEAD, POST':'POST',
          'Access-Control-Allow-Headers':'Accept, Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name',
          'Cache-Control':'no-store',Vary:'Origin'
        }});
      }
      const response=path==='/mcp'
        ? await documentMcpRoute(request,env,await resolveDocAccessToken(request,env),docProtectedMetadataURL(request,env))
        : await docOAuthRoutes(request,env);
      if(browser){
        response.headers.set('Access-Control-Allow-Origin','https://chatgpt.com');
        response.headers.set('Access-Control-Expose-Headers','WWW-Authenticate');
        response.headers.append('Vary','Origin');
      }
      return response;
    }
    if (url.pathname.startsWith('/api/org/')) return await organizationRoutes(request, env);
    const member = await authenticatedUser(request, env);
    if (!member) return denied(401, '请登录栖物。');
    if (member.mustChangePassword) return denied(403, '请先设置自己的登录密码。');
    const organization = member.activeOrganization;
    if (!organization) return denied(403, '请先创建或加入组织。');
    if (request.headers.get('X-Qiwu-Organization') !== organization.id) {
      return denied(409, '当前组织已变化，请刷新工作台。');
    }
    const verified = new Request(request);
    verified.headers.set('oai-authenticated-user-id', member.id);
    verified.headers.delete('oai-authenticated-user-email');
    const scoped = {...env, QIWU_SESSION_IS_ADMIN:member.isAdmin,
      QIWU_ORG_ID:organization.id, QIWU_LEGACY_ORG:organization.legacy === true};
    if (url.pathname.startsWith('/api/chat/')) return await chatRoutes(verified,{...scoped,QIWU_ACTOR_NAME:member.displayName});
    if (url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/')) {
      return await projectRoutes(verified, {...scoped, QIWU_ACTOR_NAME:member.displayName,
        QIWU_PROJECT_PUBLISH:member.permissions.includes('projects.publish'),
        QIWU_PROJECT_ACCEPT:member.permissions.includes('projects.accept')});
    }
    const workspaceDocs=url.pathname==='/api/workspace-documents'||url.pathname.startsWith('/api/workspace-documents/');
    const feishuDocs=url.pathname.startsWith('/api/feishu/');
    const docAccess=url.pathname==='/api/doc-access' || url.pathname.startsWith('/api/doc-access/');
    const scope = workspaceDocs || feishuDocs || docAccess || url.pathname.startsWith('/api/docs/') ? 'documents' :
      url.pathname.startsWith('/api/repos/') ? 'repositories' : 'files';
    if (!member.isAdmin && !member.permissions.includes(scope)) return denied(403, '当前账号尚未获得此功能权限。');
    if(docAccess){
      if(['/api/doc-access/consent-info','/api/doc-access/approve'].includes(url.pathname))
        return await docConsentRoutes(verified,scoped,member);
      return await documentAccessRoutes(verified,scoped);
    }
    if (workspaceDocs) return await workspaceDocumentRoutes(verified,{...scoped,
      QIWU_ACTOR_NAME:member.displayName,QIWU_ACTOR_POSITION:member.position});
    if (feishuDocs) {
      const suffix=url.pathname.slice('/api/feishu'.length);
      return suffix==='/files' || suffix==='/create'
        ? await feishuDriveRoutes(verified,scoped,suffix)
        : await feishuAuthRoutes(verified,scoped,suffix);
    }
    if (url.pathname==='/api/drives' || url.pathname.startsWith('/api/drives/')) return await driveRoutes(verified,scoped);
    return await api(verified, scoped);
  } catch (error) {
    return denied(error.status || 503, '组织服务暂时不可用，请稍后重试。');
  }
}
