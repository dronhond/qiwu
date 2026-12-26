import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile, rename, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {smtpSender, validSmtpConfig} from './smtp.mjs';
import {nodeSmtpConnect} from './smtp-node.mjs';

// The local preview listens on loopback. Keep configuration separate from the user's asset namespace.
export async function localSettings(root) {
  const dir=join(root,'.settings');
  await mkdir(dir,{recursive:true,mode:0o700});
  let key=process.env.QIWU_CONFIG_KEY;
  if (!key) {
    const keyPath=join(dir,'master.key');
    try {await writeFile(keyPath,randomBytes(32).toString('base64'),{mode:0o600,flag:'wx'});}
    catch (error) {if(error.code!=='EEXIST')throw error;}
    key=(await readFile(keyPath,'utf8')).trim();
  }
  const hash = data => createHash('sha256').update(data).digest('hex');
  const pathFor = name => join(dir,hash(name)+'.record');
  let queue=Promise.resolve();
  const settings={
    async get(name) {
      let data;
      try {data=await readFile(pathFor(name));}
      catch(e){if(e.code==='ENOENT')return null;throw e;}
      return {body:new Blob([data]).stream(),etag:hash(data),text:async()=>data.toString('utf8'),arrayBuffer:async()=>new Uint8Array(data).buffer};
    },
    delete(names) {
      const remove=async()=>{
        for(const name of Array.isArray(names)?names:[names]){
          try{await unlink(pathFor(name));}catch(error){if(error.code!=='ENOENT')throw error;}
        }
      };
      const result=queue.then(remove);
      queue=result.catch(()=>{});
      return result;
    },
    put(name,value,{onlyIf}={}) {
      const save=async()=>{
        const previous=await settings.get(name);
        if (onlyIf?.get('if-none-match')==='*'&&previous)return null;
        if (onlyIf?.has('if-match')&&onlyIf.get('if-match')!=='"'+previous?.etag+'"')return null;
        const target=pathFor(name),temp=target+'.'+randomUUID()+'.tmp';
        try {await writeFile(temp,value,{mode:0o600,flag:'wx'});await rename(temp,target);}
        finally {await unlink(temp).catch(()=>{});}
        return {etag:hash(value)};
      };
      const result=queue.then(save);
      queue=result.catch(()=>{});
      return result;
    }
  };
  let bootstrap=process.env.QIWU_BOOTSTRAP_PASSWORD;
  if (!bootstrap) {
    const path=join(dir,'initial-admin.txt');
    try {await writeFile(path,randomBytes(24).toString('base64url'),{mode:0o600,flag:'wx'});}
    catch (error) {if(error.code!=='EEXIST')throw error;}
    bootstrap=(await readFile(path,'utf8')).trim();
  }
  let configured={};
  try { configured=JSON.parse((await readFile(join(dir,'mail.json'),'utf8')).replace(/^\uFEFF/,'')); }
  catch(error){ if(error.code!=='ENOENT')console.error('邮件服务配置文件读取失败，请检查 mail.json。'); }
  function profile(prefix) {
    const smtp={};
    for(const field of ['HOST','PORT','USER','PASSWORD','FROM']) {
      const name=prefix+field;
      const value=process.env[name]||configured?.[name];
      if(typeof value==='string' && value.length)smtp['QIWU_SMTP_'+field]=value;
      if(field==='PORT' && typeof value==='number')smtp.QIWU_SMTP_PORT=String(value);
    }
    return smtp;
  }
  const primary=profile('QIWU_SMTP_'),backup=profile('QIWU_SMTP_BACKUP_');
  const mail=validSmtpConfig(primary)?primary:backup;
  const relayKey=process.env.QIWU_MAIL_RELAY_KEY||configured?.QIWU_MAIL_RELAY_KEY;
  return {...mail,QIWU_MAIL_RELAY_KEY:relayKey,QIWU_SEND_MAIL:smtpSender(mail,backup,nodeSmtpConnect),
    QIWU_CONFIG_KEY:key,QIWU_BOOTSTRAP_PASSWORD:bootstrap,SETTINGS:settings};
}
