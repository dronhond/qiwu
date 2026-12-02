// Only these machine endpoints accept a POST without a same-origin browser session.
export function docMachineEndpoint(path) {
  return path==='/mcp' || path==='/oauth/register' || path==='/oauth/token';
}

export function docMetadataEndpoint(path) {
  return /^\/\.well-known\/(?:oauth-authorization-server(?:\/qiwu)?|oauth-protected-resource(?:\/(?:qiwu\/)?mcp)?)$/.test(path);
}

export function docPublicEndpoint(path) {
  return docMachineEndpoint(path) || path==='/oauth/authorize' || docMetadataEndpoint(path);
}

export function portalOriginAllowed(method,path,origin,expected) {
  if(method==='GET' || method==='HEAD' || origin===expected)return true;
  if(method==='OPTIONS' && docMetadataEndpoint(path))return origin==='https://chatgpt.com';
  return docMachineEndpoint(path) && (!origin || origin==='https://chatgpt.com');
}
