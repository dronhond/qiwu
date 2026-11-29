let styles;
function editorStyles(){
  if(styles)return styles;
  const link=document.createElement('link');
  link.rel='stylesheet';link.href=new URL('./vendor/word/editor.css',import.meta.url).href;
  styles=new Promise((resolve,reject)=>{
    link.onload=resolve;
    link.onerror=()=>{styles=null;link.remove();reject(Error('无法加载 Word 编辑样式，请重试。'));};
  });
  document.head.append(link);
  return styles;
}
export async function loadWordEditor(){
  const [{startEditor}]=await Promise.all([import('./vendor/word/editor.js'),editorStyles()]);
  return (container,options)=>startEditor(container,{...options,
    onSave:()=>container.closest('.native-docs')?.querySelector('[data-native-action="save"]')?.click(),
    onOpen:()=>container.closest('.native-docs')?.querySelector('[data-native-action="import"]')?.click()
  });
}
