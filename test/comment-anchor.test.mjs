import test from 'node:test';
import assert from 'node:assert/strict';
import {captureAnchor,focusAnchor,locate,markWordComments} from '../public/comment-anchor.js';

function textarea(value,start=0,end=0){
  return {value,selectionStart:start,selectionEnd:end,focus(){},
    setSelectionRange(a,b){this.selectionStart=a;this.selectionEnd=b;}};
}
function wordEditor(paragraphs,selection){
  return {mount:{scrollIntoView(){}},api:{
    getOutlineParagraphs:()=>paragraphs,getCommentSelection:()=>selection,
    selectCommentRange(range){selection=range;return true;}
  }};
}
function paragraph(blockId,text){
  return {blockId,text,acceptedText:text,acceptedSpans:[{start:0,length:text.length,acceptedStart:0}]};
}

test('text and Markdown anchors use exact UTF-16 offsets and preserve emoji in clipped context',()=>{
  const before='## 👋'+'字'.repeat(39),after='文'.repeat(39)+'💡',quote='段落\n\t**加粗**';
  const body=textarea(before+quote+after,before.length,before.length+quote.length);
  const anchor=captureAnchor(body,null,2);
  assert.deepEqual(anchor,{quote,prefix:'字'.repeat(39),suffix:'文'.repeat(39),start:before.length,version:2});
  const changed='新版\n'+body.value;
  body.value=changed;
  assert.equal(focusAnchor(body,null,anchor),true);
  assert.equal(body.selectionStart,changed.indexOf(quote));
  assert.equal(body.value.slice(body.selectionStart,body.selectionEnd),quote);
  assert.equal(body.value,changed);
  assert.equal(captureAnchor(textarea('正文',1,1),null,2),null);
  assert.equal(captureAnchor(textarea(' \n',0,2),null,2),null);
});

test('a repeated quote follows its context and ambiguous or deleted text leaves the caret alone',()=>{
  const source='第一节 正文\n第二节 正文',start=source.lastIndexOf('正文');
  const body=textarea(source,start,start+2);
  const anchor=captureAnchor(body,null,1);
  body.value='目录\n'+source+'\n尾注';
  assert.ok(focusAnchor(body,null,anchor));
  assert.equal(body.selectionStart,body.value.lastIndexOf('正文'));
  for(const text of ['甲正文乙正文','已删除']){
    const changed=textarea(text,1,1);
    assert.equal(focusAnchor(changed,null,anchor),false);
    assert.equal(changed.selectionStart,1);
    assert.equal(changed.selectionEnd,1);
  }
});

test('Word selection supports backward and cross-paragraph ranges after a package reload',()=>{
  const first=paragraph('first','开头📄'),last=paragraph('last','第二段结束');
  const selected={anchor:{blockId:'last',offset:3},head:{blockId:'first',offset:2}};
  const anchor=captureAnchor(null,wordEditor([first,last],selected),7);
  assert.deepEqual(anchor,{quote:'📄\n第二段',prefix:'开头',suffix:'结束',start:2,version:7});
  const reloaded=wordEditor([paragraph('n1','新段'),paragraph('n2',first.text),paragraph('n3',last.text)],null);
  assert.ok(focusAnchor(null,reloaded,anchor));
  assert.deepEqual(reloaded.api.getCommentSelection(),{anchor:{blockId:'n2',offset:2},head:{blockId:'n3',offset:3}});
  assert.equal(captureAnchor(null,wordEditor([first],null),1),null);
  assert.equal(captureAnchor(null,wordEditor([first],selected),1),null);
});

test('Word hidden and deleted runs never enter a quote or context; selection stays on visible text',()=>{
  const p={blockId:'x',text:'前隐藏正文删后',acceptedText:'前正文后',acceptedSpans:[
    {start:0,acceptedStart:0,length:1},{start:3,acceptedStart:1,length:2},{start:6,acceptedStart:3,length:1}
  ]};
  const selection={anchor:{blockId:'x',offset:3},head:{blockId:'x',offset:5}};
  const word=wordEditor([p],selection);
  const anchor=captureAnchor(null,word,4);
  assert.deepEqual(anchor,{quote:'正文',prefix:'前',suffix:'后',start:1,version:4});
  assert.ok(focusAnchor(null,word,anchor));
  assert.deepEqual(word.api.getCommentSelection(),selection);
  word.api.selectCommentRange=()=>false;
  assert.equal(focusAnchor(null,word,anchor),false);
});

test('Word marks only painted, visible quote fragments and repaints virtual pages without reading again',()=>{
  const p={blockId:'p',text:'前删正文',acceptedText:'前正文',acceptedSpans:[
    {start:0,acceptedStart:0,length:1},{start:2,acceptedStart:1,length:2}
  ]};
  const q=paragraph('q','下一段');
  const selection={anchor:{blockId:'p',offset:0},head:{blockId:'q',offset:2}};
  const word=wordEditor([p,q],selection);
  const anchor=captureAnchor(null,word,1);
  assert.equal(locate('前正文\n下一段',anchor),0);
  let nextFrame,change,detached=false;
  const registry=new Map();
  const win={CSS:{highlights:registry},Highlight:Set,
    StaticRange:class {constructor(range){Object.assign(this,range);}},
    MutationObserver:class {
      constructor(callback){change=callback;}
      observe(){}
      disconnect(){detached=true;}
    },
    requestAnimationFrame(fn){nextFrame=fn;return 1;},
    cancelAnimationFrame(){nextFrame=null;}
  };
  const run=(id,start,data)=>({dataset:{paragraphId:id,start,end:start+data.length},
    firstChild:{nodeType:3,data,length:data.length},nodeType:1,matches:()=>true});
  let visible=[run('p',0,'前删正文')];
  word.mount.ownerDocument={defaultView:win};
  word.mount.querySelectorAll=()=>visible;
  const cleanup=markWordComments(word,[{anchor},{anchor:null},{anchor:{...anchor,quote:'下一段'},resolved:true}]);
  word.api.getOutlineParagraphs=()=>assert.fail('repaint rescanned the Word document');
  const fragments=()=>[...registry.get('qiwu-comments')].map(r=>r.startContainer.data.slice(r.startOffset,r.endOffset));
  nextFrame();
  assert.deepEqual(fragments(),['前','正文']);
  visible=[run('q',0,'下'),run('q',1,'一段'),run('q',0,'错误')];
  change([{target:{},addedNodes:visible,removedNodes:[]}]);
  nextFrame();
  assert.deepEqual(fragments(),['下','一']);
  assert.equal(word.api.getCommentSelection(),selection);
  cleanup();
  assert.equal(registry.size,0);
  assert.equal(detached,true);
  assert.equal(nextFrame,null);
});

test('Word highlighting degrades without the CSS API and does not read document content',()=>{
  const word={mount:{ownerDocument:{defaultView:{}}},api:{}};
  assert.doesNotThrow(()=>markWordComments(word,[{anchor:{quote:'无支持'}}])());
});
