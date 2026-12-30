import { readdir, readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const types = {wasm:'application/wasm',html:'text/html; charset=utf-8', css:'text/css; charset=utf-8', js:'text/javascript; charset=utf-8', json:'application/json',webp:'image/webp',png:'image/png', jpg:'image/jpeg',svg:'image/svg+xml',gpl:'application/octet-stream',ase:'application/octet-stream'};
const assets = Object.create(null);
for (const filename of await readdir('public',{recursive:true,withFileTypes:true})) {
  if (!filename.isFile() || filename.name.startsWith('.')) continue;
  const file = path.join(filename.parentPath, filename.name);
  const key = '/' + path.relative('public',file).split(path.sep).map(encodeURIComponent).join('/');
  const mime = types[path.extname(file).slice(1)] || 'application/octet-stream';
  const bytes=await readFile(file);
  const digest=createHash('sha256').update(bytes).digest('hex');
  const compress=bytes.length>=512 && (key.startsWith('/vendor/word/') || /\.(?:js|css|html|svg|json)$/.test(key));
  const payload=compress?gzipSync(bytes,{level:9}):bytes;
  assets[key]=[mime,payload.toString('base64'),compress?'gzip':null,digest];
}
for(const name of ['/index.html','/style.css','/entry.js','/app.js','/welcome.js','/welcome.css','/studio.css','/breeze.svg',...['file','project','folder','chat'].flatMap(id=>['/tour/'+id+'-desktop.webp','/tour/'+id+'-mobile.webp']),'/hero.webp','/cos-form.js','/cos-file-actions.js','/cos-direct.js','/connections.js','/documents.js','/workspace-documents.js','/workspace-documents.css','/feishu-callback.html','/feishu-callback.js','/feishu-editor.html','/feishu-editor.js','/feishu-documents.js','/feishu-documents.css','/document-folders.js','/document-folders.css','/word-editor.js','/word-storage.js','/vendor/word/editor.js','/vendor/word/editor.css','/document-files.js','/vendor/jszip.min.js','/connections.css','/documents.css','/drives.js','/drives.css','/org-context.js','/chat.js','/chat.css','/presence.js','/projects.js','/projects.css','/sidebar.js','/workspace-switcher.js','/invitations.js','/motion.css']) {
  if(!assets[name]) throw Error('缺少网页资源 ' + name);
}
await mkdir('dist/server',{recursive:true});
await mkdir('dist/.openai',{recursive:true});
// The hosting entrypoint is one ES module. Keep module internals isolated and preserve named imports.
const modules = ['./client-address.mjs','./input.mjs','./http-policy.mjs','./storage.mjs','./configuration.mjs','./email-provider.mjs','./mail-relay.mjs','./email.mjs','./integrations.mjs','./documents.mjs','./cos-move.mjs','./api.mjs','./organization.mjs','./chat.mjs','./projects.mjs','./drives.mjs','./word-parts.mjs','./document-folders.mjs','./doc-collaboration.mjs','./workspace-documents.mjs','./feishu-auth.mjs','./feishu-drive.mjs','./doc-endpoints.mjs','./word-text.mjs','./doc-access.mjs','./doc-oauth.mjs','./portal.mjs'];
const output = ['const parts = Object.create(null);', 'parts["./assets.mjs"] = {assets:'+JSON.stringify(assets)+'};'];
function linkImports(source) {
  return source.replace(/^import\s+(\{[^}]+\})\s+from\s+['"]([^'"]+)['"];?\s*$/gm,
    (_,names,from)=>'const '+names+' = parts['+JSON.stringify(from)+'];\n');
}
for(const name of modules){
  const source=linkImports(await readFile(path.join('server',name),'utf8'));
  const names=[...source.matchAll(/^export (?:async )?(?:function|class|const) (\w+)/gm)].map(match=>match[1]);
  output.push('parts['+JSON.stringify(name)+'] = (()=>{\n'+source.replace(/^export /gm,'')+'\nreturn {'+names.join(',')+'};\n})();');
}
output.push(linkImports(await readFile('server/worker.mjs','utf8')));
await writeFile('dist/server/index.js',output.join('\n'));
try { await copyFile('.openai/hosting.json','dist/.openai/hosting.json'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
console.log('已构建工作台和 ' + Object.keys(assets).length + ' 项资源。');
