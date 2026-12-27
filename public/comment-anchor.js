// Positions in both editors use UTF-16. Word's model also counts hidden text and
// tracked deletions. Keep those out of quotes and context, including after edits.
function visibleOffset(paragraphs,position){
  let base=0;
  for(const p of paragraphs){
    if(p.blockId===position.blockId){
      for(const span of p.acceptedSpans){
        if(position.offset<=span.start+span.length)
          return base+span.acceptedStart+Math.max(0,position.offset-span.start);
      }
      return base+p.acceptedText.length;
    }
    base+=p.acceptedText.length+1;
  }
  return -1;
}

function modelPosition(paragraphs,offset,end){
  for(const p of paragraphs){
    if(offset<=p.acceptedText.length){
      // At a gap use the next visible run for a start and the previous run for an end.
      for(const span of p.acceptedSpans){
        const within=offset-span.acceptedStart;
        if(within<span.length || (end && within===span.length))
          return {blockId:p.blockId,offset:span.start+within};
      }
      const last=p.acceptedSpans.at(-1);
      return {blockId:p.blockId,offset:last?last.start+last.length:0};
    }
    offset-=p.acceptedText.length+1;
  }
  return null;
}

const visibleText=paragraphs=>paragraphs.map(p=>p.acceptedText).join('\n');

export function captureAnchor(body,word,version){
  let start,end,text;
  if(word){
    const range=word.api.getCommentSelection();
    if(!range)return null;
    const paragraphs=word.api.getOutlineParagraphs();
    const a=visibleOffset(paragraphs,range.anchor),b=visibleOffset(paragraphs,range.head);
    if(a<0 || b<0 || a===b)return null;
    start=Math.min(a,b);end=Math.max(a,b);
    text=visibleText(paragraphs);
  }else{
    start=body.selectionStart;end=body.selectionEnd;text=body.value;
  }
  const quote=text.slice(start,end);
  if(!quote.trim())return null;
  const prefix=text.slice(Math.max(0,start-40),start).replace(/^[\uDC00-\uDFFF]/,'');
  const suffix=text.slice(end,end+40).replace(/[\uD800-\uDBFF]$/,'');
  return {quote,prefix,suffix,start,version};
}

export function locate(text,{quote,prefix,suffix,start}){
  if(!quote)return -1;
  if(text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&
    text.startsWith(suffix,start+quote.length))return start;
  // Version changes can move the quote. Never guess between equally plausible copies.
  let index=text.indexOf(quote);
  if(index<0 || text.indexOf(quote,index+1)<0)return index;
  const context=prefix+quote+suffix,exact=text.indexOf(context);
  if(exact>=0)return text.indexOf(context,exact+1)<0?exact+prefix.length:-1;
  let best=0,match=-1,checked=0;
  while(index>=0){
    // A common character with changed context can occur millions of times.
    if(++checked>4096)return -1;
    let left=0,right=0;
    while(left<prefix.length && prefix[prefix.length-left-1]===text[index-left-1])left++;
    while(right<suffix.length && suffix[right]===text[index+quote.length+right])right++;
    const score=left+right;
    if(score>best){best=score;match=index;}
    else if(score===best)match=-1;
    index=text.indexOf(quote,index+1);
  }
  return match;
}

// Convert global quotes to model intervals once. Paging only revisits painted
// runs in the marked paragraphs, without rescanning the document or moving a caret.
function wordMarks(paragraphs,threads){
  const text=visibleText(paragraphs),ranges=[],marks=new Map();
  for(const {anchor,resolved} of threads){
    if(!anchor || resolved)continue;
    const start=locate(text,anchor);
    if(start>=0)ranges.push({start,end:start+anchor.quote.length});
  }
  ranges.sort((a,b)=>a.start-b.start);
  let base=0,i=0;
  for(const p of paragraphs){
    while(i<ranges.length && ranges[i].end<=base)i++;
    if(i===ranges.length)break;
    if(ranges[i].start<base+p.acceptedText.length){
      const pieces=[];
      for(const span of p.acceptedSpans){
        const offset=base+span.acceptedStart;
        for(let j=i;j<ranges.length && ranges[j].start<offset+span.length;j++){
          const from=span.start+Math.max(0,ranges[j].start-offset);
          const to=span.start+Math.min(span.length,ranges[j].end-offset);
          if(from<to)pieces.push({from,to});
        }
      }
      if(pieces.length)marks.set(p.blockId,{text:p.text,pieces});
    }
    base+=p.acceptedText.length+1;
  }
  return marks;
}

