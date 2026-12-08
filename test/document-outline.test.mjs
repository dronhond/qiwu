import assert from 'node:assert/strict';
import test from 'node:test';
import {markdownHeadings,outlineRows,sizeHeadingLevel} from '../public/document-outline.js';

test('Markdown outline keeps separate offsets for repeated headings and skips fenced examples',()=>{
  const source=['# 目录','正文','```md','## 示例','```','','小节','-----','','## 小节 ##'].join('\n');
  assert.deepEqual(markdownHeadings(source),[
    {text:'目录',level:0,start:0},
    {text:'小节',level:1,start:source.indexOf('小节')},
    {text:'小节',level:1,start:source.lastIndexOf('## 小节')}
  ]);
});

test('hierarchy tolerates level gaps and keeps duplicate Markdown headings distinct after a text edit',()=>{
  const source='## 一\n#### 重复\n###### 深层\n#### 重复\n# 二';
  const rows=outlineRows(markdownHeadings(source));
  const shifted=outlineRows(markdownHeadings('介绍\n\n'+source));
  assert.deepEqual(rows.map(r=>r.depth),[0,1,2,1,0]);
  assert.deepEqual(rows.map(r=>r.hasChildren),[true,true,false,false,false]);
  assert.equal(rows[3].parent,rows[0].key);
  assert.notEqual(rows[1].key,rows[3].key);
  assert.deepEqual(rows.map(r=>r.key),shifted.map(r=>r.key));
});
test('size inference requires a short single-paragraph title and maps increasing point sizes to shallower levels',()=>{
  assert.equal(sizeHeadingLevel('正文',12),null);
  assert.equal(sizeHeadingLevel('小节',16),2);
  assert.equal(sizeHeadingLevel('章节',18),1);
  assert.equal(sizeHeadingLevel('总览',24),0);
  assert.equal(sizeHeadingLevel('有图\ufffc',24),null);
  assert.equal(sizeHeadingLevel('全文'.repeat(50),18),null);
});
