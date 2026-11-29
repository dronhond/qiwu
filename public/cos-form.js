import {orgFetch} from './org-context.js';

const configEndpoint = './api/config/cos';
const activeForms = new WeakMap();

function accessGuide() {
  return '<details class="cos-guide"><summary>获取密钥与更新 CAM 授权策略</summary><ol>' +
    '<li>填写本组织的完整桶名和地域，复制下方生成的策略。在<a href="https://console.cloud.tencent.com/cam/policy" target="_blank" rel="noopener noreferrer">腾讯云访问管理</a>选择「新建自定义策略 → 按策略语法创建」，粘贴并保存。' +
    '<label for="cos-policy">当前存储桶的授权策略</label><textarea id="cos-policy" class="text-input" rows="6" readonly spellcheck="false" placeholder="请先填写完整桶名和地域代码"></textarea>' +
    '<button type="button" class="secondary-button" data-copy-policy disabled>复制策略</button> <span role="status" data-policy-result></span><p>已有连接使用长期密钥时，请在 CAM 为该密钥所属子用户关联此策略，或更新已关联的自定义策略。可以继续使用原密钥。</p>' +
    '<p>如使用 STS 临时凭据，请核对签发时的会话策略是否允许相应操作。修改会话策略后，重新签发并保存配套的临时密钥和令牌。</p></li>' +
    '<li>首次接入时，可在「用户列表 → 新建用户」为本组织创建专用子用户，勾选「编程访问」，关联刚建的策略。</li>' +
    '<li>在子用户的「API 密钥」中获取 SecretId 和 SecretKey，分别填入下方。<a href="https://cloud.tencent.com/document/product/598/37140" target="_blank" rel="noopener noreferrer">查看密钥创建说明</a></li>' +
    '</ol></details>';
}

export function bucketPolicy(bucket, region) {
  const match = /^[a-z0-9][a-z0-9-]*-(\d+)$/.exec(bucket);
  if (!match || bucket.length > 63 || region.length > 63 || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) return '';
  const actions = [
    'GetBucket','GetBucketVersioning','GetBucketObjectVersions','HeadObject','GetObject','PutObject','DeleteObject',
    'GetObjectACL','PutObjectACL','GetObjectTagging','PutObjectTagging','InitiateMultipartUpload','UploadPart','UploadPartCopy',
    'ListMultipartUploads','ListParts','CompleteMultipartUpload','AbortMultipartUpload'
  ];
  return JSON.stringify({version:'2.0',statement:[{
    effect:'allow', action:actions.map(action=>'cos:'+action),
    resource:['qcs::cos:'+region+':uid/'+match[1]+':'+bucket+'/*']
  }]},null,2);
}

async function copyField(field, status, label) {
  try {
    await navigator.clipboard.writeText(field.value);
    status.textContent = '已复制'+label+'。';
  } catch {
    field.focus();
    field.select();
    status.textContent = '已选中'+label+'，请复制。';
  }
}

function corsGuide() {
  return '<details class="cos-guide cos-cors"><summary>设置浏览器直传的跨域规则（CORS）</summary>' +
    '<p>在腾讯云选择当前存储桶，打开「安全管理 → 跨域访问 CORS 设置 → 添加规则」。</p>' +
    '<label for="cos-origin">来源 Origin</label><div class="cos-origin-row"><input id="cos-origin" readonly spellcheck="false">' +
    '<button class="secondary-button" type="button" data-copy-origin>复制来源</button></div><p data-copy-result role="status"></p>' +
    '<dl class="cos-cors-fields"><dt>操作 Methods</dt><dd><code>GET</code>、<code>PUT</code></dd>' +
    '<dt>允许请求头 Allowed-Headers</dt><dd><code>*</code></dd><dt>暴露响应头 Expose-Headers</dt><dd><code>ETag</code></dd>' +
    '<dt>缓存时间 Max-Age</dt><dd><code>600</code> 秒</dd></dl>' +
    '<p>来源取自当前页面。团队通过其他域名访问时，请把对应来源另填一行。保存规则后，可上传一张图片并打开预览，验证浏览器能直接访问 COS。</p>' +
    '<div class="v-links"><a href="https://console.cloud.tencent.com/cos5/bucket" target="_blank" rel="noopener noreferrer">打开 COS 存储桶列表</a>' +
    '<a href="https://cloud.tencent.com/document/product/436/13318" target="_blank" rel="noopener noreferrer">腾讯云跨域配置说明</a></div></details>';
}

