import {build} from 'esbuild';
import {readFile,writeFile,readdir,mkdir,stat,unlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const cwd=fileURLToPath(new URL('.',import.meta.url));
const out=path.resolve(cwd,'../public/vendor/word');
await mkdir(out,{recursive:true});
const localeModule=path.join(cwd,'editor-locales.mjs');
const result=await build({absWorkingDir:cwd,entryPoints:{editor:'entry.jsx'},outdir:out,bundle:true,
  splitting:true,chunkNames:'chunks/[name]-[hash]',assetNames:'chunks/[name]-[hash]',charset:'utf8',
  format:'esm',minify:true,metafile:true,legalComments:'eof',target:'es2022',define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{name:'editor-interface-languages',setup(builder){
    builder.onResolve({filter:/^@docx-editor\.dev\/i18n$/},args=>{
      if(args.importer!==localeModule)return {path:localeModule};
    });
  }}],
  loader:{'.svg':'dataurl','.woff2':'dataurl','.ttf':'dataurl','.wasm':'file'}});
const generated=new Set(Object.keys(result.metafile.outputs).map(file=>path.resolve(cwd,file)));
const chunks=path.join(out,'chunks');
for(const entry of await readdir(chunks,{withFileTypes:true})){
  const file=path.join(chunks,entry.name);
  if(entry.isFile() && /-[A-Z2-7]{8}\.(js|wasm)$/.test(entry.name) && !generated.has(file))await unlink(file);
}
const licenses=new Set();
for(const file of Object.keys(result.metafile.inputs)){
  if(!file.startsWith('node_modules/'))continue;
  let dir=path.dirname(path.resolve(cwd,file));
  while(dir.startsWith(path.resolve(cwd,'node_modules')+path.sep)){
    if(await stat(path.join(dir,'package.json')).then(s=>s.isFile(),()=>false)){
      for(const name of await readdir(dir)){
        if(/^(?:LICEN[SC]E(?:[._-].*)?|NOTICE(?:[._-].*)?|THIRD_PARTY_NOTICES\.md)$/i.test(name) && (await stat(path.join(dir,name))).isFile())licenses.add(path.join(dir,name));
      }
      break;
    }
    dir=path.dirname(dir);
  }
}
const bundled=path.join(cwd,'node_modules/@docx-editor.dev/core/licenses');
for(const name of await readdir(bundled))licenses.add(path.join(bundled,name));
const notices=[];
for(const file of [...licenses].sort())notices.push(path.relative(cwd,file)+'\n'+await readFile(file,'utf8'));
await writeFile(path.join(out,'LICENSES.txt'),notices.join('\n\n'));
