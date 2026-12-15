// The file preview cannot rely on browsers sharing local storage across pages.
(() => {
  const root = document.documentElement;
  const preference = 'jig-relay-theme';
  let initial = new URLSearchParams(location.search).get('theme');
  try { initial ||= localStorage.getItem(preference); } catch {}
  root.dataset.theme = initial === 'light' ? 'light' : 'dark';
  function decorate(anchor) {
    if (!anchor || anchor.getAttribute('href').startsWith('#') || location.protocol !== 'file:') return;
    const url = new URL(anchor.href);
    if (url.protocol !== 'file:' || !url.pathname.endsWith('.html')) return;
    url.searchParams.set('theme', root.dataset.theme);
    anchor.href = url.href;
  }
  document.addEventListener('click', event => decorate(event.target.closest('a[href]')), true);
  window.relayTheme = (button, label) => {
    label(root.dataset.theme === 'light');
    button.onclick = () => {
      const light = root.dataset.theme !== 'light';
      root.dataset.theme = light ? 'light' : 'dark';
      label(light);
      try { localStorage.setItem(preference, root.dataset.theme); } catch {}
    };
  };
})();
