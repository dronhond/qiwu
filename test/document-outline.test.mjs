import assert from 'node:assert/strict';
import test from 'node:test';
import {markdownHeadings} from '../public/document-outline.js';

test('Markdown outline keeps separate offsets for repeated headings and skips fenced examples',()=>{
  const source=['# 目录','正文','```md','## 示例','```','','小节','-----','','## 小节 ##'].join('\n');
  assert.deepEqual(markdownHeadings(source),[
    {text:'目录',level:0,start:0},
    {text:'小节',level:1,start:source.indexOf('小节')},
    {text:'小节',level:1,start:source.lastIndexOf('## 小节')}
  ]);
});
