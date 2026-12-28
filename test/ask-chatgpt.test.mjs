import test from 'node:test';
import assert from 'node:assert/strict';
import {questionAccess,questionPrompt} from '../public/ask-chatgpt.js';

test('a document question only contains the saved title, document ID, instructions and question',()=>{
  const doc={id:'d14644d9-6337-4307-b486-83ac9572b120',title:'第 2 幕「灯塔」 "终稿"',
    content:'private body',version:76105,draft:'unsaved text',token:'private token',author:'author name'};
  const prompt=questionPrompt(doc,'  请核对第三段。  ');
  assert.match(prompt,/栖物.*fetch.*最新保存/);
  assert.ok(prompt.includes(doc.id));
  assert.ok(prompt.includes(JSON.stringify(doc.title)));
  assert.ok(prompt.endsWith('\n\n请核对第三段。'));
  assert.doesNotMatch(prompt,/private body|76105|unsaved text|private token|author name/);
  assert.equal(questionPrompt(doc,' \n '),'');
});

test('active authorization must include this document, regardless of other grants',()=>{
  const state=(...grants)=>questionAccess(grants)[0];
  const unrelated={status:'active',includesDocument:false};
  const codex={provider:'codex',status:'active',includesDocument:true};
  assert.equal(state(codex),'unlinked');
  assert.equal(state(codex,unrelated),'missing');
  assert.equal(state(),'unlinked');
  assert.equal(state(unrelated),'missing');
  assert.equal(state({status:'active'}),'missing');
  assert.equal(state({status:'active',includesDocument:'true'}),'missing');
  for(const status of ['unknown','pending','expired']){
    const grant={status,includesDocument:true};
    assert.equal(state(unrelated,grant),status);
    assert.equal(state(grant,{status:'active',includesDocument:true}),'active');
  }
  assert.equal(state({status:'unlinked',includesDocument:true}),'unlinked');
});
