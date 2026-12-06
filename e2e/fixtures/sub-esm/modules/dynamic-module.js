window.__DYNAMIC_ESM_POLLUTION__ = 'sandbox-dynamic-esm';
const root = document.querySelector('#esm-root');
if (root) {
  const el = document.createElement('p');
  el.dataset.testid = 'esm-dynamic-module';
  el.textContent = 'dynamic-esm-ok';
  root.appendChild(el);
}
