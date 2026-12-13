/**
 * ESM sub app exercising bare global calls (`setInterval`, `addEventListener`, `document.addEventListener`)
 * from BOTH top-level (load phase, frozen before first mount) AND a dynamically imported lazy module
 * (frozen during mount #1 and reused across warm remounts). Deliberately omits cleanup in `unmount()`.
 */
function inc(metric) {
  const attr = `data-se-${metric}`;
  const current = Number(document.documentElement.getAttribute(attr) || '0');
  document.documentElement.setAttribute(attr, String(current + 1));
}

// Top-level (bootstrap / load-phase) bare calls — must detach on unmount and auto-restore on warm remount.
addEventListener('e2e-win-boot', () => inc('win-boot'));
addEventListener('e2e-win-boot-same', () => inc('win-boot-same-a'));
addEventListener('e2e-win-boot-same', () => inc('win-boot-same-b'));
document.addEventListener('e2e-doc-boot', () => inc('doc-boot'));
setInterval(() => inc('interval-boot'), 50);

let mountCount = 0;

export async function bootstrap() {}

export async function mount(props) {
  mountCount += 1;
  const root = (props?.container ?? document).querySelector('#esm-side-effects-root');
  if (root) {
    root.innerHTML = `<p data-testid="esm-side-effects-mounted">mount:${mountCount}</p>`;
  }

  // Mount-phase bare calls from the initial module (whose const bindings were frozen BEFORE mount #1).
  addEventListener('e2e-win-mount', () => inc('win-mount-a'));
  addEventListener('e2e-win-mount', () => inc('win-mount-b'));
  document.addEventListener('e2e-doc-mount', () => inc('doc-mount-a'));
  document.addEventListener('e2e-doc-mount', () => inc('doc-mount-b'));
  setInterval(() => inc('interval-mount'), 50);

  // Dynamically loaded lazy module whose bindings freeze during mount #1 and are reused on mount #2.
  const lazy = await import('./modules/lazy-side-effects.js');
  lazy.registerLazyMountSideEffects();
}

export async function unmount(props) {
  // Deliberately do NOT remove listeners or clear intervals so the sandbox must reclaim them.
  const root = (props?.container ?? document).querySelector('#esm-side-effects-root');
  if (root) root.innerHTML = '';
}
