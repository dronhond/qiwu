// Offsets refer to the textarea value, whose line breaks are normalized to LF.
export function markdownHeadings(source) {
  const headings=[];
  let offset=0, fence='', paragraph=null;
  for(const line of source.split('\n')) {
    const start=offset;
    offset+=line.length+1;
    if(fence){
      const end=/^ {0,3}([~\x60]+)[ \t]*$/.exec(line);
      if(end && end[1].startsWith(fence) && [...end[1]].every(c=>c===fence[0]))fence='';
      continue;
    }
    const opening=/^ {0,3}(\x60{3,}(?!\x60)[^\x60]*|~{3,}.*)$/.exec(line);
    if(opening){
      fence=opening[1].match(/^(?:\x60+|~+)/)[0];paragraph=null;continue;
    }
    const atx=/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    if(atx){
      const text=(atx[2]??'').replace(/(?:^|[ \t]+)#+[ \t]*$/,'').trim();
      if(text)headings.push({text,level:atx[1].length-1,start});
      paragraph=null;continue;
    }
    const underline=/^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if(underline && paragraph){
      headings.push({text:paragraph.lines.join(' '),level:underline[1][0]==='='?0:1,start:paragraph.start});
      paragraph=null;continue;
    }
    if(!line.trim() || /^(?: {4}|\t)|^ {0,3}(?:>|[-+*][ \t]|\d+[.)][ \t]|-{3,}[ \t]*$|\*{3,}[ \t]*$|_{3,}[ \t]*$)/.test(line)){
      paragraph=null;continue;
    }
    paragraph??={start,lines:[]};
    paragraph.lines.push(line.trim());
  }
  return headings;
}

function jumpToLine(body,start){
  body.focus();
  body.setSelectionRange(start,start);
  // Measure the wrapped prefix at the actual editing width. Counting LF alone
  // scrolls to the wrong heading when a paragraph wraps on a narrow screen.
  const ruler=body.cloneNode(false);
  ruler.removeAttribute('name');ruler.setAttribute('aria-hidden','true');
  ruler.tabIndex=-1;
  Object.assign(ruler.style,{position:'fixed',visibility:'hidden',height:'0',minHeight:'0',
    width:body.clientWidth+'px',boxSizing:'border-box',border:'0',overflow:'hidden'});
  ruler.value=body.value.slice(0,start)+'\u200b';
  body.after(ruler);
  const style=getComputedStyle(body);
  body.scrollTop=ruler.scrollHeight-parseFloat(style.lineHeight)-parseFloat(style.paddingBottom)-parseFloat(style.paddingTop);
  ruler.remove();
}

export function bindDocumentOutline(panel,body,format,currentWord) {
  const nav=panel.querySelector('nav');
  let frame=0;
  function draw(){
    frame=0;
    if(!panel.isConnected || panel.hidden || !panel.open)return;
    const word=currentWord();
    const headings=word?word.api.getOutline():markdownHeadings(body.value);
    const list=document.createDocumentFragment();
    for(const heading of headings){
      const item=document.createElement('button');
      item.type='button';item.textContent=heading.text||'无标题';
      item.style.setProperty('--outline-level',heading.level);
      item.onclick=()=>{
        if(word){
          if(currentWord()!==word)return;
          word.mount.scrollIntoView({block:'nearest'});
          word.api.jumpToHeading(heading.blockId);
        }else jumpToLine(body,heading.start);
      };
      list.append(item);
    }
    if(!headings.length){
      const hint=document.createElement('p');
      hint.textContent=word?'为段落应用标题样式后，可在这里跳转。':'使用 Markdown 标题（如 # 一级标题）后，可在这里跳转。';
      list.append(hint);
    }
    nav.replaceChildren(list);
  }
  function refresh(){
    panel.hidden=!currentWord() && format.value!=='markdown';
    if(panel.hidden || !panel.open){
      if(nav.firstChild)nav.replaceChildren();
    }else if(!frame)frame=requestAnimationFrame(draw);
  }
  panel.addEventListener('toggle',refresh);
  return {refresh};
}
