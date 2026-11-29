export function bindWorkspaceSwitcher({getUser, onSwitch, onManage}) {
  const root = document.getElementById('workspace-switcher');
  const toggle = document.getElementById('workspace-switcher-toggle');
  const name = document.getElementById('workspace-switcher-name');
  const menu = document.getElementById('workspace-switcher-menu');
  const options = document.getElementById('workspace-switcher-options');
  const error = document.getElementById('workspace-switcher-error');
  const manage = document.getElementById('workspace-switcher-manage');
  let switching = false;

  function close(restoreFocus = false) {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus({preventScroll: true});
  }

  function refresh() {
    const user = getUser();
    close(!!user && menu.contains(document.activeElement));
    root.hidden = !user;
    options.replaceChildren();
    if (!user) return;

    const current = user.activeOrganization;
    name.textContent = current?.name || '选择组织';
    toggle.title = current ? '切换组织 · ' + current.name : '选择组织';
    toggle.setAttribute('aria-label', current ? '切换组织，当前为' + current.name : '切换组织');
    for (const org of user.organizations || []) {
      if (org.status !== 'active') continue;
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'workspace-option';
      option.dataset.organizationId = org.id;
      option.setAttribute('role', 'menuitemradio');
      option.setAttribute('aria-checked', String(org.id === current?.id));
      option.tabIndex = -1;
      const label = document.createElement('span');
      label.textContent = org.name;
      option.append(label);
      options.append(option);
    }
  }

  function open(last = false) {
    if (switching) return;
    refresh();
    if (root.hidden) return;
    error.hidden = true;
    error.textContent = '';
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    const initial = last ? manage : options.querySelector('[aria-checked="true"]') || options.firstElementChild || manage;
    initial.focus();
  }

  toggle.addEventListener('click', () => menu.hidden ? open() : close(true));
  toggle.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open(event.key === 'ArrowUp');
    }
  });
  root.addEventListener('keydown', event => {
    if (menu.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab' && event.shiftKey && menu.contains(event.target)) {
      event.preventDefault();
      close(true);
    }
  });
  menu.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...menu.querySelectorAll('button')];
    const index = items.indexOf(document.activeElement);
    const positions = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1
    };
    event.preventDefault();
    items[positions[event.key]].focus();
  });
  options.addEventListener('click', async event => {
    const option = event.target.closest('[data-organization-id]');
    if (!option || switching) return;
    if (option.getAttribute('aria-checked') === 'true') {
      close(true);
      return;
    }
    switching = true;
    menu.setAttribute('aria-busy', 'true');
    error.hidden = true;
    try {
      const switched = await onSwitch(option.dataset.organizationId);
      if (switched !== false) refresh();
    } catch (failure) {
      error.textContent = failure?.message || '切换组织失败，请重试。';
      error.hidden = false;
    } finally {
      switching = false;
      menu.removeAttribute('aria-busy');
    }
  });
  manage.addEventListener('click', () => {
    if (switching) return;
    close(true);
    onManage();
  });
  function dismissOutside(event) {
    if (!menu.hidden && !root.contains(event.target)) close();
  }
  document.addEventListener('click', dismissOutside);
  document.addEventListener('focusin', dismissOutside);
  matchMedia('(min-width: 901px)').addEventListener('change', () => close());
  refresh();
  return refresh;
}
