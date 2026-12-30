// The public tour is local to the page. All people, files and projects below are fictional.
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const shape = paths => '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">'+paths+'</svg>';
const arrow = shape('<path d="M4 12h15m-6-6 6 6-6 6"/>');
const northEast = shape('<path d="M6 18 18 6M6 6h12v12"/>');
const play = shape('<path fill="currentColor" d="M7 5v14l12-7z"/>');
const pause = shape('<path stroke-width="3.5" d="M8.5 6v12m7-12v12"/>');
const logo = '<svg width="38" height="38" aria-hidden="true"><use href="#i-qiwu"/></svg>栖物';
const github = '<a href="https://github.com/dronhond/qiwu" target="_blank" rel="noopener noreferrer">开源仓库'+northEast+'</a>';
const people = ['许初','陆川','林音','陈青'];
const avatar = i => '<span class="qw-face qw-face-'+i+'">'+people[i][0]+'</span>';
const picture = '<img class="qw-photo" alt="" src="./summer-coast.svg" width="1000" height="300">';
const entries = [
  ['grid','工作台'],['project','项目管理'],['chat','团队聊天'],['folder','文件库'],
  ['cloud','团队网盘'],['code','代码仓库'],['file','云文档'],['roles','组织成员']
];
const captions = [
  ['file','云文档','把修改意见留在分镜旁','把分镜图放进策划文档，选中镜头描述添加批注。动画师打开原文，就能看到大家对节奏的建议。'],
  ['project','项目管理','从分镜定稿到动画验收','为原画、动画和关卡开发指定负责人。获得验收权限的制作人可以查看交付说明，验收通过或退回修改。'],
  ['folder','文件库','按场景整理制作素材','连接腾讯云 COS，按场景归档原画、动画和配乐。团队成员可以直接在浏览器中上传、预览和下载素材。'],
  ['chat','团队聊天','美术、动画和程序一起定细节','在制作群里确认镜头时长和进场时机。需要单独对接时，查看同事的在线状态，直接发起私聊。']
];
const pin = '<svg viewBox="0 0 24 24" width="19" height="19"><path fill="currentColor" stroke="white" stroke-width="1.6" d="m2 2 19 9-9 2-2 9Z"/></svg>';
function documentView(){
  return `<div class="qw-paper">
    <div class="qw-article">
      <h3>《潮汐岛》开场分镜</h3>
      <div class="qw-meta">${avatar(0)}许初<span>更新于 10:24</span></div>
      ${picture}
      <h4>镜头 01　驶入灯塔湾</h4>
      <p>帆船驶入海湾，<mark>镜头推向灯塔</mark>。灯光亮起，玩家接管小船。</p>
      <div class="qw-pointer">${pin}<b>陆川</b></div>
    </div>
    <aside class="qw-notes"><strong>${icon('chat')}批注</strong>
      <div><b>${avatar(1)}陆川<time>10:18</time></b>
      <blockquote>镜头推向灯塔</blockquote>
      <p>先留两秒全景，让玩家看清航线。</p>
      <b>${avatar(0)}许初<time>10:24</time></b><p>好，灯塔亮起时再切近景。</p></div>
    </aside></div>`;
}
function projectsView(){
  const rows = [
    ['开场分镜定稿',0,'06 月 12 日','已验收'],['灯塔湾场景原画',1,'06 月 15 日','待验收'],
    ['帆船入港动画',2,'06 月 18 日','进行中'],['新手关卡开发',3,'06 月 21 日','进行中'],
    ['港口配乐录制',0,'06 月 25 日','进行中']
  ];
  return `<div class="qw-projects"><h3>项目管理</h3>
    <div>项目名称<span>负责人</span><time>截止日期</time><span>项目状态</span></div>
    ${rows.map(([title,user,date,status],i)=>`<div><strong>${icon('project')}${title}</strong>
      <span>${avatar(user)}${people[user]}</span><time>${date}</time><span><em class="qw-status-${i}">${status}</em></span></div>`).join('')}
    </div>`;
}
function filesView(){
  return `<div class="qw-files"><h3>潮汐岛 · 灯塔湾</h3>
    <div>${['场景原画','角色设定','过场动画','音乐音效'].map(name=>'<span>'+icon('folder')+name+'</span>').join('')}</div>
    <div>${['海湾全景.png','灯塔设定.png','远山背景.png','帆船原画.png'].map(name=>'<div><div>'+picture+'</div>'+name+'</div>').join('')}</div>
    <p>${icon('upload')}帆船原画.png <span></span>上传完成</p></div>`;
}
function chatView(){
  return `<div class="qw-talk">
    <aside><b>工作群</b><strong>潮汐岛制作组</strong>关卡设计组<b>私聊</b>${people.slice(1).map((p,i)=>'<span>'+avatar(i+1)+p+'</span>').join('')}</aside>
    <div><strong>潮汐岛制作组</strong>
    ${[[1,'灯塔湾的原画交了，等主美验收。'],[2,'开场全景还是两秒吗？'],[0,'对，灯塔亮起后切到玩家视角。'],[3,'好，我来接小船的操作。']].map(([i,message])=>`
      <div class="qw-message ${i===0?'qw-mine':''}">${avatar(i)}<div>${people[i]}<p>${message}</p></div></div>`).join('')}
    </div></div>`;
}
const previews=[documentView,projectsView,filesView,chatView];
function panel(index){
  const [symbol,title,heading,detail]=captions[index];
  return `<div class="qw-window" aria-hidden="true">
    <div class="qw-rail"><strong>${logo}</strong>
    ${entries.map(([id,label])=>'<span class="'+(symbol===id?'qw-current':'')+'">'+icon(id)+label+'</span>').join('')}
    </div>
    <div class="qw-content"><div class="qw-bar">${icon('sidebar-toggle')}<span>工作台</span>${icon('chevron')}<b>${title}</b>
      <div>${[0,1,2].map(avatar).join('')}</div>${icon('more')}</div>
      <div class="qw-view">${previews[index]()}</div></div>
  </div><div class="qw-summary"><h2>${heading}</h2><p>${detail}</p></div>`;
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
      <div id="qw-panel" role="tabpanel" tabindex="0"></div>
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
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const events=new AbortController();
  const options={signal:events.signal};
  let paused=reduce.matches, current=0, timer, visible=true;

  function schedule(){
    clearTimeout(timer);
    const idle=paused || !visible || document.hidden;
    tour.classList.toggle('qw-still',idle);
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
  toggle.onclick=()=>{paused=!paused;schedule();};
  root.querySelectorAll('[data-welcome-login]').forEach(button=>button.onclick=()=>{location.hash='login';});
  root.querySelectorAll('[data-welcome-register]').forEach(button=>button.onclick=()=>{location.hash='register';});
  function scroll(target){target.scrollIntoView({behavior:reduce.matches?'instant':'smooth',block:'start'});}
  root.querySelectorAll('[data-welcome-tour]').forEach(button=>button.onclick=()=>scroll(tour));
  root.querySelector('[data-faq]').onclick=()=>scroll(root.querySelector('.qw-faq'));
  reduce.addEventListener('change',()=>{paused=reduce.matches;schedule();},options);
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
