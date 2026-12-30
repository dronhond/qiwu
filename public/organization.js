import {orgFetch} from './org-context.js';
import {invitations} from './invitations.js';
import {presenceBadge} from './presence.js';

const permissionNames={files:'文件与传输',repositories:'代码仓库',documents:'云文档','projects.publish':'发布项目','projects.accept':'验收项目'};
const statuses={pending:'待审批',active:'已启用',disabled:'已停用'};
const positions=['主美','美术','策划','程序','音乐','制作人','项目管理','运营'];
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const notice='<p data-org-notice role="status" aria-live="polite"></p>';
const submit=text=>'<button class="primary-button" type="submit">'+text+'</button>';
const secondary=(id,text)=>'<button class="secondary-button" type="button" data-org-action="'+id+'">'+text+'</button>';
const positionList='<datalist id="org-positions">'+positions.map(v=>'<option value="'+v+'"></option>').join('')+'</datalist>';
const input=(name,label,attrs,value='')=>'<label class="org-field">'+label+'<input name="'+name+'" '+attrs+' value="'+escape(value)+'"></label>';
const nameInput=()=>input('username','登录名','required minlength="3" maxlength="40" pattern="[a-z0-9][a-z0-9._\\-]{2,39}" title="3–40 位小写字母、数字、点、下划线或短横线，以字母或数字开头" autocomplete="username" autocapitalize="none" spellcheck="false"');
const displayInput=v=>input('displayName','显示名称','required maxlength="64" autocomplete="off"',v);
const positionInput=v=>input('position','组织岗位','list="org-positions" maxlength="32" placeholder="选择或输入岗位" autocomplete="off"',v);
const passInput=(key,label,current=false,required=true)=>input(key,label,'type="password" '+(required?'required ':'')+
  (current?'autocomplete="current-password"':'minlength="12" maxlength="128" autocomplete="new-password" placeholder="12–128 个字符"'));
const fieldValues=form=>Object.fromEntries(new FormData(form));

async function request(path,method='GET',body,scoped=false) {
  // Leave time for the mail relay's 30-second deadline, including the response body.
  const controller=path==='email/code'?new AbortController():null;
  const signal=controller?.signal;
  const timer=controller && setTimeout(()=>controller.abort(),40_000);
  let response,result;
  try {
    response=await (scoped?orgFetch:fetch)('./api/org/'+path,{method,signal,cache:'no-store',credentials:'same-origin',redirect:'error',
      headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});
    result=await response.json();
  } catch {
    if(signal){
      const cause=signal.aborted?'请求超时':'网络或服务响应异常';
      throw Error(cause+'，无法确认验证码是否发出。请重新获取并使用最新验证码。');
    }
    if(!response)throw Error('暂时无法连接组织服务，请检查网络后重试。');
  } finally {
    if(controller)clearTimeout(timer);
  }
  if(!response.ok || !result) throw Object.assign(Error(result?.error||'组织服务暂时不可用。'),{status:response.status,retryAfter:result?.retryAfter});
  return result;
}

function formAction(form,action) {
  form.onsubmit=async event=>{
    event.preventDefault();
    const btn=form.querySelector('[type="submit"]');
    if(btn.disabled)return;
    const feedback=form.querySelector('[data-org-notice]');
    feedback.textContent='正在提交…';
    btn.disabled=true;
    try {feedback.textContent=await action(fieldValues(form))||'';}
    catch(error){feedback.textContent=error.message;}
    finally{btn.disabled=false;}
  };
}

