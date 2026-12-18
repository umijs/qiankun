// Decoy global ensuring lifecycle discovery comes strictly from the ESM default export.
(window as unknown as Record<string, unknown>).__VITE_DEFAULT_DECOY__ = { notALifecycle: true };

let mountCount = 0;

export default {
  async bootstrap(): Promise<void> {},
  async mount(props: { container?: Element } = {}): Promise<void> {
    mountCount += 1;
    const root = props.container?.querySelector('#vite-default-root') ?? document.getElementById('vite-default-root');
    if (!root) throw new Error('#vite-default-root not found');
    root.innerHTML = `<p data-testid="vite-default-status">vite-default-mounted:${mountCount}</p>`;
  },
  async unmount(props: { container?: Element } = {}): Promise<void> {
    const root = props.container?.querySelector('#vite-default-root') ?? document.getElementById('vite-default-root');
    if (root) root.innerHTML = '';
  },
};
