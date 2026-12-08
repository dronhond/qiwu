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
  // Measure wrapping at the editing width. A line number alone is inaccurate on phones.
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

// A skipped heading level still belongs to the nearest preceding, shallower heading.
export function outlineRows(headings) {
  const ancestors=[],counts=new Map();
  return headings.map((heading,index)=>{
    while(ancestors.length && ancestors.at(-1).level>=heading.level)ancestors.pop();
    const name=heading.level+' '+heading.text;
    const occurrence=(counts.get(name)||0)+1;
    counts.set(name,occurrence);
    const key=heading.blockId||name+'\n'+occurrence;
    const row={...heading,key,parent:ancestors.at(-1)?.key||null,depth:ancestors.length,
      hasChildren:index+1<headings.length && headings[index+1].level>heading.level};
    ancestors.push(row);
    return row;
  });
}

function markdownSection(headings,offset) {
  let lo=0,hi=headings.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(headings[mid].start<=offset)lo=mid+1;else hi=mid;
  }
  return headings[lo-1]?.key;
}

// Use the smallest run size so a large initial or one emphasized word is never a heading.
export function sizeHeadingLevel(text,points) {
  if(!text.trim() || text.trim().length>80 || /[\r\n\uFFFC]/.test(text) || !(points>=16))return null;
  return points>=22?0:points>=18?1:2;
}

function paintedSizes(word) {
  const runs=new Map(),scale=word.api.getOutlineScale();
  if(!(scale>0))return runs;
  for(const span of word.mount.querySelectorAll('.layout-run-text[data-paragraph-id][data-start]')){
    if(!span.textContent.trim())continue;
    const id=span.dataset.paragraphId;
    const size=parseFloat(span.style.fontSize)/scale;
    if(!Number.isFinite(size))continue;
    const start=Number(span.dataset.start),end=Number(span.dataset.end);
    let sample=runs.get(id);
    if(!sample){sample={start,end,points:size};runs.set(id,sample);}
    else {sample.start=Math.min(sample.start,start);sample.end=Math.max(sample.end,end);sample.points=Math.min(sample.points,size);}
  }
  return runs;
}

function makeButton(className,label) {
  const button=document.createElement('button');
  button.type='button';button.className=className;button.setAttribute('aria-label',label);
  return button;
}