function requireMatch(data) {
  if(data.newPassword!==data.confirmPassword)throw Error('两次填写的新密码不同。');
  return {currentPassword:data.currentPassword,newPassword:data.newPassword};
}
function passFields() {
  return passInput('currentPassword','当前密码',true)+passInput('newPassword','新密码')+passInput('confirmPassword','确认新密码');
}
function signalSession() {
  try{localStorage.setItem('qiwu.org.session-event',crypto.randomUUID());}catch{}
}
async function logout() {
  await request('logout','POST',{});signalSession();history.replaceState(null,'',location.pathname);location.reload();
}
// Keep a delivery receipt in this page only so a user can return to the form and enter the code from their inbox.
const emailDeliveries=new Map();
function emailFields() {
  return input('email','邮箱地址','type="email" inputmode="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required placeholder="name@example.com"')+
    '<div class="org-otp-row">'+input('code','邮箱验证码','type="text" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{6}" minlength="6" maxlength="6" placeholder="6 位数字"')+
    '<button type="button" class="secondary-button" data-send-code>获取验证码</button></div><p class="org-email-message" role="status"></p>';
}
export function connectEmail(form,purpose) {
  const email=form.elements.email,code=form.elements.code,send=form.querySelector('[data-send-code]'),message=form.querySelector('.org-email-message');
  let sending=false,timer;
  const address=()=>email.value.trim().toLowerCase();
  function update() {
    clearTimeout(timer);
    if(!form.isConnected)return;
    const receipt=emailDeliveries.get(address());
    const left=Math.ceil(((receipt?.retryAt||0)-Date.now())/1000);
    send.disabled=sending || left>0;
    send.textContent=sending?'发送中…':left>0?left+' 秒后重发':receipt?.purpose===purpose?'重新获取':'获取验证码';
    if(left>0)timer=setTimeout(update,500);
  }
  email.addEventListener('input',()=>{code.value='';message.textContent='';update();});
  send.onclick=async()=>{
    if(send.disabled||!email.reportValidity())return;
    const destination=address();
    sending=true;update();message.textContent='';
    try {
      const result=await request('email/code','POST',{purpose,email:destination});
      const now=Date.now();
      for(const [key,receipt] of emailDeliveries)if(now>=Math.max(receipt.until||0,receipt.retryAt))emailDeliveries.delete(key);
      emailDeliveries.set(destination,{id:result.challengeId,purpose,until:now+result.expiresIn*1000,retryAt:now+result.resendAfter*1000});
      if(!form.isConnected||destination!==address())return;
      code.value='';message.textContent=purpose==='login'?'若此邮箱已绑定账号，稍后会收到验证码邮件。':'验证邮件发送请求已提交，请查看收件箱或垃圾邮件。';
      code.focus();
    }catch(error){
      if(Number.isSafeInteger(error.retryAfter) && error.retryAfter>0){
        const previous=emailDeliveries.get(destination);
        emailDeliveries.set(destination,{...previous,retryAt:Math.max(previous?.retryAt||0,Date.now()+error.retryAfter*1000)});
      }
      if(form.isConnected&&destination===address())message.textContent=error.message;
    }
    finally{sending=false;update();}
  };
  update();
  return data=>{
    const destination=address(),receipt=emailDeliveries.get(destination);
    if(!receipt||receipt.purpose!==purpose)throw Error('请先为当前邮箱获取验证码。');
    if(Date.now()>=receipt.until)throw Error('验证码已过期，请重新获取。');
    return {...data,email:destination,challengeId:receipt.id};
  };
}
function gate(host,user,onReady,message='',{registerInitially=false,onHome,onSwitchMode}={}) {
  let mode=user?.mustChangePassword?'password':registerInitially?'register':'login';
  function draw(rememberMe=false) {
    const register=mode==='register', password=mode==='password', emailCode=mode==='emailCode';
    const isLogin=mode==='login'||emailCode;
    const title=password?'设置新密码':register?'注册栖物账号':'登录栖物';
    document.title=title+' · 栖物';
    const extra=password?'首次登录请更新初始密码。':register?'注册后可以创建自己的组织，或用组织号加入团队。':'登录账号，进入你的组织工作台。';
    const fields=password?passFields():emailCode?emailFields():register?nameInput()+displayInput('')+passInput('password','密码')+emailFields():nameInput()+passInput('password','密码',true);
    const tabs=register||password?'':'<div class="org-login-tabs" role="group" aria-label="登录方式"><button type="button" data-login="login" aria-pressed="'+!emailCode+'">密码登录</button><button type="button" data-login="emailCode" aria-pressed="'+emailCode+'">邮箱验证码登录</button></div>';
    const remember=isLogin?'<label class="org-remember"><input type="checkbox" name="rememberMe" autocomplete="off">30 天内自动登录</label>':'';
    const back=onHome&&!password?'<button type="button" data-back-home>返回首页</button>':'';
    host.innerHTML='<div class="org-auth"><div class="org-auth-brand"><svg width="34" height="34" aria-hidden="true"><use href="#i-qiwu"/></svg><strong>栖物</strong>'+back+'</div>'+
      '<h1>'+title+'</h1><p class="org-subtitle">'+extra+'</p>'+tabs+'<form class="org-form">'+fields+remember+notice+submit(password?'保存新密码':register?'创建账号':'登录')+'</form>'+
      '<button class="org-switch" type="button" data-mode>'+(password?'退出账号':register?'已有账号，去登录':'注册新账号')+'</button></div>';
    if(back)host.querySelector('[data-back-home]').onclick=onHome;
    const form=host.querySelector('form');
    if(isLogin)form.elements.rememberMe.checked=rememberMe;
    const verified=register||emailCode?connectEmail(form,register?'register':'login'):null;
    for(const tab of host.querySelectorAll('[data-login]'))tab.onclick=()=>{if(mode!==tab.dataset.login){mode=tab.dataset.login;draw(form.elements.rememberMe.checked);}};
    form.querySelector('[data-org-notice]').textContent=message;message='';
    host.querySelector('[data-mode]').onclick=async()=>{
      if(password){try{await logout();}catch(e){form.querySelector('[data-org-notice]').textContent=e.message;}return;}
      mode=register?'login':'register';onSwitchMode?.(mode);draw();
    };
    formAction(form,async data=>{
      if(isLogin)data.rememberMe=form.elements.rememberMe.checked;
      const result=password?await request('password','POST',requireMatch(data)):await request(register?'register':emailCode?'email/login':'login','POST',verified?verified(data):data);
      if(!result.user)throw Error('无法确认登录状态，请重试。');
      signalSession();
      if(result.user.mustChangePassword)gate(host,result.user,onReady);
      else onReady(result.user);
    });
  }
  draw();
}

