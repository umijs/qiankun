import { defineConfig } from 'vite';

const enableE2ECoverage = process.env.E2E_COVERAGE === '1';

export default defineConfig({
  build: {
    // Keep the classic widget as a fetchable file so the CSP example does not need data: in connect-src.
    assetsInlineLimit: 0,
    ...(enableE2ECoverage ? { minify: false, sourcemap: true } : {}),
  },
  server: {
    port: 7103,
    strictPort: true,
  },
  preview: {
    port: 7103,
    strictPort: true,
  },
});
