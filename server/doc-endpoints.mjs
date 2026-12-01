// Only these machine endpoints accept a POST without a same-origin browser session.
export function docMachineEndpoint(path) {
  return path==='/mcp' || path==='/oauth/register' || path==='/oauth/token';
}

export function docPublicEndpoint(path) {
  return docMachineEndpoint(path) || path==='/oauth/authorize' ||
    /^\/\.well-known\/(?:oauth-authorization-server(?:\/qiwu)?|oauth-protected-resource(?:\/(?:qiwu\/)?mcp)?)$/.test(path);
}

export function portalOriginAllowed(method,path,origin,expected) {
  if(method==='GET' || method==='HEAD' || origin===expected)return true;
  return docMachineEndpoint(path) && (!origin || origin==='https://chatgpt.com');
}
