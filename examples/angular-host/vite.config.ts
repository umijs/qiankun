import angular from '@analogjs/vite-plugin-angular';
import { defineConfig } from 'vite';

// This shell is a host, not a micro app, so it carries no @qiankunjs/bundler-plugin. Angular
// itself has no Vite plugin, so @analogjs/vite-plugin-angular compiles the components and Vite
// handles bundling and serving, like the other shells (`ngc --noEmit` in the build script covers
// full template type-checking). The plugin must be listed first.
export default defineConfig({
  plugins: [angular()],
  server: {
    port: 7107,
    strictPort: true,
  },
});