function configError(status) {
  const messages = {
    400: '配置格式有误，请核对完整桶名、地域和密钥。',
    401: '登录状态已过期，请重新登录后再试。',
    403: '访问被拒绝，请核对管理员身份、子用户密钥和读取桶内文件列表的权限。',
    404: '未找到存储桶或配置接口，请核对桶名和地域。',
    409: '组织或连接配置已变化，请刷新页面后重试。',
    422: '腾讯云拒绝列出文件，请核对凭据、桶名、地域和子用户的 cos:GetBucket 权限。',
    429: '请求过于频繁，请稍后重试。',
    502: '腾讯云未确认连接，请核对桶名、地域和子用户访问权限后重试。',
    503: '配置服务暂时不可用，请稍后重试。',
    504: '连接腾讯云超时，请稍后重试。'
  };
  return messages[status] || '请求未完成，请检查网络后重试。';
}

function clearCredentials(root) {
  for (const input of root.querySelectorAll('[data-cos-private]')) input.value = '';
}

function field(name, label, hint, secret = false) {
  return '<label class="cos-field" for="cos-' + name + '">' + label + '<input id="cos-' + name +
    '" name="' + name + '" type="' + (secret ? 'password" data-cos-private' : 'text"') +
    ' autocomplete="' + (secret ? 'new-password' : 'off') + '" spellcheck="false" autocapitalize="none" required placeholder="' + hint + '"></label>';
}

function adminForm(configured) {
  return '<form class="cos-form" autocomplete="off"><fieldset><legend class="cos-legend">存储桶</legend>' +
    '<div class="cos-fields">' + field('bucket', '完整桶名', '存储桶名称-APPID') + field('region', '地域代码', '例如 ap-guangzhou') + '</div>' +
    '<div class="cos-credential-heading"><strong>访问凭据</strong><span>仅管理员可配置</span></div>' +
    '<p>' + (configured ? '更新连接时需重新填写密钥。' : '使用已获该桶授权的子用户密钥。') + '凭据加密保存在服务端。</p>' +
    accessGuide() +
    '<div class="cos-fields">' + field('secretId', 'SecretId', '输入访问密钥 ID', true) + field('secretKey', 'SecretKey', '输入访问密钥', true) + '</div>' +
    '<details class="cos-token"><summary>使用 STS 临时凭据</summary>' +
    '<label class="cos-field" for="cos-sessionToken">SessionToken<input type="password" id="cos-sessionToken" name="sessionToken" autocomplete="new-password" data-cos-private placeholder="输入与本次临时密钥配套的令牌"></label></details>' +
    '<div class="cos-actions"><button type="submit" name="action" value="test" class="secondary-button">测试连接</button>' +
    '<button type="submit" name="action" value="save" class="primary-button">保存连接</button></div></fieldset>' +
    '<p class="cos-feedback" role="status" aria-live="polite"></p></form>' +
    '<p>连接测试会从服务端读取桶内文件列表。上传、预览和下载使用最长 10 分钟有效的签名链接，浏览器直传还需配置以下跨域规则。</p>' +
    corsGuide();
}

function displayReadOnly(root, config) {
  const note = document.createElement('p');
  note.textContent = config.configured ? '已配置的存储桶：' + config.bucket + '（' + config.region + '）。' : '当前还没有配置腾讯云存储桶。';
  const help = document.createElement('p');
  help.textContent = '需要更换存储桶或密钥时，请联系工作台管理员。';
  root.replaceChildren(note, help);
}

