import {bindOrganization,orgFetch} from './org-context.js';

const query = new URLSearchParams(location.search);
history.replaceState(null, '', location.pathname);
const result = document.getElementById('connection-result');

async function finish() {
  if (query.has('error')) {
    result.textContent = '飞书授权未完成。你可以返回栖物，重新连接自己的飞书账号。';
    return;
  }
  const code = query.get('code');
  const state = query.get('state');
  if (!code || !state) {
    result.textContent = '请从栖物的「飞书云文档」页面发起授权。';
    return;
  }
  const options = {cache:'no-store', credentials:'same-origin', referrerPolicy:'no-referrer', redirect:'error'};
  const session = await fetch('./api/org/session', options);
  if (!session.ok) throw Error();
  const {user} = await session.json();
  if (!user?.activeOrganization?.id) {
    result.textContent = '请返回栖物，登录并进入发起授权的组织后重新连接。';
    return;
  }
  bindOrganization(user.activeOrganization.id);
  const response = await orgFetch('./api/feishu/callback', {...options, method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify({code,state})});
  if (!response.ok) throw Error();
  location.replace('./#feishu-documents');
}
finish().catch(() => {
  result.textContent = '未能完成连接。请返回原组织重新授权，或联系管理员检查飞书应用配置。';
});
