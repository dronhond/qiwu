// A tab's organization stays fixed for the lifetime of the document.
let selectedOrganization;
export function bindOrganization(id) {
  if(selectedOrganization!==undefined && selectedOrganization!==id) throw Error('组织已切换，请刷新页面。');
  selectedOrganization=id||null;
}
function boundId() {
  if(!selectedOrganization)throw Error('请先选择一个组织。');
  return selectedOrganization;
}
export function orgFetch(url,options={}) {
  const target=new URL(url,location.href);
  const api=new URL('./api/',location.href);
  if(target.origin!==api.origin || !target.pathname.startsWith(api.pathname))throw Error('组织请求地址无效。');
  const headers=new Headers(options.headers);
  headers.set('X-Qiwu-Organization',boundId());
  return fetch(url,{...options,headers,redirect:'error'});
}
export function bindOrgXhr(xhr) {
  xhr.setRequestHeader('X-Qiwu-Organization',boundId());
}
