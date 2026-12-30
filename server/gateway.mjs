import http from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import worker from '../dist/server/index.js';
import { localSettings } from './local-settings.mjs';
import { gatewayAddress } from './client-address.mjs';
import { docMachineEndpoint, portalOriginAllowed } from './doc-endpoints.mjs';
import { httpOptions, HttpInputError, requestURL, requestBody, rejectRequest } from './http-guard.mjs';

const origin = new URL(process.env.QIWU_ORIGIN);
if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
  throw new Error('请将 QIWU_ORIGIN 设为栖物的 HTTPS 来源。');
}
const cookiePath = process.env.QIWU_COOKIE_PATH || '/';
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(cookiePath)) throw new Error('QIWU_COOKIE_PATH 需要以 / 开头和结尾。');
const settings = await localSettings(resolve(process.env.QIWU_DATA_DIR || '.local-storage'));
const env = { ...settings, QIWU_COOKIE_PATH:cookiePath };
for (const name of ['COS_BUCKET','COS_REGION','COS_SECRET_ID','COS_SECRET_KEY','COS_SESSION_TOKEN']) {
  if (process.env[name]) env[name]=process.env[name];
}

http.createServer(httpOptions(),async (req, res) => {
  try {
    const url = requestURL(req, origin);
    if (req.headers.host !== origin.host || url.origin !== origin.origin) {
      return rejectRequest(res, 400, '工作台访问域名无效。');
    }
    const relay=url.pathname==='/api/internal/verification-email';
    if (!relay && !portalOriginAllowed(req.method,url.pathname,req.headers.origin,origin.origin)) return rejectRequest(res, 403, '请从当前工作台操作。');
    if ((url.pathname === '/api/object' && ['GET','PUT'].includes(req.method)) ||
        (url.pathname === '/api/multipart' && req.method === 'PUT')) {
      return rejectRequest(res, 405, '文件内容通过浏览器直连 COS。请刷新工作台。');
    }
    const machine=docMachineEndpoint(url.pathname);
    const headers = new Headers();
    for (const name of ['content-type', 'accept-encoding','if-none-match','origin', 'cookie', 'x-qiwu-storage-target', 'x-qiwu-organization']) {
      if (typeof req.headers[name] === 'string') headers.set(name, req.headers[name]);
    }
    if(relay) {
      for(const name of ['x-qiwu-relay-time','x-qiwu-relay-nonce','x-qiwu-relay-signature']) {
        if(typeof req.headers[name]==='string') headers.set(name,req.headers[name]);
      }
    }
    if(machine){
      for(const name of ['authorization','accept','mcp-protocol-version','mcp-method','mcp-name']){
        if(typeof req.headers[name]==='string')headers.set(name,req.headers[name]);
      }
      headers.delete('cookie');
    }
    const body=await requestBody(req,url.pathname,headers);
    const result = await worker.fetch(new Request(url, { method: req.method, headers, body }), {
      ...env,QIWU_CLIENT_ADDRESS:gatewayAddress(req.socket.remoteAddress,req.headers)
    });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) await pipeline(Readable.fromWeb(result.body), res);
    else res.end();
  } catch (error) {
    if (error instanceof HttpInputError) return rejectRequest(res,error.status,error.message);
    rejectRequest(res,500,'工作台请求失败。');
  }
}).listen(Number(process.env.PORT || 4180), '127.0.0.1', () => {
  console.log('栖物门户已启动，访问地址 ' + origin.origin + cookiePath);
});
