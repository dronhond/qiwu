// Source selection belongs at the hosting boundary. A header alone is never
// evidence that an incoming Request was delivered by a Cloudflare edge.
export function clientAddress(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 45 || /[^0-9a-f.:]/i.test(raw)) return null;
  if (!raw.includes(':')) {
    const bytes=raw.split('.');
    if (bytes.length!==4 || bytes.some(part=>!/^(?:0|[1-9]\d{0,2})$/.test(part) || +part>255)) return null;
    return ['0','127'].includes(bytes[0]) ? null : raw;
  }
  let address;
  try { address=new URL('http://['+raw+']/').hostname.slice(1,-1); }
  catch { return null; }
  // Loopback proxies and the cross-zone Worker address identify a service,
  // not an individual visitor. Normalize IPv4-mapped IPv6 before filtering.
  if (['::','::1','2a06:98c0:3600::103'].includes(address)) return null;
  const mapped=/^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (!mapped) return address;
  const high=parseInt(mapped[1],16), low=parseInt(mapped[2],16);
  return clientAddress([high>>8,high&255,low>>8,low&255].join('.'));
}

export function workerAddress(request, env) {
  const supplied=clientAddress(env.QIWU_CLIENT_ADDRESS);
  if (supplied) return supplied;
  if (!request.cf || typeof request.cf!=='object' || Array.isArray(request.cf)) return null;
  return clientAddress(request.headers.get('CF-Connecting-IP'));
}

export function gatewayAddress(peer, headers) {
  // The gateway listens only on loopback. The local proxy must overwrite
  // X-Qiwu-Client. Never consume browser Forwarded / X-Forwarded-For values.
  if (peer==='127.0.0.1' || peer==='::1' || peer==='::ffff:127.0.0.1') {
    return clientAddress(headers['x-qiwu-client']);
  }
  return clientAddress(peer);
}
