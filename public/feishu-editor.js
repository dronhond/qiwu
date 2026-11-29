const mount = document.getElementById('feishu-mount');
const embedded = window.parent !== window;
const sdkUrl = 'https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/docComponentSdk/lib/1.0.13.js';
let initialized = false;
let mounted = false;
let downloading = false;
let reportedAuthError;
let component;

function notify(type) {
  if (embedded) window.parent.postMessage({type}, location.origin);
}

function isDocument(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /(^|\.)feishu\.cn$/.test(url.hostname) && /^\/(?:docx|docs)\/[a-zA-Z0-9_-]{1,128}\/?$/.test(url.pathname);
  } catch { return false; }
}

async function start(src, auth) {
  if (!isDocument(src) || auth?.url !== location.href || !auth.openId || !auth.appId ||
      !auth.signature || !auth.nonceStr || !Number.isFinite(auth.timestamp) ||
      !Array.isArray(auth.jsApiList) || !auth.jsApiList.includes('DocsComponent')) {
    notify('qiwu:feishu:auth-error');
    return;
  }
  try {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = sdkUrl;
      script.integrity = 'sha384-ByI+3Jm35DTJyYP7o91f9XfO5Fbo93VtYoHHT5FJBP1E7HiysgWxaZnXsD4A1N++';
      script.crossOrigin = 'anonymous';
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    mount.replaceChildren();
    component = new window.DocComponentSdk({
      src, mount, auth, size: {width:'100%', height:'100%'},
      onMountSuccess: () => {
        mounted = true;
        notify('qiwu:feishu:mounted');
        Promise.resolve(component?.setFeatureConfig({extensions:{suiteNavBar:{disable:false,docComponentHeader:{
          moreMenu:{enable:true,items:{export:{enable:true}}}
        }}}})).catch(() => {});
      },
      onAuthError: error => {
        reportedAuthError = String(error);
        notify('qiwu:feishu:auth-error');
      },
      onMountTimeout: () => notify('qiwu:feishu:error'),
      onError: () => notify('qiwu:feishu:error')
    });
    await component.start();
  } catch { notify('qiwu:feishu:error'); }
}

// SDK 1.0.13 rethrows its already reported authentication error on a detached promise.
window.addEventListener('unhandledrejection', event => {
  const error = event.reason;
  if (reportedAuthError !== undefined && error?.message === reportedAuthError && error.stack?.includes(sdkUrl)) {
    reportedAuthError = undefined;
    event.preventDefault();
  }
});

async function download(format) {
  if (!mounted || downloading || !['docx','pdf'].includes(format)) return;
  downloading = true;
  try {
    const result = await component.invoke('EXPORT_BY_TYPE', format);
    notify(result?.code === 0 ? 'qiwu:feishu:exported' : 'qiwu:feishu:export-error');
  } catch { notify('qiwu:feishu:export-error'); }
  finally { downloading = false; }
}

window.addEventListener('message', event => {
  if (!embedded || event.origin !== location.origin || event.source !== window.parent) return;
  if (event.data?.type === 'qiwu:feishu:init' && !initialized) {
    initialized = true;
    void start(event.data.src, event.data.auth);
  } else if (event.data?.type === 'qiwu:feishu:export') {
    void download(event.data.format);
  }
});
window.addEventListener('pagehide', () => component?.destroy(), {once:true});
if (embedded) {
  mount.replaceChildren();
  notify('qiwu:feishu:ready');
}