export function mountCosForm(root, onSaved) {
  if (!root || location.hash !== '#settings' || activeForms.has(root)) return;
  if (location.protocol === 'file:') {
    if (!root.firstElementChild) root.innerHTML = '<p>请登录组织所在的在线工作台，在「存储设置」中配置团队的 COS 连接。</p>';
    return;
  }
  const life = new AbortController();
  activeForms.set(root, life);
  function unmount() {
    clearCredentials(root);
    life.abort();
    root.replaceChildren();
    activeForms.delete(root);
  }
  window.addEventListener('hashchange', () => {
    if (location.hash !== '#settings' || !root.isConnected) unmount();
  }, {signal: life.signal});
  window.addEventListener('pagehide', () => clearCredentials(root), {signal: life.signal});

  async function send(path = '', method = 'GET', data) {
    const response = await orgFetch(configEndpoint + path, {
      method, cache:'no-store', credentials:'same-origin', redirect:'error', signal:life.signal,
      ...(data ? { headers:{'Content-Type':'application/json'}, body:JSON.stringify(data) } : {})
    });
    if (!response.ok) {
      const error = new Error(configError(response.status));
      error.status = response.status;
      throw error;
    }
    if (method === 'GET') return response.json();
  }

  async function load(message = '') {
    if (life.signal.aborted) return;
    clearCredentials(root);
    root.innerHTML = '<p role="status">正在读取连接配置…</p>';
    try {
      const config = await send();
      if (life.signal.aborted) return;
      if (!config.canManage) { displayReadOnly(root, config); return; }
      root.innerHTML = adminForm(config.configured);
      const form = root.querySelector('form');
      const controls = form.elements;
      controls.bucket.value = config.bucket || '';
      controls.region.value = config.region || '';
      const policy = root.querySelector('#cos-policy'), copyPolicy = root.querySelector('[data-copy-policy]');
      const policyResult = root.querySelector('[data-policy-result]');
      function updatePolicy() {
        policy.value = bucketPolicy(controls.bucket.value.trim(), controls.region.value.trim());
        copyPolicy.disabled = !policy.value;
        policyResult.textContent = '';
      }
      for (const field of [controls.bucket,controls.region]) field.addEventListener('input',updatePolicy);
      updatePolicy();
      copyPolicy.onclick = () => copyField(policy,policyResult,'授权策略');
      const originField = root.querySelector('#cos-origin');
      originField.value = location.origin;
      root.querySelector('[data-copy-origin]').onclick = () => copyField(originField,root.querySelector('[data-copy-result]'),'当前来源');
      const feedback = form.querySelector('.cos-feedback');
      feedback.textContent = message;
      form.addEventListener('input', () => { feedback.textContent = ''; delete feedback.dataset.state; });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const group = form.querySelector('fieldset');
        if (group.disabled) return;
        const save = event.submitter?.value === 'save';
        const values = {
          bucket:controls.bucket.value.trim(), region:controls.region.value.trim(),
          secretId:controls.secretId.value.trim(), secretKey:controls.secretKey.value.trim(),
          revision:config.revision ?? null
        };
        if (controls.sessionToken.value.trim()) values.sessionToken = controls.sessionToken.value.trim();
        group.disabled = true;
        feedback.dataset.state = 'busy';
        feedback.textContent = save ? '正在验证并保存连接…' : '正在验证 COS 文件列表读取权限…';
        try {
          await send(save ? '' : '/test', save ? 'PUT' : 'POST', values);
          if (life.signal.aborted) { if (save) await onSaved(); return; }
          if (save) {
            clearCredentials(form);
            await load('已保存连接，文件库将使用这个存储桶。');
            await onSaved();
          } else {
            feedback.dataset.state = 'success';
            feedback.textContent = '连接测试通过，已读取桶内文件列表。点击「保存连接」启用。';
          }
        } catch (error) {
          if (life.signal.aborted) return;
          feedback.dataset.state = 'error';
          feedback.textContent = configError(error.status);
          if (error.status === 409) {
            const reload = document.createElement('button');
            reload.type = 'button';
            reload.className = 'text-button';
            reload.textContent = '重新载入配置';
            reload.onclick = () => load();
            feedback.append(' ', reload);
          }
        } finally {
          group.disabled = false;
        }
      });
    } catch (error) {
      if (life.signal.aborted) return;
      root.innerHTML = '<p role="status"></p><button type="button" class="secondary-button">重新读取配置</button>';
      root.querySelector('p').textContent = (message ? message + ' ' : '') + configError(error.status);
      root.querySelector('button').onclick = () => load();
    }
  }
  void load();
}
