// House style switch. Load it in <head> without defer, so the page never flashes the wrong theme.
// Dark is the default. The choice is stored under "theme" only after someone uses the switch.
(() => {
  const root = document.documentElement;
  const read = () => { try { return localStorage.getItem('theme'); } catch { return null; } };
  const show = (light) => {
    if (light) root.dataset.theme = 'light'; else delete root.dataset.theme;
    for (const b of document.querySelectorAll('[data-theme-toggle]')) b.setAttribute('aria-pressed', String(!light));
  };
  show(read() === 'light');
  document.addEventListener('DOMContentLoaded', () => show(root.dataset.theme === 'light'));
  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('[data-theme-toggle]')) return;
    const light = root.dataset.theme !== 'light';
    show(light);
    try { localStorage.setItem('theme', light ? 'light' : 'dark'); } catch { /* storage is blocked: lasts until reload */ }
  });
})();
