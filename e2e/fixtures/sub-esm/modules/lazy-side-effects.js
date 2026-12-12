/**
 * Dynamically imported lazy ESM module: its top-level `const { addEventListener, setInterval, document } = __qk_view`
 * freezes during mount #1 and is reused verbatim during warm remount #2.
 */
function inc(metric) {
  const attr = `data-se-${metric}`;
  const current = Number(document.documentElement.getAttribute(attr) || '0');
  document.documentElement.setAttribute(attr, String(current + 1));
}

export function registerLazyMountSideEffects() {
  addEventListener('e2e-win-lazy', () => inc('win-lazy-a'));
  addEventListener('e2e-win-lazy', () => inc('win-lazy-b'));
  document.addEventListener('e2e-doc-lazy', () => inc('doc-lazy-a'));
  document.addEventListener('e2e-doc-lazy', () => inc('doc-lazy-b'));
  setInterval(() => inc('interval-lazy'), 50);
}
