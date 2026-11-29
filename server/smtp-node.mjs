import tls from 'node:tls';
import {once} from 'node:events';
import {Duplex} from 'node:stream';

export function nodeSmtpConnect(config) {
  const host=config.QIWU_SMTP_HOST;
  if(String(config.QIWU_SMTP_PORT||'465')!=='465')throw Error('SMTP 需要隐式 TLS 端口 465。');
  const socket=tls.connect({host,port:465,servername:host,minVersion:'TLSv1.2',
    rejectUnauthorized:true,checkServerIdentity:tls.checkServerIdentity});
  const opened=once(socket,'secureConnect').then(()=>{
    if(!socket.authorized)throw Error('SMTP 证书验证失败。');
  });
  const {readable,writable}=Duplex.toWeb(socket);
  return {opened,readable,writable,close(){socket.destroy();}};
}
