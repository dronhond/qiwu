function bindAdmin(host,request) {
  const button=host.querySelector('[data-create-invite]'),output=host.querySelector('[data-invite-output]');
  const input=output.querySelector('[data-invite-url]'),revoke=output.querySelector('[data-revoke-invite]');
  const feedback=host.querySelector('[data-invite-message]');
  let current;
  button.onclick=async()=>{
    button.disabled=revoke.disabled=true;
    try {
      current=await request('invitations','POST',{},true);
      const link=new URL(location.pathname,location.origin);
      link.hash='invite='+current.token;
      input.value=link.href;
      output.hidden=false;
      const until=new Date(current.expiresAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
      output.querySelector('small').textContent=until+' 前有效';
      try {await navigator.clipboard.writeText(link.href);feedback.textContent='已复制邀请链接，可以发给团队成员。';}
      catch {input.focus();input.select();feedback.textContent='请复制已选中的邀请链接。';}
    }catch(error){feedback.textContent=error.message;}
    finally{button.disabled=revoke.disabled=false;}
  };
  revoke.onclick=async()=>{
    if(!current || !confirm('停用这条邀请链接？已加入的成员可以继续工作。'))return;
    button.disabled=revoke.disabled=true;
    try {
      await request('invitations','DELETE',{token:current.token},true);
      current=null;input.value='';output.hidden=true;feedback.textContent='邀请链接已停用。';button.focus();
    }catch(error){feedback.textContent=error.message;}
    finally{button.disabled=revoke.disabled=false;}
  };
}
function adminControls() {
  return '<div class="org-invite-tools"><button type="button" class="secondary-button" data-create-invite>复制邀请链接</button>'+
    '<div class="org-invite-output" data-invite-output hidden><label class="org-field">组织邀请链接<input readonly data-invite-url></label>'+
    '<div class="org-invite-actions"><small></small><button type="button" class="text-button" data-revoke-invite>停用链接</button></div></div>'+
    '<p data-invite-message data-org-notice role="status"></p></div>';
}
async function show(host,{token,user,request,onLogin,onExit,onJoined,mayChange}) {
  const card=document.createElement('section');
  card.className='panel org-panel org-auth org-invite-card';
  card.innerHTML='<h1>组织邀请</h1><p data-policy class="org-subtitle" role="status">正在读取邀请…</p>'+
    '<form class="org-form" hidden><label class="org-field">组织岗位<input name="position" maxlength="32" placeholder="选填"></label>'+
    '<p data-org-notice role="status"></p><button class="primary-button" type="submit"></button></form>'+
    '<div class="org-invite-actions"><button hidden type="button" class="primary-button" data-login-invite>登录或注册</button>'+
    '<button type="button" class="text-button" data-exit-invite>返回栖物</button></div>';
  host.replaceChildren(card);
  const form=card.querySelector('form'),button=form.querySelector('button');
  const description=card.querySelector('[data-policy]'),login=card.querySelector('[data-login-invite]');
  card.querySelector('[data-exit-invite]').onclick=onExit;
  try{
    const invite=await request('invitation/preview','POST',{token});
    if(!card.isConnected)return;
    card.querySelector('h1').textContent='加入「'+invite.name+'」';
    const status=invite.membership;
    description.textContent=status==='disabled'?'你的成员资格已停用，请联系组织管理员。':status==='pending'?'你已提交申请，正在等待管理员审批。':
      status==='active'?'你已经是这个组织的成员。':invite.allowDirectJoin?'确认后即可进入这个组织的工作台。':'这个组织需要管理员审批，申请通过后即可进入工作台。';
    if(!user){login.hidden=false;login.onclick=onLogin;return;}
    if(status==='pending'||status==='disabled')return;
    button.textContent=status==='active'?'进入工作台':invite.allowDirectJoin?'加入组织':'申请加入';
    form.querySelector('label').hidden=status==='active';
    form.hidden=false;
    let pending=false;
    host.addEventListener('qiwu:beforeleave',event=>{
      if(!card.isConnected)return;
      if(pending || (event.detail?.form!==form && form.elements.position.value && !confirm('放弃已填写的组织岗位？')))event.preventDefault();
    });
    form.onsubmit=async event=>{
      event.preventDefault();
      if(pending || !mayChange(form))return;
      pending=true;button.disabled=true;
      try{
        const {joinStatus}=await request('join','POST',{token,position:form.elements.position.value.trim()});
        onJoined(joinStatus);
      }catch(error){form.querySelector('[data-org-notice]').textContent=error.message;}
      finally{pending=false;button.disabled=false;}
    };
  }catch(error){description.textContent=error.message;}
}
export const invitations={adminControls,bindAdmin,show};
