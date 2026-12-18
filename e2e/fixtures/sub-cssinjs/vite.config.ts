import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const fromRepo = (relativePath: string) => fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url));

export default defineConfig({
  // styled-components enables CSSOMTag only in production mode; @emotion/css runs in speedy CSSOM mode by default.
  define: { 'process.env.NODE_ENV': '"production"' },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      'react/jsx-runtime': fromRepo('packages/ui-bindings/react/node_modules/react/jsx-runtime.js'),
      'react-dom/client': fromRepo('packages/ui-bindings/react/node_modules/react-dom/client.js'),
      'react-dom': fromRepo('packages/ui-bindings/react/node_modules/react-dom/index.js'),
      react: fromRepo('packages/ui-bindings/react/node_modules/react/index.js'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    sourcemap: true,
    lib: {
      entry: fileURLToPath(new URL('src/main.tsx', import.meta.url)),
      // classic IIFE bundle so the suite runs across Chromium, Firefox, and WebKit
      formats: ['iife'],
      name: '__subCssInJsBundle',
      fileName: () => 'entry.js',
    },
  },
});
