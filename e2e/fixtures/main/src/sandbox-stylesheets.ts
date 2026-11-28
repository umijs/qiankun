import { createSandbox } from '@qiankunjs/sandbox';

declare global {
  interface Window {
    __SANDBOX_UNDER_TEST__?: { createSandbox: typeof createSandbox };
  }
}

window.__SANDBOX_UNDER_TEST__ = { createSandbox };
