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
  ['file','云文档','在同一份文档上讨论','用标题整理大纲，插入图片和表格。选中一句话添加批注，作者可以直接在原文旁查看反馈。'],
  ['project','项目管理','每个项目都有负责人','发布项目时指定负责人和截止时间。负责人提交交付成果后，由有权限的成员验收。'],
  ['folder','文件库','把素材放在统一的目录里','连接腾讯云 COS，在浏览器中直接上传、预览和下载文件。整理素材时可以改名，或移到其他目录。'],
  ['chat','团队聊天','把讨论留在项目组里','管理员可以为项目建立工作群。要单独确认细节时，查看成员在线状态，直接发起私聊。']
];
const pin = '<svg viewBox="0 0 24 24" width="19" height="19"><path fill="currentColor" stroke="white" stroke-width="1.6" d="m2 2 19 9-9 2-2 9Z"/></svg>';
function documentView(){
  return `<div class="qw-paper">
    <div class="qw-article">
      <h3>夏日海岛拍摄计划</h3>
      <div class="qw-meta">${avatar(0)}许初<span>更新于 10:24</span></div>
      ${picture}
      <h4>01　拍摄主题</h4>
      <p>以海风和帆船为线索，记录<mark>清晨第一束光</mark>落在海面上的瞬间。</p>
      <div class="qw-pointer">${pin}<b>陆川</b></div>
    </div>
    <aside class="qw-notes"><strong>${icon('chat')}批注</strong>
      <div><b>${avatar(1)}陆川<time>10:18</time></b>
      <blockquote>清晨第一束光</blockquote>
      <p>日出前半小时到码头，先拍一组帆船的远景吧。</p>
      <b>${avatar(0)}许初<time>10:24</time></b><p>好，我来补充分镜。</p></div>
    </aside></div>`;
}
function projectsView(){
  const rows = [
    ['拍摄方案定稿',0,'06 月 12 日','已验收'],['海岛取景勘察',1,'06 月 15 日','待验收'],
    ['夏日主题海报',2,'06 月 18 日','进行中'],['短片现场拍摄',1,'06 月 21 日','进行中'],
    ['主题音乐制作',3,'06 月 25 日','进行中']
  ];
  return `<div class="qw-projects"><h3>项目管理</h3>
    <div>项目名称<span>负责人</span><time>截止日期</time><span>项目状态</span></div>
    ${rows.map(([title,user,date,status],i)=>`<div><strong>${icon('project')}${title}</strong>
      <span>${avatar(user)}${people[user]}</span><time>${date}</time><span><em class="qw-status-${i}">${status}</em></span></div>`).join('')}
    </div>`;
}
function filesView(){
  return `<div class="qw-files"><h3>海岛拍摄素材</h3>
    <div>${['原始照片','平面设计','视频素材','拍摄脚本'].map(name=>'<span>'+icon('folder')+name+'</span>').join('')}</div>
    <div>${['海湾全景.png','码头取景.png','远山与海.png','风帆特写.png'].map(name=>'<div><div>'+picture+'</div>'+name+'</div>').join('')}</div>
    <p>${icon('upload')}风帆特写.png <span></span>上传完成</p></div>`;
}
function chatView(){
  return `<div class="qw-talk">
    <aside><b>工作群</b><strong>海岛拍摄组</strong>品牌设计组<b>私聊</b>${people.slice(1).map((p,i)=>'<span>'+avatar(i+1)+p+'</span>').join('')}</aside>
    <div><strong>海岛拍摄组</strong>
    ${[[1,'今天的取景图已放进文件库，大家看看。'],[2,'第二个机位很适合横版海报。'],[0,'那就用「海湾全景」做横版封面吧。'],[1,'可以！我再补一张竖版。']].map(([i,message])=>`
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
      <h1>一个工作台<span class="qw-comma">，</span><span>连接整个团队</span></h1>
      <p>在栖物，一起写文档、管项目、共享文件，<wbr>随时和团队沟通。</p>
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
  document.title='栖物 Qiwu · 团队协作工作台';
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
