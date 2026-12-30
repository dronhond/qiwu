import {organization} from './organization.js';
import {invitations} from './invitations.js';
import {entryView,showWelcome} from './welcome.js';

const gate=document.querySelector('#org-gate');
const demo=location.protocol==='file:';
const guestEvents=new AbortController();
let revision=0, closeWelcome, opening=false;

function leaveWelcome(){
  closeWelcome?.();
  closeWelcome=null;
  gate.hidden=false;
  window.scrollTo(0,0);
}

function showError(error){
  leaveWelcome();
  gate.innerHTML='<div class="org-auth"><h1>暂时无法进入工作台</h1><p></p><button type="button" class="secondary-button">重试</button></div>';
  gate.querySelector('p').textContent=error.message;
  gate.querySelector('button').onclick=()=>location.reload();
}

// Load the full client and its styles only after session verification.
async function openWorkspace(user){
  if(opening)return;
  opening=true;
  guestEvents.abort();
  gate.innerHTML='<p role="status">正在进入工作台…</p>';
  try{
    const styles=document.querySelector('#workspace-styles');
    const links=styles.content.cloneNode(true);
    const loaded=[...links.querySelectorAll('link')].map(link=>new Promise((resolve,reject)=>{
      link.onload=resolve;
      link.onerror=()=>reject(Error('工作台样式加载失败，请刷新重试。'));
    }));
    styles.replaceWith(links);
    const [workspace]=await Promise.all([import('./app.js'),...loaded]);
    workspace.startWorkspace(user);
  }catch(error){showError(error);}
}

function enterAfterLogin(user){
  if(['','#login','#register','#account','#organizations'].includes(location.hash)){
    history.replaceState(null,'','#'+(user.activeOrganization?'dashboard':'organizations'));
  }
  void openWorkspace(user);
}
function backHome(){
  history.pushState(null,'',location.pathname+location.search);
  void initialize();
}

async function initialize(){
  if(opening)return;
  if(demo)return openWorkspace(null);
  const attempt=++revision;
  try{
    const {user}=await organization.request('session');
    if(attempt!==revision||opening)return;
    leaveWelcome();
    const view=entryView(user,location);
    if(view==='workspace')return openWorkspace(user);
    if(view==='welcome'){
      gate.hidden=true;
      gate.replaceChildren();
      closeWelcome=showWelcome(document.querySelector('#welcome'));
      return;
    }
    if(view==='invitation'){
      return invitations.show(gate,{token:location.hash.slice(8),user:null,request:organization.request,
        onLogin:()=>organization.gate(gate,null,enterAfterLogin),onExit:backHome});
    }
    const ordinary=view==='login'||view==='register';
    organization.gate(gate,user,enterAfterLogin,'',ordinary?{
      registerInitially:view==='register',
      onHome:backHome,
      onSwitchMode:mode=>history.replaceState(null,'','#'+mode)
    }:{});
  }catch(error){
    if(attempt===revision&&!opening)showError(error);
  }
}

const options={signal:guestEvents.signal};
window.addEventListener('hashchange',initialize,options);
window.addEventListener('storage',async event=>{
  if(event.key!=='qiwu.org.session-event')return;
  try{
    const {user}=await organization.request('session');
    if(user&&!opening)location.reload();
  }catch{ /* The next navigation checks the session again. */ }
},options);
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();},options);
void initialize();
