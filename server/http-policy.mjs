// Keep the ordinary UI, the Feishu SDK frame and data responses separate.
// Inline styles are used by the document editor. Scripts must be external.
const locked = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const common = {
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Content-Security-Policy':locked,
  'X-Frame-Options':'DENY',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), usb=(), payment=()'
};

export function assetHeaders(path, mime) {
  const headers = {
    ...common, 'Content-Type':mime, 'Cache-Control':'private, no-cache',
    'Cross-Origin-Resource-Policy':'same-origin'
  };
  if (!mime.startsWith('text/html')) return headers;
  const url = new URL(path,'https://local.invalid/');
  headers['Cross-Origin-Opener-Policy']='same-origin';
  if (url.pathname === '/feishu-editor.html') {
    headers['X-Frame-Options']='SAMEORIGIN';
    headers['Referrer-Policy']='strict-origin-when-cross-origin';
    headers['Content-Security-Policy']=[
      "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
      "script-src 'self' https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/docComponentSdk/lib/1.0.13.js",
      "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "frame-src https://*.feishu.cn",
      "connect-src https://*.feishu.cn", "img-src 'self' data: https://*.feishucdn.com", "object-src 'none'"
    ].join('; ');
  } else if (url.pathname === '/feishu-callback.html') {
    headers['Cache-Control']='private, no-store';
    headers['Content-Security-Policy']=locked+"; script-src 'self'; script-src-attr 'none'; style-src 'self'; connect-src 'self'";
  } else {
    if (url.searchParams.has('qiwu_consent') || url.searchParams.has('document')) {
      headers['Cache-Control']='no-store';
    }
    headers['Content-Security-Policy']=[
      "default-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
      "script-src 'self' 'wasm-unsafe-eval'", "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'",
      "font-src 'self' blob: data:", "img-src 'self' blob: data:", "connect-src 'self' https://*.myqcloud.com",
      "worker-src 'self'", "frame-src 'self'", "object-src 'none'"
    ].join('; ');
  }
  return headers;
}

// Preserve streaming bodies, Set-Cookie, OAuth challenges and explicit CORS responses.
export function protectData(response) {
  for (const [name,value] of Object.entries(common)) response.headers.set(name,value);
  if (!response.headers.get('Cache-Control')?.includes('no-store')) response.headers.set('Cache-Control','no-store');
  return response;
}
