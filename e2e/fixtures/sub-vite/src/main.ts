import './style.css';

// Decoy global matching issue #3263: ensures latestSetProp cannot mask dropped ESM exports,
// and no `window['sub-vite']` classic fallback exists.
(window as unknown as Record<string, unknown>).__VITE_BUILT_DECOY__ = { notALifecycle: true };

let mountCount = 0;

export async function bootstrap(): Promise<void> {}

export async function mount(props: { container?: Element } = {}): Promise<void> {
  mountCount += 1;
  const root = props.container?.querySelector('#vite-root') ?? document.getElementById('vite-root');
  if (!root) throw new Error('#vite-root not found');
  root.innerHTML = `<p class="vite-built-banner" data-testid="vite-built-status">vite-named-mounted:${mountCount}</p>`;
}

export async function unmount(props: { container?: Element } = {}): Promise<void> {
  const root = props.container?.querySelector('#vite-root') ?? document.getElementById('vite-root');
  if (root) root.innerHTML = '';
}
