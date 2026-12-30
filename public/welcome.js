// The public tour is local to the page. All people, files and projects below are fictional.
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const shape = paths => '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">'+paths+'</svg>';
const arrow = shape('<path d="M4 12h15m-6-6 6 6-6 6"/>');
const northEast = shape('<path d="M6 18 18 6M6 6h12v12"/>');
const play = shape('<path fill="currentColor" d="M7 5v14l12-7z"/>');
const pause = shape('<path stroke-width="3.5" d="M8.5 6v12m7-12v12"/>');
const logo = '<svg width="38" height="38" aria-hidden="true"><use href="#i-qiwu"/></svg>栖物';
const github = '<a href="https://github.com/dronhond/qiwu" target="_blank" rel="noopener noreferrer">开源仓库'+northEast+'</a>';
const captions = [
  ['file','云文档','把修改意见留在分镜旁','选中一句镜头描述，留下批注。动画师打开文档，就能看到对应的修改建议，直接回复。'],
  ['project','项目管理','从分镜定稿到动画验收','为原画、动画和关卡开发指定负责人。获得验收权限的制作人可以查看交付说明，验收通过或退回修改。'],
  ['folder','文件库','按场景整理制作素材','连接腾讯云 COS，按场景归档原画、动画和配乐。团队成员可以直接在浏览器中上传、预览和下载素材。'],
  ['chat','团队聊天','美术、动画和程序一起定细节','在制作群里确认镜头时长和进场时机。需要单独对接时，查看同事的在线状态，直接发起私聊。']
];
function panel(index){
  const [id,title,heading,detail]=captions[index];
  return `<button type="button" class="qw-window" aria-label="放大查看栖物${title}截图" aria-haspopup="dialog">
    <picture>
      <source media="(max-width: 640px)" srcset="./tour/${id}-mobile.webp" width="390" height="500">
      <img class="qw-photo" src="./tour/${id}-desktop.webp" width="1200" height="620" alt="栖物${title}界面，${heading}">
    </picture>
  </button><div class="qw-summary"><h2>${heading}</h2><p>${detail}</p></div>`;
}
const faq = [
  ['如何加入已有团队？','注册并登录后，打开管理员发来的邀请链接，或进入「我的组织」输入组织号。需要审核的组织会在管理员通过申请后开放工作台。'],
  ['没有对象存储可以使用栖物吗？','可以。云文档、项目管理和团队聊天都能独立使用。也可以在「团队网盘」里集中保存网盘链接。需要在文件库管理素材时，再连接腾讯云 COS。'],
  ['能接入代码仓库和飞书文档吗？','可以。在「代码仓库」连接 GitHub 或 Gitee，在「云文档」中接入飞书。能查看和修改的内容取决于对应平台的授权。'],
  ['ChatGPT 和 Codex 能看到哪些文档？','只有完成授权后，它们才能只读访问你选中的栖物文档。你可以在对应的授权页面调整范围或撤销连接。']
];
function home(){
  return `<header class="qw-header"><div>
    <div class="qw-brand">${logo}</div>
    <nav aria-label="首页导航"><button data-welcome-tour>产品功能</button><button data-faq>常见问题</button>${github}</nav>
    <button data-welcome-login>登录</button>
    <button class="qw-primary" data-welcome-register>注册账号</button>
  </div></header>
  <main class="qw-main">
    <section class="qw-hero">
      <h1>游戏与动漫团队的<span>下一代协作平台</span></h1>
      <p>从玩法策划到过场动画，<span>在栖物讨论分镜、交付原画、验收项目。</span></p>
      <div><button class="qw-primary" data-welcome-register>立即开始 ${arrow}</button>
      <button class="qw-secondary" data-welcome-tour>${play} 查看演示</button></div>
    </section>
    <section id="welcome-tour" aria-label="产品功能演示，内容为示例">
      <div class="qw-selector">
        <div role="tablist" aria-label="产品功能">
        ${captions.map(([id,label],i)=>`<button id="qw-tab-${i}" role="tab" aria-controls="qw-panel" data-tour-tab="${id}">${icon(id)}${label}</button>`).join('')}
        </div>
        <button data-welcome-motion></button>
      </div>
      <div id="qw-panel" role="tabpanel"></div>
      <dialog class="qw-zoom" aria-label="界面截图"><button type="button" aria-label="关闭大图"><img alt=""></button></dialog>
    </section>
  </main>
  <section class="qw-faq"><h2>常见问题</h2>
    ${faq.map(([q,a])=>`<details><summary>${q}${icon('down')}</summary><p>${a}</p></details>`).join('')}
  </section>
  <footer class="qw-footer"><div class="qw-brand">${logo}</div>${github}
    <button data-welcome-login>登录</button><button data-welcome-register>注册账号</button>
  </footer>`;
}

