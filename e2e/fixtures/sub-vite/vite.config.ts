import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { qiankun } from '../../../packages/bundler-plugin/dist/esm/vite/index.js';

export default defineConfig({
  plugins: [qiankun()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL('index.html', import.meta.url)),
        defaultExport: fileURLToPath(new URL('default-export.html', import.meta.url)),
      },
    },
  },
});
