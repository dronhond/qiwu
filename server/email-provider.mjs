import {SettingError} from './configuration.mjs';

export const smtpAuthRejected='smtp_auth_rejected';

export function emailReady(env) {
  const smtp=['QIWU_SMTP_HOST','QIWU_SMTP_USER','QIWU_SMTP_PASSWORD','QIWU_SMTP_FROM'].every(key=>typeof env[key]==='string' && env[key].length>0) &&
    String(env.QIWU_SMTP_PORT || '465')==='465';
  return typeof env.QIWU_SEND_MAIL==='function' && (smtp || env.QIWU_RELAY_SENDER===true);
}
export async function sendEmailCode(env,to,code,purpose) {
  if(!emailReady(env)) throw new SettingError(503,'邮件服务暂未就绪，请稍后再试。');
  try { await env.QIWU_SEND_MAIL({to,code,purpose}); }
  catch (cause) {
    if(cause?.code===smtpAuthRejected){
      throw Object.assign(new SettingError(503,'邮件服务未能通过发件认证，请联系管理员检查邮箱授权。'),{code:smtpAuthRejected});
    }
    if(env.QIWU_RELAY_SENDER===true && cause instanceof SettingError && cause.status===429)throw cause;
    throw new SettingError(503,'验证码邮件暂未发送成功，请稍后重试。');
  }
}