// Only the public entry points may replace the URL while switching sign-in modes.
export function entryView(user,{hash,search}){
  if(user)return !user.mustChangePassword && user.status==='active'?'workspace':'auth';
  if(hash.startsWith('#invite='))return 'invitation';
  const params=new URLSearchParams(search);
  if(params.has('qiwu_consent')||params.has('document'))return 'auth';
  if(!hash)return 'welcome';
  if(hash==='#register'||hash==='#login')return hash.slice(1);
  return 'auth';
}

export function showWelcome(root){
  document.title='栖物 Qiwu · 游戏与动漫团队的下一代协作平台';
  root.innerHTML=home();
  root.hidden=false;
  const tour=root.querySelector('#welcome-tour');
  const tabs=[...tour.querySelectorAll('[data-tour-tab]')];
  const pane=tour.querySelector('#qw-panel');
  const toggle=tour.querySelector('[data-welcome-motion]');
  const zoom=tour.querySelector('.qw-zoom');
  const full=zoom.querySelector('img');
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const events=new AbortController();
  const options={signal:events.signal};
  let paused=reduce.matches || !!navigator.connection?.saveData, current=0, timer, visible=true;

  function schedule(){
    clearTimeout(timer);
    const idle=paused || !visible || document.hidden || zoom.open;
    toggle.setAttribute('aria-pressed',String(paused));
    toggle.title=paused?'播放演示':'暂停演示';
    toggle.setAttribute('aria-label',toggle.title);
    toggle.innerHTML=paused?play:pause;
    if(!idle) timer=setTimeout(()=>select((current+1)%tabs.length),8000);
  }
  function select(index,manual=false){
    current=index;
    if(manual) paused=true;
    tabs.forEach((tab,i)=>{
      tab.tabIndex=i===index?0:-1;
      tab.setAttribute('aria-selected',String(i===index));
    });
    pane.setAttribute('aria-labelledby',tabs[index].id);
    pane.innerHTML=panel(index);
    schedule();
  }
  tabs.forEach((tab,i)=>{
    tab.onclick=()=>select(i,true);
    tab.onkeydown=event=>{
      const target={ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
      if(target==null)return;
      event.preventDefault();
      select(target,true);
      tabs[target].focus();
    };
    tab.onfocus=()=>{if(tab.matches(':focus-visible')){paused=true;schedule();}};
  });
  pane.onclick=event=>{
    if(!event.target.closest('.qw-window'))return;
    const preview=pane.querySelector('img');
    full.alt=preview.alt;
    full.src=preview.currentSrc || preview.src;
    zoom.showModal();
    schedule();
  };
  zoom.onclick=()=>zoom.close();
  zoom.onclose=()=>{if(!events.signal.aborted)schedule();};
  toggle.onclick=()=>{paused=!paused;schedule();};
  root.querySelectorAll('[data-welcome-login]').forEach(button=>button.onclick=()=>{location.hash='login';});
  root.querySelectorAll('[data-welcome-register]').forEach(button=>button.onclick=()=>{location.hash='register';});
  function scroll(target){target.scrollIntoView({behavior:reduce.matches?'instant':'smooth',block:'start'});}
  root.querySelectorAll('[data-welcome-tour]').forEach(button=>button.onclick=()=>scroll(tour));
  root.querySelector('[data-faq]').onclick=()=>scroll(root.querySelector('.qw-faq'));
  reduce.addEventListener('change',()=>{paused=reduce.matches || !!navigator.connection?.saveData;schedule();},options);
  document.addEventListener('visibilitychange',schedule,options);
  const observer=new IntersectionObserver(([entry])=>{
    if(entry.isIntersecting!==visible){visible=entry.isIntersecting;schedule();}
  });
  observer.observe(tour);
  select(0);
  return ()=>{
    events.abort();
    observer.disconnect();
    clearTimeout(timer);
    root.hidden=true;
    root.replaceChildren();
  };
}
