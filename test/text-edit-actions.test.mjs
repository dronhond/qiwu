import test from 'node:test';
import assert from 'node:assert/strict';
import {markdownTextEdit} from '../public/text-edit-actions.js';

function apply(value,start,end,command) {
  const {from,to,text,select}=markdownTextEdit(value,start,end,command);
  return {value:value.slice(0,from)+text+value.slice(to),select};
}
test('inline Markdown toggles preserve the Chinese selection and existing emphasis',()=>{
  const bold=apply('读栖物🎵文档',1,5,'bold');
  assert.deepEqual(bold,{value:'读**栖物🎵**文档',select:[3,7]});
  const italic=apply(bold.value,...bold.select,'italic');
  assert.equal(italic.value,'读***栖物🎵***文档');
  assert.deepEqual(apply(italic.value,...italic.select,'italic'),bold);
  const code=apply('看`例`',1,4,'code');
  assert.equal(code.value,'看`` `例` ``');
  assert.deepEqual(apply(code.value,...code.select,'code'),{value:'看`例`',select:[1,4]});
});
test('multi-line formatting excludes a trailing unselected line and replaces heading levels',()=>{
  const initial='# 起\n## 承\n结';
  const h3=apply(initial,0,9,'h3');
  assert.equal(h3.value,'### 起\n### 承\n结');
  const body=apply(h3.value,...h3.select,'h3');
  assert.equal(body.value,'起\n承\n结');
  const list=apply(body.value,...body.select,'list');
  assert.equal(list.value,'- 起\n- 承\n结');
  assert.deepEqual(apply(list.value,...list.select,'list'),body);
});