function permissionsField(user) {
  const assigned=user.assignedPermissions||user.permissions;
  return '<fieldset class="org-perms"><legend>普通成员权限</legend>'+Object.entries(permissionNames).map(([value,label])=>
    '<label><input type="checkbox" name="permission" value="'+value+'" '+(assigned.includes(value)?'checked':'')+'>'+label+'</label>').join('')+'</fieldset>';
}

function policyField(direct) {
  return '<label class="org-field">加入方式<select name="allowDirectJoin"><option value="false" '+(!direct?'selected':'')+'>管理员审批后加入</option><option value="true" '+(direct?'selected':'')+'>持组织号直接加入</option></select></label>';
}
function nameField(value='') {return input('name','组织名称','required maxlength="64" autocomplete="off"',value);}
function copyCode(host,code) {
  const button=host.querySelector('[data-org-action="copy"]');
  button.onclick=async()=>{
    try{await navigator.clipboard.writeText(code);button.textContent='已复制';}
    catch{const range=document.createRange();range.selectNodeContents(host.querySelector('[data-code]'));const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);button.textContent='请复制选中的组织号';}
  };
}
function setupLeave(host) {
  let submitting=false;
  const dirty=new Set();
  host.addEventListener('input',event=>{if(event.target.form)dirty.add(event.target.form);});
  host.addEventListener('change',event=>{if(event.target.form)dirty.add(event.target.form);});
  host.addEventListener('qiwu:beforeleave',event=>{
    if(submitting || [...dirty].some(form=>form!==event.detail?.form && host.contains(form)) && !confirm('有尚未保存的填写内容，继续离开？'))event.preventDefault();
  });
  return {saved(form){dirty.delete(form)},pending(value){submitting=value}};
}
function renderOrganizations(host,ctx) {
  const user=ctx.user, active=user.activeOrganization;
  const guard=setupLeave(host);
  host.innerHTML='<div class="v-heading"><h1>我的组织</h1>'+secondary('refresh','刷新组织状态')+'</div>'+
    (!active?'<p class="org-onboard">创建或加入一个组织，开始与团队共享项目文件、仓库和文档。</p>':'')+
    '<section class="panel org-panel"><h2>组织列表</h2><div data-org-list></div>'+notice+'</section>'+
    '<div class="org-account-grid org-actions-grid"><section class="panel org-panel"><h2>加入组织</h2><p class="org-subtitle">向团队索取组织号；需要审批时，可以在这里查看结果。</p>'+
    '<form class="org-form" data-join>'+input('code','组织号','required minlength="12" maxlength="12" pattern="[0-9A-Fa-f]{12}" placeholder="12 位组织号" autocomplete="off" spellcheck="false"')+positionInput('')+notice+submit('加入组织')+'</form></section>'+
    '<section class="panel org-panel"><h2>创建组织</h2><p class="org-subtitle">创建后，你将成为这个组织的管理员。</p><form class="org-form" data-create>'+nameField()+positionInput('')+policyField(false)+notice+submit('创建并进入')+'</form></section></div>'+positionList;
  const list=host.querySelector('[data-org-list]'), msg=list.nextElementSibling;
  async function reloadAfter(action,payload,form) {
    if(!ctx.mayChange(form))return;
    guard.pending(true);
    try{
      const {user:next}=await request(action,'POST',payload);
      guard.saved(form);
      const switched=next.activeOrganization?.id!==active?.id;
      ctx.restart(switched?'dashboard':'organizations');
    }finally{guard.pending(false);}
  }
  for(const org of user.organizations||[]) {
    const current=org.id===active?.id;
    const row=document.createElement('div');row.className='org-tenant';
    const state=org.status==='pending'?'等待审批':org.status==='disabled'?'已停用':current?'当前组织':'已加入';
    row.innerHTML='<div><strong>'+escape(org.name)+'</strong><small>'+escape(org.position||'')+(org.position?' · ':'')+
      escape(org.isAdmin?'管理员':'成员')+'</small>'+(org.status==='active'?'<small>组织号 <code data-code>'+escape(org.code)+'</code></small>':'')+'</div><span class="org-status" data-status="'+escape(org.status)+'">'+state+'</span>';
    if(org.status==='pending' || (!active && org.status==='active')){
      const btn=document.createElement('button');btn.className='secondary-button';btn.type='button';
      btn.textContent=org.status==='pending'?'撤回申请':'进入工作台';
      btn.onclick=async()=>{
        if(org.status==='pending'&&!confirm('撤回加入「'+org.name+'」的申请？'))return;
        btn.disabled=true;
        try{await reloadAfter(org.status==='pending'?'cancel':'switch',{organizationId:org.id});}catch(e){msg.textContent=e.message;}
        finally{btn.disabled=false;}
      };
      row.append(btn);
    }
    list.append(row);
  }
  if(!list.children.length){const p=document.createElement('p');p.className='org-hint';p.textContent='你还没有加入任何组织。';list.append(p);}
  host.querySelector('[data-org-action="refresh"]').onclick=()=>{if(ctx.mayChange())location.reload();};
  for(const [selector,route] of [['[data-create]','organizations'],['[data-join]','join']]){
    const form=host.querySelector(selector);
    formAction(form,data=>{
      if(data.code)data.code=data.code.trim().toUpperCase();
      if(route==='organizations')data.allowDirectJoin=data.allowDirectJoin==='true';
      return reloadAfter(route,data,form);
    });
  }
}
function renderMembers(host,ctx) {
  const org=ctx.user.activeOrganization, guard=setupLeave(host);
  host.innerHTML='<div class="v-heading"><h1>组织成员</h1></div><section class="panel org-panel org-rules"><h2>组织设置</h2><p>邀请成员使用组织号 <code data-code>'+escape(org.code)+'</code> '+secondary('copy','复制组织号')+'</p>'+
    invitations.adminControls()+
    '<form class="org-form" data-rules>'+nameField(org.name)+policyField(org.allowDirectJoin)+notice+submit('保存组织设置')+'</form></section>'+
    '<section class="panel org-panel"><h2>成员列表</h2><p data-count></p><div data-list role="status">正在读取成员…</div></section><section class="panel org-panel" data-editor hidden></section>';
  copyCode(host,org.code);
  invitations.bindAdmin(host,request);
  const rules=host.querySelector('[data-rules]');
  formAction(rules,async data=>{
    const {user}=await request('organization','PATCH',{name:data.name,allowDirectJoin:data.allowDirectJoin==='true'},true);
    guard.saved(rules);ctx.profileChanged(user);return '组织设置已保存。';
  });
  const editor=host.querySelector('[data-editor]'), list=host.querySelector('[data-list]');
  async function refreshList(message='') {
    try{
      const {users}=await request('users','GET',undefined,true);
      if(!host.isConnected)return;
      const sorted=users.slice().sort((a,b)=>Number(b.status==='pending')-Number(a.status==='pending')||a.username.localeCompare(b.username));
      const waiting=sorted.filter(u=>u.status==='pending').length;
      host.querySelector('[data-count]').textContent=message||('共 '+sorted.length+' 人'+(waiting?'，'+waiting+' 人待审批':''));
      list.replaceChildren();
      for(const user of sorted){
        const row=document.createElement('div');row.className='org-member';
        row.innerHTML='<div><strong>'+escape(user.displayName)+'</strong> '+(user.status==='active'?presenceBadge(user.id):'')+'<small>'+escape(user.username)+(user.position?' · '+escape(user.position):'')+'</small></div>'+
          '<span>'+escape(user.isAdmin?'管理员':'成员')+'</span><span class="org-status" data-status="'+escape(user.status)+'">'+escape(statuses[user.status])+'</span>'+
          secondary('edit',user.status==='pending'?'审批':'管理');
        row.querySelector('button').onclick=()=>edit(user);list.append(row);
      }
      ctx.presence?.refresh();
    }catch(e){list.textContent=e.message;const retry=document.createElement('button');retry.className='text-button';retry.textContent='重新读取';retry.onclick=()=>refreshList();list.append(retry);}
  }
  function edit(user) {
    if(editor.querySelector('form') && !ctx.mayChange())return;
    editor.hidden=false;
    editor.innerHTML='<h2>'+(user.status==='pending'?'审批入组申请':'管理成员')+'</h2><form class="org-form">'+
      '<p>'+escape(user.displayName)+' · '+escape(user.username)+'</p>'+positionInput(user.position)+
      '<label class="org-field">'+(user.status==='pending'?'审批结果':'成员状态')+'<select name="status">'+Object.entries(statuses).map(([key,val])=>'<option value="'+key+'" '+((user.status==='pending'?'active':user.status)===key?'selected':'')+'>'+val+'</option>').join('')+'</select></label>'+
      '<label class="org-check"><input type="checkbox" name="isAdmin" '+(user.isAdmin?'checked':'')+'>组织管理员</label>'+permissionsField(user)+
      '<p class="org-hint">组织管理员拥有全部功能权限。普通成员可按上方勾选的权限发布或验收项目。</p>'+notice+
      '<div class="dialog-actions">'+secondary('cancel','取消')+submit('保存更改')+'</div></form>'+positionList;
    const form=editor.querySelector('form');
    const admin=form.elements.isAdmin;
    const perms=form.querySelector('[name="permission"]').closest('fieldset');
    const sync=()=>{perms.disabled=admin.checked;};
    admin.onchange=sync;sync();
    form.querySelector('[data-org-action=cancel]').onclick=()=>{editor.hidden=true;editor.replaceChildren();};
    formAction(form,async data=>{
      const body={status:data.status,position:data.position,isAdmin:admin.checked,
        permissions:Array.from(form.querySelectorAll('[name="permission"]:checked'),el=>el.value)};
      for(const key of Object.keys(body)){
        const previous=key==='permissions'?(user.assignedPermissions||user.permissions):user[key];
        if(JSON.stringify(body[key])===JSON.stringify(previous))delete body[key];
      }
      if(!Object.keys(body).length)return '成员资料没有更改。';
      await request('users/'+encodeURIComponent(user.id),'PATCH',body,true);
      if(!host.isConnected)return;
      editor.hidden=true;editor.replaceChildren();
      guard.saved(form);
      if(user.id===ctx.user.id){signalSession();location.reload();return;}
      await refreshList('成员资料已更新。');
      return '';
    });
    editor.scrollIntoView({block:'nearest'});form.querySelector('input').focus();
  }
  void refreshList();
}