export function bindDocumentOutline(panel,body,format,currentWord) {
  const nav=panel.querySelector('nav'),summary=panel.querySelector('summary');
  const count=document.createElement('span');
  count.className='outline-count';count.setAttribute('aria-hidden','true');summary.append(count);
  const filter=document.createElement('input');
  filter.type='search';filter.placeholder='筛选标题';filter.setAttribute('aria-label','筛选大纲标题');
  filter.className='outline-filter';filter.hidden=true;nav.before(filter);
  let rows=[],nodes=new Map(),rowByKey=new Map(),collapsed=new Set(),wordSection=new Map();
  let frame=0,timer=0,activeNode=null,focusedWord=null,detachCaret,initial=true,stopped=false;
  let wordSizes=new WeakMap();

  function markActive(){
    if(!panel.open || panel.hidden)return;
    const word=currentWord();
    let key=word?wordSection.get(word.api.getCaretBlock?.()):markdownSection(rows,body.selectionStart);
    while(key && !nodes.has(key))key=rowByKey.get(key)?.parent;
    const next=nodes.get(key)?.item;
    if(next===activeNode)return;
    activeNode?.removeAttribute('aria-current');next?.setAttribute('aria-current','location');
    activeNode=next;
  }

  function render(){
    const oldFocus=nav.contains(document.activeElement)?document.activeElement.closest('.outline-row'):null;
    const focusKey=oldFocus?.dataset.key;
    const focusBranch=oldFocus?.querySelector('.outline-fold')===document.activeElement;
    const fragment=document.createDocumentFragment();
    const list=document.createElement('ul');list.className='outline-list';
    const query=filter.value.trim().toLocaleLowerCase();
    const matches=new Set();
    if(query){
      for(const row of rows){
        if(!row.text.toLocaleLowerCase().includes(query))continue;
        for(let entry=row;entry && !matches.has(entry.key);entry=rowByKey.get(entry.parent))matches.add(entry.key);
      }
    }
    nodes=new Map();activeNode=null;
    for(const row of rows){
      if(query && !matches.has(row.key))continue;
      if(!query && row.parent && (!nodes.has(row.parent)||collapsed.has(row.parent)))continue;
      const line=document.createElement('li');line.className='outline-row';line.dataset.key=row.key;
      line.style.setProperty('--outline-depth',row.depth);
      const item=makeButton('outline-jump',row.text);
      item.textContent=row.text;item.title=row.text;
      if(row.hasChildren && !query){
        const fold=makeButton('outline-fold',(collapsed.has(row.key)?'展开 ':'折叠 ')+row.text);
        fold.setAttribute('aria-expanded',String(!collapsed.has(row.key)));
        line.append(fold);
      }
      line.append(item);list.append(line);nodes.set(row.key,{item,line});
    }
    if(nodes.size)fragment.append(list);
    else{
      const hint=document.createElement('p');
      hint.textContent=query?'没有匹配的标题。':currentWord()?'使用标题样式，或将短段落设为 16 磅及以上。':'用 #、## 等 Markdown 标题组织正文。';
      fragment.append(hint);
    }
    count.textContent=rows.length?String(rows.length):'';
    filter.hidden=rows.length<8 && !filter.value;
    nav.replaceChildren(fragment);
    if(focusKey && nodes.has(focusKey)){
      const next=nodes.get(focusKey);
      (focusBranch?next.line.querySelector('.outline-fold')||next.item:next.item).focus({preventScroll:true});
    }
    markActive();
  }

  function readWord(word){
    const semantic=word.api.getOutline();
    if(!word.api.getOutlineParagraphs)return semantic;
    const explicit=new Map(semantic.map(h=>[h.blockId,h]));
    const painted=word.api.getOutlineScale?paintedSizes(word):new Map();
    const headings=[];
    wordSection=new Map();
    let current;
    for(const p of word.api.getOutlineParagraphs()){
      const id=p.blockId;
      let heading=explicit.get(id);
      if(!heading){
        const sample=painted.get(id);
        if(sample){
          const complete=sample.start<=p.text.search(/\S/) && sample.end>=p.text.trimEnd().length;
          wordSizes.set(p,complete?sizeHeadingLevel(p.acceptedText,sample.points):null);
        }
        const level=wordSizes.get(p);
        if(level!=null)heading={blockId:id,text:p.acceptedText.trim(),level};
      }
      if(heading){headings.push(heading);current=id;}
      if(current)wordSection.set(id,current);
    }
    return headings;
  }

  function draw(){
    frame=0;
    if(stopped || !panel.isConnected || panel.hidden || !panel.open)return;
    const word=currentWord();
    const next=outlineRows(word?readWord(word):markdownHeadings(body.value));
    const changed=rows.length!==next.length || next.some((row,i)=>row.key!==rows[i].key || row.text!==rows[i].text || row.level!==rows[i].level);
    rows=next;rowByKey=new Map(rows.map(row=>[row.key,row]));
    if(changed || !nav.firstChild)render();else markActive();
  }

  function schedule(){
    if(!stopped && !frame && panel.open && !panel.hidden)frame=requestAnimationFrame(draw);
  }
  function afterScroll(){
    // Pages are virtualized. Read resolved sizes after new pages have been painted.
    if(panel.hidden || !panel.open)return;
    clearTimeout(timer);timer=setTimeout(schedule,120);
  }
  function refresh({reset=false}={}){
    const word=currentWord();
    if(reset || word!==focusedWord){
      focusedWord?.mount.removeEventListener('scroll',afterScroll,true);
      detachCaret?.();detachCaret=null;
      focusedWord=word;
      if(word){
        detachCaret=word.api.onCaretChange?.(markActive);
        word.mount.addEventListener('scroll',afterScroll,true);
      }
      rows=[];collapsed.clear();wordSizes=new WeakMap();wordSection.clear();
      nav.replaceChildren();count.textContent='';filter.value='';filter.hidden=true;
    }
    panel.hidden=body.form?.hidden || (!word && format.value!=='markdown');
    if(!panel.hidden && initial){
      initial=false;
      panel.open=panel.parentElement.clientWidth>=800;
    }
    if(!panel.hidden){
      if(word && !reset && nav.firstChild)afterScroll();
      else schedule();
    }
  }
  nav.addEventListener('click',event=>{
    const line=event.target.closest('.outline-row'),row=line&&rowByKey.get(line.dataset.key);
    if(!row)return;
    if(event.target.closest('.outline-fold')){
      if(collapsed.has(row.key))collapsed.delete(row.key);else collapsed.add(row.key);
      render();return;
    }
    if(!event.target.closest('.outline-jump'))return;
    const word=currentWord();
    if(word){word.mount.scrollIntoView({block:'nearest'});word.api.jumpToHeading(row.blockId);}
    else jumpToLine(body,row.start);
    markActive();
  });
  body.addEventListener('selectionchange',markActive);
  filter.addEventListener('input',render);
  body.addEventListener('click',markActive);body.addEventListener('keyup',markActive);
  panel.addEventListener('toggle',schedule);
  return {refresh,destroy(){
    stopped=true;detachCaret?.();clearTimeout(timer);cancelAnimationFrame(frame);
    focusedWord?.mount.removeEventListener('scroll',afterScroll,true);
    body.removeEventListener('selectionchange',markActive);body.removeEventListener('click',markActive);body.removeEventListener('keyup',markActive);
  }};
}
