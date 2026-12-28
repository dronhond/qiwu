import { orgFetch } from './org-context.js';
import { downloadDocument, importDocument } from './document-files.js';
import { wordSizeLimit, loadWordPackage, saveWordPackage, downloadWordPackage } from './word-storage.js';
import { bindDocumentFolders } from './document-folders.js';
import { bindDocumentOutline } from './document-outline.js';
import { bindTextEditActions } from './text-edit-actions.js';
import { bindLibraryMenu } from './document-library-menu.js';
import { bindDocumentCollaboration } from './document-collaboration.js';
import { showDocumentQuestion } from './ask-chatgpt.js';

const byteLimit = 48 * 1024;
const encoder = new TextEncoder();
const date = new Intl.DateTimeFormat('zh-CN', {month:'short', day:'numeric'});
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const button = (action, label, style = 'secondary-button') =>
  '<button type="button" data-native-action="' + action + '" class="' + style + '">' + label + '</button>';

async function request(path = '', method = 'GET', payload) {
  const response = await orgFetch('./api/workspace-documents' + path, {
    method, cache:'no-store', headers:payload ? {'Content-Type':'application/json'} : {},
    body:payload ? JSON.stringify(payload) : undefined
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = Error(data?.error || '文档请求未完成，请重试。');
    error.status = response.status;
    throw error;
  }
  return data;
}

export function renderWorkspaceDocuments(host, {user,toast}) {
  host.innerHTML = '<section class="native-docs"><header class="v-heading"><h1>云文档</h1><div class="v-heading-tools">' +
    '<button type="button" class="secondary-button" data-view="doc-access">连接 ChatGPT</button>' +
    '<button type="button" class="secondary-button" data-view="feishu-documents">飞书云文档</button>' +
    button('import','导入文件') + button('new-text','新建文本') + button('new','新建文档','primary-button') +
    '<input type="file" data-native-import hidden accept=".txt,.md,.docx"></div></header>' +
    '<p data-native-notice role="status"></p><div class="panel native-layout"><aside class="native-nav" id="native-library" aria-label="组织文档">' +
    '<div class="native-nav-heading"><h2>组织文档</h2><button type="button" data-native-action="refresh" class="icon-button" aria-label="刷新文档列表" title="刷新文档列表">' +
    icon('refresh') + '</button></div><div data-native-folders></div><div class="native-entries"></div>' + button('more','加载更多','text-button') +
    '</aside><section class="native-surface" aria-label="文档内容"><div class="v-empty" data-native-empty>' +
    '<span class="v-empty-icon">' + icon('file') + '</span><strong>选择一份文档</strong>' +
    '<p>从目录打开已有文档，或开始撰写。</p><button type="button" class="secondary-button" data-native-start>新建图文文档</button></div>' +
    '<button type="button" class="native-library-toggle" aria-controls="native-library" aria-expanded="true" hidden>'+icon('sidebar-toggle')+'<span>收起文件目录</span></button>' +
    '<details class="native-outline" hidden><summary>文档大纲</summary><nav aria-label="文档大纲"></nav></details>' +
    '<div class="native-writing-column"><form data-native-form hidden><div class="native-titlebar"><label class="native-title"><span>文档标题</span>' +
    '<input name="title" maxlength="100" required placeholder="输入标题" autocomplete="off"></label>' +
    '<button type="submit" data-native-action="save" class="primary-button" title="保存文档（Ctrl / ⌘ + S）">保存文档</button></div>' +
    '<div class="native-meta"><label>正文格式<select name="format"><option value="text">纯文本</option><option value="markdown">Markdown</option></select></label><span data-native-word-label hidden>Word 文档</span>' +
    '<span data-native-state role="status"></span>' +
    '<button type="button" data-native-action="ask-chatgpt" data-ask-chatgpt aria-haspopup="dialog" hidden>'+icon('chat')+'问 ChatGPT</button>' +
    '<button type="button" class="native-word-format" data-native-action="word-format" aria-haspopup="true" hidden>快速格式</button></div>' +
    '<label class="native-body-label">正文' +
    '<textarea name="body" rows="14" placeholder="开始撰写…" spellcheck="true"></textarea></label>' +
    '<div class="native-usage"><span data-native-size></span></div>' +
    '<div data-native-conflict hidden><span>当前草稿已保留。</span>' + button('reload','读取最新版本') +
    button('save-copy','另存为新文档') + '</div><div class="native-actions">' +
    '<div class="native-download"><select data-native-format aria-label="下载格式"><option value="txt">TXT</option><option value="md">Markdown</option><option value="docx">Word (.docx)</option></select>' +
    button('download','下载') + '</div>' + button('move','移动到','text-button') + button('delete','删除文档','text-button') +
    '</div></form><div data-native-word role="region" aria-label="图文文档编辑器" hidden></div></div></section></div></section>';
  const $ = query => host.querySelector(query);
  const form = $('[data-native-form]');
  const title = form.elements.title, body = form.elements.body, format = form.elements.format;
  const notice = $('[data-native-notice]');
  const entries = $('.native-entries');
  const wordHost=$('[data-native-word]');
  const layout=$('.native-layout'), directory=$('.native-nav'), libraryToggle=$('.native-library-toggle');
  const textActions=bindTextEditActions(body,format,{notify:message=>toast?.(message)});
  let libraryCollapsed=false;
  function showLibrary(show){
    libraryCollapsed=!show;
    directory.hidden=libraryCollapsed;
    layout.classList.toggle('native-focused',libraryCollapsed);
    libraryToggle.setAttribute('aria-expanded',String(show));
    libraryToggle.querySelector('span').textContent=show?'收起文件目录':'展开文件目录';
  }
  libraryToggle.onclick=()=>showLibrary(libraryCollapsed);
  $('[data-native-start]').onclick=()=>act('new').click();
  let word=null;
  const outline=bindDocumentOutline($('.native-outline'),body,format,()=>word);
  let draftRevision=0;
  let upload=null;
  const importField = $('[data-native-import]');
  const act = action => $('[data-native-action="' + action + '"]');
  act('word-format').addEventListener('pointerdown',event=>event.preventDefault());
  let documents = [];
  let cursor = null;
  let selected = null;
  let questionDialog;
  let draftId = '';
  let busy = false;
  let saving = false;
  let dirty = false;
  let conflict = false;
  let loadingList = false;
  let listGeneration = 0;
  let controlsLocked;
  let beforeUnloadBound = false;
  const collaboration=bindDocumentCollaboration({host,body,user,toast,word:()=>word,
    busy:()=>busy,dirty:()=>dirty,changed:syncUnload,dismissTools:textActions.dismiss});
  const folders=bindDocumentFolders($('[data-native-folders]'),{user,mayLeave,onDocumentMoved,onNavigate(){
    ++listGeneration;
    clearEditor();
    notice.textContent='';
    documents=[];cursor=null;
    drawList();update();
    void loadList();
  }});
  const libraryMenu=bindLibraryMenu(entries,{
    available:id=>!busy && documents.some(doc=>doc.id===id),
    async choose(action,id){
      const doc=documents.find(item=>item.id===id);
      if(!doc || busy)return;
      if(action==='move')return folders.moveDocument(doc);
      if(action==='link'){
        const url=new URL('./',location.href);
        url.searchParams.set('document',id);url.hash='documents';
        try{await navigator.clipboard.writeText(url.href);toast?.('已复制组织内文档链接');}
        catch{window.prompt('复制组织内文档链接',url.href);}
        return;
      }
      if(id!==selected?.id && (!mayLeave() || !await open(id)))return;
      if(action==='rename'){title.focus();title.select();}
    }
  });

  function onDocumentMoved(id,to,name) {
    ++listGeneration;
    if(selected?.id===id){
      // The catalog move does not change the document version or its draft.
      folders.showFolder(to);
      selected.folderId=to;
      documents=[selected];cursor=null;
    }else{
      documents=documents.filter(doc=>doc.id!==id);
    }
    drawList();update();
    toast?.('文档已移至「'+name+'」');
    void loadList();
  }

  function beforeUnload(event) {
    if (host.isConnected && !host.closest('[hidden]') && (dirty || busy || collaboration.pending())) {
      event.preventDefault();
      event.returnValue = '';
    }
  }
  function syncUnload() {
    const warn=dirty || busy || collaboration.pending();
    if (warn && !beforeUnloadBound) {
      window.addEventListener('beforeunload', beforeUnload);
      beforeUnloadBound = true;
    } else if (!warn && beforeUnloadBound) {
      window.removeEventListener('beforeunload', beforeUnload);
      beforeUnloadBound = false;
    }
  }
  const observer = new MutationObserver(() => {
    if (!host.isConnected) {
      observer.disconnect();
      questionDialog?.close();
      collaboration.destroy();
      textActions.destroy();
      libraryMenu.destroy();
      outline.destroy?.();
      disposeWord();
      window.removeEventListener('beforeunload', beforeUnload);
    }
  });
  observer.observe(host.parentNode, {childList:true});

  function update() {
    if(dirty)collaboration.clearHighlights();
    const bytes = word ? 0 : encoder.encode(body.value).byteLength;
    const size=$('[data-native-size]');
    if(word){
      size.textContent=word.source?.byteLength?'已载入 '+(word.source.byteLength/1024).toFixed(1)+' KiB':'';
    }else{
      size.textContent=bytes.toLocaleString('zh-CN')+' / 49,152 字节'+(bytes>byteLimit?'，请缩短正文后保存。':'');
    }
    size.classList.toggle('native-over', bytes > byteLimit);
    $('[data-native-state]').textContent = saving ? '正在保存…' : conflict ? '保存冲突 · 草稿已保留' : dirty ? '有未保存的修改' : selected ? '已保存 · 版本 ' + selected.version : '新草稿';
    $('[data-native-conflict]').hidden = !conflict;
    act('reload').hidden = !selected;
    act('more').hidden = !cursor;
    act('delete').hidden = !selected?.canDelete;
    act('move').hidden = !selected;
    act('ask-chatgpt').hidden = !selected;
    if (controlsLocked !== busy) {
      controlsLocked = busy;
      host.setAttribute('aria-busy',String(busy));
      host.querySelector('.native-nav').inert=busy;
      wordHost.inert=busy;
      for (const control of host.querySelectorAll('[data-native-action], [data-native-form] input,[data-native-form] select,[data-native-form] textarea,[data-native-import]')) control.disabled = busy;
    }
    act('save').disabled = busy || conflict || bytes > byteLimit || (!!selected && !dirty);
    act('save-copy').disabled = busy || bytes > byteLimit;
    act('refresh').disabled = busy || loadingList;
    act('more').disabled = busy || loadingList;
    syncUnload();
  }
  function drawList() {
    libraryMenu.close();
    const fragment = document.createDocumentFragment();
    for (const doc of documents) {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.nativeId = doc.id;
      row.className = 'native-entry';
      row.innerHTML = icon('file') + '<span></span><small></small>';
      row.querySelector('span').textContent = doc.title;
      const stamp = new Date(doc.updatedAt);
      if (Number.isFinite(stamp.getTime())) row.querySelector('small').textContent = date.format(stamp);
      if (doc.id === selected?.id) row.setAttribute('aria-current','true');
      const move=document.createElement('button');
      move.type='button';move.className='native-entry-move';move.dataset.nativeMove=doc.id;
      move.textContent='移动';move.setAttribute('aria-label','移动文档「'+doc.title+'」');
      const entry=document.createElement('div');
      const menu=document.createElement('button');
      menu.type='button';menu.className='native-entry-more';menu.dataset.docMenu=doc.id;
      menu.innerHTML=icon('more');menu.setAttribute('aria-label','更多操作：'+doc.title);
      menu.setAttribute('aria-haspopup','menu');
      entry.className='native-entry-row';entry.append(row,move,menu);fragment.append(entry);
    }
    if (!documents.length) {
      const empty = document.createElement('p');
      empty.className = 'native-list-empty';
      empty.textContent = '暂无文档';
      fragment.append(empty);
    }
    entries.replaceChildren(fragment);
  }
  function disposeWord() {
    word?.api.destroy();
    word=null;upload=null;
    wordHost.replaceChildren();wordHost.hidden=true;
  }
  function clearEditor() {
    collaboration.setDocument(null);
    disposeWord();selected=null;draftId='';dirty=conflict=false;
    textActions.dismiss();form.reset();form.hidden=true;
    outline.refresh({reset:true});libraryToggle.hidden=true;showLibrary(true);
    $('[data-native-empty]').hidden=false;
  }
  function openEditor(doc, imported, resetOutline=true) {
    textActions.dismiss();
    if(form.hidden && matchMedia('(max-width:700px)').matches)showLibrary(false);
    libraryToggle.hidden=false;
    selected = doc;
    draftId = doc ? '' : crypto.randomUUID();
    dirty = !!imported;
    conflict = false;
    notice.textContent = '';
    form.hidden = false;
    $('[data-native-empty]').hidden = true;
    title.value = doc?.title ?? imported?.title ?? '';
    body.value = doc?.content ?? imported?.body ?? '';
    format.value = doc?.format || imported?.format || 'text';
    collaboration.setDocument(doc);
    outline.refresh({reset:resetOutline});
    format.closest('label').hidden=!!word;
    body.closest('label').hidden=!!word;
    $('[data-native-word-label]').hidden=!word;
    act('word-format').hidden=!word;
    const downloadFormat=$('[data-native-format]');
    downloadFormat.hidden=!!word;
    downloadFormat.value=word?'docx':format.value==='markdown'?'md':'txt';
    title.setCustomValidity('');
    drawList();
    update();
  }
  async function displayWord(doc, imported, packageBytes) {
    notice.textContent='正在打开 Word 编辑器…';
    const [mountWordEditor,bytes]=await Promise.all([
      import('./word-editor.js').then(module=>module.loadWordEditor()),packageBytes
    ]);
    if(!host.isConnected)return;
    const mount=document.createElement('div');
    mount.className='native-word-mount';
    const oldWord=word;
    const wasHidden=form.hidden,empty=$('[data-native-empty]');
    // Keep the old instance intact if opening the replacement file fails.
    form.hidden=false;empty.hidden=true;
    wordHost.hidden=false;wordHost.append(mount);
    let active=false,api;
    try{
      api=await mountWordEditor(mount,{bytes,onChange(){
        if(!active || word?.mount!==mount)return;
        word.modified=true;draftRevision++;upload=null;
        outline.refresh();
        if(!dirty){dirty=true;update();}
      }});
    }catch(error){
      mount.remove();wordHost.hidden=!oldWord;
      form.hidden=wasHidden;empty.hidden=!wasHidden;
      throw error;
    }
    if(!host.isConnected){api.destroy();return;}
    oldWord?.api.destroy();oldWord?.mount.remove();
    word={api,mount,source:bytes,modified:false};upload=null;draftRevision++;
    if(wasHidden && matchMedia('(max-width:700px)').matches)showLibrary(false);
    openEditor(doc,imported);
    active=true;
  }
  async function wordBytes() {
    if(word.source && !word.modified)return word.source;
    const bytes=await word.api.exportDocx();
    return bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  }
  function mayLeave() {
    if (busy || !collaboration.mayLeave()) return false;
    return !dirty || confirm('这份文档有未保存的修改，确认放弃当前草稿？');
  }
  async function loadList(more = false, includeFolders = false) {
    if (loadingList) return;
    const generation = listGeneration;
    const folderRevision = folders.revision;
    loadingList = true;
    update();
    try {
      const query=new URLSearchParams();
      if(includeFolders)query.set('include','folders');
      if(folders.folderId)query.set('folderId',folders.folderId);
      if(more && cursor)query.set('cursor',cursor);
      const data = await request(query.size?'?'+query:'');
      if (!host.isConnected || generation !== listGeneration) return;
      if(includeFolders){
        const items=data.folders??(await request('/folders')).folders;
        if (!host.isConnected || generation !== listGeneration) return;
        folders.applyFolders(items,folderRevision);
        if(folders.folderId!==(Object.hasOwn(data,'folderId')?data.folderId:query.get('folderId'))){++listGeneration;return;}
      }
      documents = more ? [...new Map([...documents,...data.documents].map(d => [d.id,d])).values()] : data.documents;
      cursor = data.nextCursor;
      drawList();
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      loadingList = false;
      if (host.isConnected) {
        update();
        if (generation !== listGeneration) void loadList(false,true);
      }
    }
  }
  async function run(operation, isSave=false) {
    if (busy) return;
    busy = true;
    saving = isSave;
    notice.textContent = '';
    update();
    try { await operation(); }
    catch (error) { if (host.isConnected) notice.textContent = error.message || '操作未完成，请重试。'; }
    finally { busy = saving = false; if (host.isConnected) update(); }
  }
  async function open(id,fromLink=false) {
    let opened = false;
    await run(async () => {
      const {document:doc} = await request('/' + encodeURIComponent(id)+(fromLink?'?location=1':''));
      if(!host.isConnected)return;
      if(fromLink){
        folders.showFolder(doc.folderId??null);
        await loadList(false,true);
        if(!host.isConnected)return;
      }
      if(doc.format==='docx')await displayWord(doc,null,loadWordPackage(id,doc.version));
      else {disposeWord();openEditor(doc);}
      opened=true;
    });
    if (opened) title.focus();
    return opened;
  }
  async function save(copy = false) {
    if (busy || (conflict && !copy)) return;
    const cleanTitle = title.value.trim();
    title.setCustomValidity(!cleanTitle ? '请输入文档标题。' : cleanTitle.length > 100 ? '文档标题最多可填写 100 个字符。' : '');
    if (!form.reportValidity()) return;
    if (!word && encoder.encode(body.value).byteLength > byteLimit) {
      notice.textContent = '正文超过 48 KiB，请缩短正文或下载当前草稿。';
      return;
    }
    const input=[title,body].includes(document.activeElement)?document.activeElement:null;
    const caret=input && {start:input.selectionStart,end:input.selectionEnd,direction:input.selectionDirection,scroll:input.scrollTop};
    await run(async () => {
      const create = !selected || copy;
      const payload = {title:cleanTitle, format:format.value, content:body.value};
      if (create){payload.id=draftId || (draftId=crypto.randomUUID());payload.folderId=folders.folderId;}
      else payload.version = selected.version;
      let doc;
      try {
        if(word && !create && !word.modified){
          const result=await request('/'+encodeURIComponent(selected.id),'PATCH',{title:cleanTitle,version:selected.version});
          doc=result.document;
        }else if(word){
          const id=create?payload.id:selected.id,version=create?0:selected.version;
          if(!upload || upload.id!==id || upload.title!==cleanTitle || upload.version!==version || upload.revision!==draftRevision){
            upload={id,version,title:cleanTitle,revision:draftRevision,folderId:folders.folderId,uploadId:crypto.randomUUID(),bytes:await wordBytes()};
          }
          const transfer=upload;
          doc=await saveWordPackage(transfer,(done,total)=>{notice.textContent='正在保存文档 '+Math.round(100*done/total)+'%';});
          if(!host.isConnected)return;
          word.source=transfer.bytes;word.modified=false;upload=null;
        }else{
          const data=await request(create?'':'/'+encodeURIComponent(selected.id),create?'POST':'PUT',payload);
          doc=data.document;
        }
      } catch (error) {
        if (error.status === 409 || (error.status === 404 && selected)) {
          conflict = true;
          if (create) draftId = crypto.randomUUID();
        }
        throw error;
      }
      if (!host.isConnected) return;
      ++listGeneration;
      documents = [doc, ...documents.filter(d => d.id !== doc.id)];
      openEditor(doc,undefined,false);
      toast?.(copy ? '已另存为新文档' : '文档已保存');
    },true);
    if(input?.isConnected && document.activeElement===document.body && !form.hidden){
      input.focus({preventScroll:true});
      input.setSelectionRange(caret.start,caret.end,caret.direction);
      input.scrollTop=caret.scroll;
    }
  }

  host.addEventListener('qiwu:beforeleave', event => { if (!mayLeave()) event.preventDefault(); });
  host.addEventListener('keydown',event=>{
    if(!form.hidden && !wordHost.contains(event.target) && !event.defaultPrevented && !event.isComposing &&
       (event.ctrlKey||event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase()==='s'){
      event.preventDefault();
      if(!act('save').disabled)form.requestSubmit();
    }
  });
  form.addEventListener('input', event => {
    if(event.target===body || event.target===format)outline.refresh();
    if (event.target === title) title.setCustomValidity('');
    if (event.target === title || event.target === body || event.target === format) {
      dirty = true;
      update();
    }
  });
  form.addEventListener('submit', event => { event.preventDefault(); void save(); });
  importField.addEventListener('change', async () => {
    const file = importField.files[0];
    importField.value = '';
    if (!file || !mayLeave()) return;
    await run(async () => {
      if(/\.docx$/i.test(file.name)){
        if(file.size>wordSizeLimit)throw Error('请选择 16 MiB 以内的 Word 文档。');
        await displayWord(null,{title:file.name.slice(0,-5)||'未命名文档'},file.arrayBuffer().then(buffer=>new Uint8Array(buffer)));
      }else{
        const imported=await importDocument(file);
        if(!host.isConnected)return;
        disposeWord();openEditor(null,{...imported,format:/\.md$/i.test(file.name)?'markdown':'text'});
      }
      notice.textContent='已导入为草稿，保存后即可与组织共享。';
    });
    if (!form.hidden) title.focus();
  });
  host.addEventListener('click', async event => {
    const target = event.target.closest('button');
    if (!target || busy) return;
    if(target.dataset.nativeMove){
      const doc=documents.find(item=>item.id===target.dataset.nativeMove);
      if(doc)await folders.moveDocument(doc);
      return;
    }
    const id = target.dataset.nativeId;
    if (id) {
      if (id !== selected?.id && mayLeave()) await open(id);
      return;
    }
    switch (target.dataset.nativeAction) {
      case 'refresh':
        await refreshDirectory();
        break;
      case 'more':
        await loadList(true);
        break;
      case 'new':
        if(mayLeave()){await run(()=>displayWord(null,null,null));if(word)title.focus();}
        break;
      case 'new-text':
        if (mayLeave()) { disposeWord();openEditor(null); title.focus(); }
        break;
      case 'word-format': word?.api.openQuickFormat(target);break;
      case 'ask-chatgpt':
        if(selected&&!questionDialog?.open){
          const {id,title}=selected;
          questionDialog=showDocumentQuestion({id,title},dirty);
        }
        break;
      case 'import': importField.click(); break;
      case 'reload':
        if (selected && mayLeave()) await open(selected.id);
        break;
      case 'save-copy': if(collaboration.mayLeave())await save(true); break;
      case 'move': if(selected)await folders.moveDocument(selected);break;
      case 'download':
        await run(async()=>{
          const name=title.value.trim()||'未命名文档';
          if(word)downloadWordPackage(name,await wordBytes());
          else await downloadDocument({title:name,body:body.value},$('[data-native-format]').value);
        });
        break;
      case 'delete':
        if (!selected?.canDelete || !collaboration.mayLeave() || !confirm('删除组织文档「' + selected.title + '」及其中的批注？' + (dirty ? '当前未保存的修改也会丢失。' : ''))) break;
        await run(async () => {
          try { await request('/' + encodeURIComponent(selected.id),'DELETE',{version:selected.version}); }
          catch (error) { if (error.status === 409) conflict = true; throw error; }
          if (!host.isConnected) return;
          ++listGeneration;
          documents = documents.filter(d => d.id !== selected.id);
          clearEditor();
          drawList();
          toast?.('文档已删除');
        });
        break;
    }
  });
  async function refreshDirectory(){
    await loadList(false,true);
  }
  const entryUrl=new URL(location.href),linkedId=entryUrl.searchParams.get('document');
  if(linkedId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(linkedId)){
    void open(linkedId,true).then(opened=>{
      if(!host.isConnected)return;
      if(opened){
        const url=new URL(location.href);url.searchParams.delete('document');
        history.replaceState(null,'',url);
      }else{
        notice.textContent='当前组织中无法打开此文档。请确认所属组织和文档权限，或稍后重试。';
        void refreshDirectory();
      }
    });
  }else void refreshDirectory();
}
