import React, {useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {DocxEditor} from '@docx-editor.dev/react';
import {goToHeading} from '@docx-editor.dev/core/editor';
import {zhCN} from '@docx-editor.dev/i18n';
import {setHarfBuzzWasmUrl} from '@docx-editor.dev/core/layout';
import harfBuzzWasm from '@docx-editor.dev/core/harfbuzz.wasm';
import {bindQuickFormat} from './quick-format.js';
import '@docx-editor.dev/core/styles/editor.css';
import './quick-format.css';

setHarfBuzzWasmUrl(new URL(harfBuzzWasm,import.meta.url));

class EditorBoundary extends React.Component {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  componentDidCatch(error){this.props.onFailure(error);}
  render(){return this.state.failed?null:this.props.children;}
}
function OpenFailure({fail}){
  useEffect(()=>{fail(Error('Word 文件无法打开，请确认它是完整、未加密的 DOCX 文档。'));},[fail]);
  return null;
}
export function startEditor(container,{bytes,onChange,onSave,onOpen}) {
  return new Promise((resolve,reject)=>{
    const root=createRoot(container);
    const ref=React.createRef();
    let ready=false,disposed=false,quick=null;
    const destroy=()=>{if(!disposed){disposed=true;quick?.destroy();root.unmount();}};
    function fail(error){
      if(ready||disposed)return;
      clearTimeout(timer);
      queueMicrotask(destroy);
      reject(error);
    }
    const timer=setTimeout(()=>fail(Error('排版编辑器未能打开这份文档，请重试。')),45000);
    const Menu=DocxEditor.ContextMenu;
    const addComment=()=>{
      if(!ready || disposed || container.closest('[inert]'))return;
      container.dispatchEvent(new CustomEvent('qiwu:add-comment',{bubbles:true}));
    };
    const contextRows=<Menu.Start>
      <Menu.Item label="批注" onSelect={addComment}/>
      <Menu.Submenu label="快速格式">
        <Menu.Slot slotId="text.bold"/><Menu.Slot slotId="text.italic"/><Menu.Slot slotId="text.underline"/>
        <Menu.Separator/><Menu.Slot slotId="list.bullet"/><Menu.Slot slotId="list.numbered"/>
        <Menu.Separator/><Menu.Slot slotId="format.clear"/>
      </Menu.Submenu>
      <Menu.Separator/>
    </Menu.Start>;
    root.render(<EditorBoundary onFailure={fail}><DocxEditor ref={ref} document={bytes||'blank'}
      mode="edit" colorMode="light" i18n={zhCN} locale="zh-CN" navigation={false}
      zoomMode="auto" menu={{reportIssue:false}} fontNotice={false}
      contextMenu={{children:contextRows,className:'qiwu-word-context',onOpenChange:open=>{if(open)quick?.close();}}}
      onOpen={onOpen} onSave={onSave} renderOpenFailureActions={()=> <OpenFailure fail={fail}/>}
      onChange={change=>{if(ready && !disposed)onChange?.(change);}}
      onReady={()=>{
        if(disposed || ready)return;
        const editor=ref.current.getEditor();
        quick=bindQuickFormat(container,editor,addComment);
        clearTimeout(timer);ready=true;
        resolve({destroy,
          openQuickFormat:button=>quick.open(button),
          getOutline:()=>editor.getOutline(),
          getOutlineParagraphs:()=>editor.getParagraphs(),
          getCommentSelection:()=>editor.getSelectionRange(),
          selectCommentRange(range){
            if(!editor.exec({type:'setSelection',range}).ok)return false;
            editor.focus();
            editor.scrollToBlock(range.anchor.blockId,{block:'centerIfNeeded'});
            return true;
          },
          getOutlineScale:()=>editor.getRenderScale(),
          getCaretBlock:()=>editor.getSelectionRange()?.head.blockId,
          onCaretChange:fn=>editor.on('selectionChange',fn),
          jumpToHeading:id=>goToHeading(editor,id),
          async exportDocx(){
          const buffer=await ref.current?.save();
          if(!buffer?.byteLength)throw Error('文档正在打开，请稍后再保存。');
          return new Uint8Array(buffer);
        }});
      }}/></EditorBoundary>);
  });
}