function renderAccount(host,ctx) {
  const u=ctx.user, active=u.activeOrganization, guard=setupLeave(host);
  host.innerHTML='<div class="v-heading"><h1>我的账号</h1>'+secondary('logout','退出登录')+'</div><div class="org-account-grid"><section class="panel org-panel"><h2>账号资料</h2>'+
    '<p class="org-subtitle">'+escape(u.username)+(active?' · '+escape(active.name)+' · '+(u.isAdmin?'组织管理员':'组织成员'):'')+'</p><form class="org-form" data-profile>'+displayInput(u.displayName)+(active?positionInput(u.position):'')+
    (active?'<p class="org-hint">当前组织可用功能：'+escape(u.isAdmin?'全部功能':u.permissions.map(p=>permissionNames[p]).filter(Boolean).join('、')||'尚未分配')+'</p>':'')+notice+submit('保存资料')+'</form></section>'+
    '<section class="panel org-panel"><h2>修改密码</h2><form class="org-form" data-password>'+passFields()+notice+submit('更新密码')+'</form></section>'+
    '<section class="panel org-panel" data-email-panel><h2>登录邮箱</h2><div data-email-body></div></section></div>'+positionList;
  const emailBody=host.querySelector('[data-email-body]');
  function showEmail(masked) {
    emailBody.innerHTML='<p class="org-email-bound"><strong>'+escape(masked)+'</strong><span>已验证</span></p><p class="org-hint">可以使用该邮箱接收验证码登录。</p>';
  }
  if(u.emailMasked)showEmail(u.emailMasked);
  else{
    emailBody.innerHTML='<p class="org-hint">绑定后，可用邮箱验证码登录。</p><form class="org-form" data-email-bind>'+
      emailFields()+passInput('currentPassword','确认账号密码',true)+notice+submit('绑定邮箱')+'</form>';
    const bindForm=emailBody.querySelector('form'),verified=connectEmail(bindForm,'bind');
    formAction(bindForm,async data=>{
      guard.pending(true);
      try{
        const {user}=await request('email/bind','POST',verified(data));
        guard.saved(bindForm);ctx.profileChanged(user);signalSession();showEmail(user.emailMasked);
      }finally{guard.pending(false);}
    });
  }
  formAction(host.querySelector('[data-profile]'),async data=>{
    const {user}=await request('profile','PATCH',data,!!active);guard.saved(host.querySelector('[data-profile]'));ctx.profileChanged(user);return '账号资料已保存。';
  });
  formAction(host.querySelector('[data-password]'),async data=>{
    await request('password','POST',requireMatch(data));const form=host.querySelector('[data-password]');form.reset();guard.saved(form);signalSession();return '密码已更新。';
  });
  host.querySelector('[data-org-action=logout]').onclick=async()=>{
    if(!ctx.mayChange())return;
    try{await logout();}catch(e){host.querySelector('[data-org-notice]').textContent=e.message;}
  };
}

export const organization={request,gate,renderAccount,renderMembers,renderOrganizations,signalSession};
