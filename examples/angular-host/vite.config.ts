import angular from '@analogjs/vite-plugin-angular';
import { defineConfig } from 'vite';

// This shell is a host, not a micro app, so it carries no @qiankunjs/bundler-plugin. Angular
// itself has no Vite plugin, so @analogjs/vite-plugin-angular compiles the components (with full
// template type-checking by default) and Vite does the bundling and serving, exactly like the
// other shells. The plugin must be listed first.
export default defineConfig({
  resolve: {
    mainFields: ['module'],
  },
  plugins: [angular()],
  server: {
    port: 7107,
    strictPort: true,
  },
});
