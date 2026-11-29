const sidebarKey = 'qiwu.sidebar.collapsed';

export function initSidebar() {
  const toggle = document.getElementById('sidebar-toggle');
  const desktop = matchMedia('(min-width: 901px)');
  const opener = document.querySelector('[data-action="menu"]');
  let collapsed = false;
  try { collapsed = localStorage.getItem(sidebarKey) === '1'; } catch {}

  function update() {
    document.body.classList.toggle('sidebar-compact', collapsed && desktop.matches);
    const label = collapsed ? '展开侧边栏' : '折叠侧边栏';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }
  toggle.addEventListener('click', () => {
    collapsed = !collapsed;
    try { localStorage.setItem(sidebarKey, collapsed ? '1' : '0'); } catch {}
    update();
  });
  desktop.addEventListener('change', () => {
    document.body.classList.remove('nav-open');
    opener.setAttribute('aria-expanded', 'false');
    update();
  });
  update();
}
