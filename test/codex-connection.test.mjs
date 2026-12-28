import test from 'node:test';
import assert from 'node:assert/strict';
import {codexCommands,grantsForProvider} from '../public/document-access.js';

test('Codex commands use only the verified MCP mount and the qiwu configuration',()=>{
  for(const issuer of ['https://work.test','https://work.test/qiwu','http://127.0.0.1:3000/qiwu']){
    const base=issuer+'/?document=private&qiwu_consent=secret#codex-access';
    assert.deepEqual(codexCommands(issuer+'/mcp',base),{
      add:'codex mcp add qiwu --url '+issuer+'/mcp',
      login:'codex mcp login qiwu --scopes documents.read,offline_access'
    });
  }
});

test('Codex command generation refuses foreign, mismatched, insecure and shell-unsafe addresses',()=>{
  const base='https://work.test/qiwu/';
  for(const url of ['https://another.test/qiwu/mcp','https://work.test/mcp',base+'mcp?secret=value'])
    assert.throws(()=>codexCommands(url,base));
  for(const bad of ['http://work.test/','https://account:password@work.test/','https://work.test/qiwu;echo/',
    'https://work.test/qiwu&next/','https://work.test/$(echo)/'])
    assert.throws(()=>codexCommands(bad+'mcp',bad));
});

test('Grant management separates providers by verified metadata and keeps legacy grants with ChatGPT',()=>{
  const legacy={label:'Codex'},chatgpt={label:'Codex',provider:'chatgpt'};
  const codex={label:'ChatGPT',provider:'codex'},other={label:'ChatGPT',provider:'other'};
  const grants=[legacy,codex,chatgpt,other];
  assert.deepEqual(grantsForProvider(grants,'chatgpt'),[legacy,chatgpt]);
  assert.deepEqual(grantsForProvider(grants,'codex'),[codex]);
});
