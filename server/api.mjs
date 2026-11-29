import { storage } from './storage.mjs';
import { moveCosObject } from './cos-move.mjs';
import { configCOS, effectiveStorageEnv, connectionOrg, SettingError } from './configuration.mjs';
import { integrationRoutes } from './integrations.mjs';
import { documentRoutes } from './documents.mjs';

async function fileStorageTarget(env) {
  let identity;
  if (env.COS_BUCKET || env.COS_REGION) {
    identity = ['cos', env.COS_BUCKET, env.COS_REGION];
  } else if (env.S3_BUCKET || env.S3_ENDPOINT) {
    const endpoint = new URL(env.S3_ENDPOINT);
    identity = ['s3', endpoint.origin, endpoint.pathname, env.S3_BUCKET, env.S3_REGION, env.S3_VIRTUAL_HOSTED === 'true'];
  } else {
    identity = env.BUCKET ? ['binding', 'BUCKET', env.LOCAL_BUCKET_DIR || ''] : ['unconfigured'];
  }
  // Bucket identity stays stable when an administrator rotates access credentials.
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([connectionOrg(env), ...identity])));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function api(request,env) {
  try {
    connectionOrg(env);
    const url = new URL(request.url);
    const path = url.pathname;
    if(path==='/api/config/cos'||path==='/api/config/cos/test') return await configCOS(request,env);
    if(path.startsWith('/api/repos/')) return await integrationRoutes(request,env);
    if(path.startsWith('/api/docs/')) return await documentRoutes(request,env);
    const storageEnv=await effectiveStorageEnv(env);
    const target = await fileStorageTarget(storageEnv);
    const expected = request.headers.get('X-Qiwu-Storage-Target') ||
      (request.method === 'GET' ? url.searchParams.get('target') : null);
    const requiresTarget = path === '/api/cos/sign' || path === '/api/cos/move' || path === '/api/object' || path === '/api/multipart' ||
      (path === '/api/files' && url.searchParams.has('cursor'));
    if ((requiresTarget || expected !== null) && expected !== target) {
      return Response.json({error:'目标存储已变化，请刷新文件库，重新选择文件后操作。'},
        {status:409,headers:{'Cache-Control':'no-store'}});
    }
    const configured=storageEnv.BUCKET||Object.keys(storageEnv).some(k=>/^(COS_|S3_)/.test(k)&&storageEnv[k]);
    if(!configured && path==='/api/files' && request.method==='GET') {
      return Response.json({backend:'unconfigured',files:[],truncated:false,cursor:null},{headers:{'Cache-Control':'no-store','X-Qiwu-Storage-Target':target}});
    }
    if (path === '/api/cos/move') return await moveCosObject(request,env,storageEnv,target);
    const result = await storage(request,storageEnv);
    if (path === '/api/files' && result.ok) result.headers.set('X-Qiwu-Storage-Target',target);
    return result;
  } catch (error) {
    if (error instanceof SettingError) return Response.json({error:error.message},{status:error.status,headers:{'Cache-Control':'no-store'}});
    return Response.json({error:'工作台服务暂时不可用，请刷新后重试。'},{status:503,headers:{'Cache-Control':'no-store'}});
  }
}