const runSelector='.layout-run-text[data-paragraph-id][data-start][data-end]';
const highlightName='qiwu-comments';
const noop=()=>{};

export function markWordComments(word,threads){
  const mount=word?.mount,win=mount?.ownerDocument?.defaultView;
  const registry=win?.CSS?.highlights;
  if(!threads.length || !registry || !win.Highlight || !win.StaticRange || !win.MutationObserver)return noop;
  const marks=wordMarks(word.api.getOutlineParagraphs(),threads);
  if(!marks.size)return noop;
  const highlight=new win.Highlight();
  let frame=0;
  function paint(){
    frame=0;
    highlight.clear();
    for(const run of mount.querySelectorAll(runSelector)){
      const mark=marks.get(run.dataset.paragraphId);
      if(!mark)continue;
      const start=Number(run.dataset.start),end=Number(run.dataset.end),node=run.firstChild;
      // Skip transformed fields and stale pages instead of painting the wrong text.
      if(node?.nodeType!==3 || node.nextSibling || end-start!==node.length ||
          node.data!==mark.text.slice(start,end))continue;
      for(const {from,to} of mark.pieces){
        if(to<=start || from>=end)continue;
        highlight.add(new win.StaticRange({startContainer:node,endContainer:node,
          startOffset:Math.max(0,from-start),endOffset:Math.min(end,to)-start}));
      }
    }
  }
  const hasRun=node=>node.nodeType===1 && (node.matches(runSelector) || node.querySelector(runSelector));
  const observer=new win.MutationObserver(records=>{
    if(frame)return;
    for(const record of records){
      if(record.target.matches?.(runSelector) || [...record.addedNodes,...record.removedNodes].some(hasRun)){
        frame=win.requestAnimationFrame(paint);
        break;
      }
    }
  });
  observer.observe(mount,{subtree:true,childList:true,attributeFilter:['data-start','data-end','data-paragraph-id']});
  registry.set(highlightName,highlight);
  frame=win.requestAnimationFrame(paint);
  return ()=>{
    observer.disconnect();
    win.cancelAnimationFrame(frame);
    if(registry.get(highlightName)===highlight)registry.delete(highlightName);
    highlight.clear();
  };
}

function selectText(body,start,end){
  body.focus({preventScroll:true});
  body.setSelectionRange(start,end);
  if(!body.ownerDocument)return;
  // Measure wrapping at the textarea's current width without changing its value.
  body.scrollIntoView({block:'nearest'});
  const ruler=body.cloneNode(false);
  ruler.removeAttribute('name');ruler.setAttribute('aria-hidden','true');
  ruler.tabIndex=-1;
  Object.assign(ruler.style,{position:'fixed',visibility:'hidden',height:'0',minHeight:'0',
    width:body.clientWidth+'px',boxSizing:'border-box',border:'0',overflow:'hidden'});
  ruler.value=body.value.slice(0,start)+'\u200b';
  body.after(ruler);
  body.scrollTop=Math.max(0,ruler.scrollHeight-body.clientHeight/2);
  ruler.remove();
}

export function focusAnchor(body,word,anchor){
  if(!anchor)return false;
  const paragraphs=word?.api.getOutlineParagraphs();
  const start=locate(word?visibleText(paragraphs):body.value,anchor);
  if(start<0)return false;
  const end=start+anchor.quote.length;
  if(word){
    const first=modelPosition(paragraphs,start,false),last=modelPosition(paragraphs,end,true);
    if(!first || !last || !word.api.selectCommentRange({anchor:first,head:last}))return false;
    word.mount.scrollIntoView({block:'nearest'});
  }else selectText(body,start,end);
  return true;
}
