# qiankun 3.0: A Micro-Frontend Runtime for Modern Browsers

> Three years since the last major release of qiankun 😲

![qiankun 3.0: A Micro-Frontend Runtime for Modern Browsers](/blog/qiankun-3.0-cover-en.png)

Since open-sourcing 1.0 in 2019 and evolving into a micro-app loader in 2.0 in 2020, qiankun has brought micro-frontend capabilities to a large number of enterprise web applications. Yet 2.x was designed for the Webpack UMD and IE-compatibility era. As Vite, native ESM, and newer web standards became the norm, stacking more features on top of 2.x's foundation was no longer sustainable.

Instead of patching 2.x further, we rewrote the runtime from the ground up for modern browsers in qiankun 3.0.

## What's New in 3.0?

New features:

- Client-side streaming rendering with the `@qiankunjs/loader` streaming HTML Entry loader
- Native ESM sandbox with direct support for `<script type="module">` and Vite apps
- Style isolation built on native CSS `@scope`
- Standalone JS sandbox in `@qiankunjs/sandbox`
- Official `<MicroApp />` components for React (`@qiankunjs/react`) and Vue (`@qiankunjs/vue`)
- Unified bundler plugin `@qiankunjs/bundler-plugin` for Webpack 4 / 5 and Vite
- Official Agent Skill (`npx skills add umijs/qiankun`) so coding agents can help you get the most out of qiankun

Architecture & API changes:

- Reorganized into a pnpm monorepo with `loader`, `sandbox`, `shared`, and other modules published as standalone packages
- `start()` no longer accepts global options; all runtime options live in each app's `configuration`
- Separated `unmount()` from `unload()`: `unmount()` removes the view while keeping a short-lived instance cache, whereas `unload()` destroys the instance completely
- Added `isRuntimeCompatible()`, `loadTimeout`, and `QiankunError` with stable error codes
- Dropped IE support, `SnapshotSandbox`, Shadow DOM style isolation, and `initGlobalState`

### Client-Side Streaming Rendering

Most web servers already stream HTML responses. Traditionally, that optimization relied on the server and only benefited server-rendered initial page loads—subsequent route transitions and client-heavy SPAs could not take advantage of it.

Before 3.0, qiankun's HTML Entry loader was serial as well: it waited for the full HTML response, extracted `<link>` and `<script>` tags with regular expressions, and finally fetched and executed scripts with `eval`. Even when the server streamed HTML, the client gained nothing from it.

3.0 rewrites `@qiankunjs/loader` to provide client-side streaming rendering. As chunks arrive from the HTML response stream, qiankun incrementally parses and writes them into the micro-app container while virtualizing `<head>` as `<qiankun-head>`. Subsequent micro-app switches stream just like first-load pages:

![Comparison of qiankun 2.x serial loading vs 3.0 client-side streaming rendering](/blog/streaming-rendering-en.gif)

Timeline comparison:

```mermaid
gantt
    title HTML Entry Loading Timeline Comparison (Illustrative)
    dateFormat x
    axisFormat %Lms
    tickInterval 100millisecond
    todayMarker off

    section 2.x Serial
    Wait for full HTML download           :done, a1, 0, 180
    Regex extract link / script           :done, a2, 180, 290
    Fetch external CSS / JS               :done, a3, 290, 410
    Rewrite styles & eval scripts         :done, a4, 410, 500

    section 3.0 Streaming
    Stream HTML chunks                    :active, b1, 0, 180
    TreeWalker incremental parse & DOM    :active, b2, 20, 200
    Discover & fetch CSS / JS early       :active, b3, 35, 220
    Attach sandbox & native execution     :active, b4, 120, 300
```

This brings three main benefits:

- **Better performance**. External scripts and stylesheets are discovered and handled as soon as they appear in any incoming chunk, without waiting for the entire HTML document or scanning large strings with regexes—parsing now uses native `TreeWalker`. In our 500 KB HTML benchmark, average render time dropped from 500 ms to 300 ms (~40% faster). Because streaming discovers and fetches assets early on its own, complex 2.x `prefetch` strategies are largely unnecessary (`prefetchApps` remains available but is marked deprecated).
- **Fewer bugs**. Rather than executing scripts manually with `eval`, the loader inserts processed `<script>` elements into the DOM for native browser execution. The sandbox no longer needs to emulate `script.onload` and `script.onerror`, eliminating edge-case mismatches with browser behavior. Moving off `eval` also eliminates memory leaks when DevTools is open and works under strict CSP policies that forbid `'unsafe-eval'`.
- **Streaming SSR & extensibility**. Paired with server-side streaming SSR, both initial loads and sub-app transitions render progressively. The loader also exposes `streamTransformer` and `nodeTransformer` hooks for transforming the HTML response stream during reads and rewriting DOM nodes before container insertion.

> Note: 3.0 allows at most one external `<script>` with the `entry` attribute per HTML Entry. `@qiankunjs/bundler-plugin` adds this attribute automatically so you don't have to edit HTML by hand.

### Native ESM Sandbox

The most frequently asked question in 2.x was how to integrate Vite apps with qiankun.

2.x wrapped script source in `with(proxy)` and read lifecycles off `window`—an approach built for UMD and classic scripts. `<script type="module">`, however, always runs in strict mode (where `with` is a syntax error), has its own module scope, and naturally exports lifecycles from the entry module. Previously, integrating Vite required community workarounds or downgrading builds to UMD.

3.0 introduces a dedicated native ESM sandbox—with no iframes and no custom module loader. Module instantiation and evaluation stay in the browser's native ESM loader. qiankun steps in between source fetch and evaluation, using the pure-JS `es-module-lexer` to rewrite module source and mapping it via a dynamically injected `<script type="importmap">`:

```mermaid
flowchart LR
  Src["Micro-app ESM source"]
  Lexer["es-module-lexer scan"]

  subgraph R ["Source rewrite & mapping"]
    G["Global access rewrite
    Destructure __qk_view at top"]
    M["Specifier rewrite
    Prefix with instanceKey"]
    Blob["Create blob module"]
    Map["Inject dynamic import map
    instanceKey/url → blob"]
    G --> Blob
    M --> Blob
    M --> Map
    Blob --> Map
  end

  Native(["Native browser execution
  import(blobUrl)"])
  Proxy(["Instance Proxy membrane"])

  Src --> Lexer
  Lexer --> G
  Lexer --> M
  Map --> Native
  Native -.->|"Global reads/writes"| Proxy
```

The engine assigns each micro-app instance a monotonically increasing `instanceKey`, rewrites static specifiers to `<instanceKey>/<url>` in the dynamic import map, intercepts dynamic `import()` and `import.meta`, and destructures globals such as `window` and `document` from the instance's `__qk_view` at the top of each module. Multiple instances of the same micro-app keep separate module graphs and isolated global state. Everything runs through `blob:` modules, so CSP only needs `blob:`—no `'unsafe-eval'`.

Because the browser handles module loading and evaluation natively, `import`/`export`, dynamic `import()`, top-level `await`, circular dependencies, and live bindings all work out of the box. With `@qiankunjs/bundler-plugin/vite`, both the Vite dev server and production builds plug straight in—just export lifecycle hooks from the entry module without UMD or `window` globals:

```ts
export async function bootstrap() {}

export async function mount({ container }: { container: HTMLElement }) {
  render(container);
}

export async function unmount() {
  root?.unmount();
}
```

> Note:
> 1. The native ESM sandbox relies on browser support for dynamically injecting multiple import maps (Chrome / Edge 133+ or Safari 18.4+). Firefox does not enable this by default yet, and 3.0 does not ship a fallback shim. qiankun probes capabilities before loading ESM and throws `esm-unsupported` when unavailable; apps that must support Firefox can continue using classic builds.
> 2. When connecting to a Vite dev server, qiankun disables the micro-app's internal HMR connection to prevent full-page reloads from inside the sandbox, so refresh manually after edits. Also, top-level module code does not re-run on remount—create app instances and state in `mount`, and tear them down in `unmount`.

### Native CSS `@scope` Style Isolation

In 2.x, Shadow DOM (`strictStyleIsolation`) broke modals and dropdowns mounted onto `document.body`, while selector rewriting (`experimentalStyleIsolation`) still had edge cases it could not cover.

3.0 removes both modes and adopts native CSS `@scope`:

```ts
loadMicroApp(
  { name: 'catalog', entry: '//localhost:7100', container },
  { sandbox: { styleIsolation: true } },
);
```

Micro-apps stay in the main document. Inline `<style>` tags, external stylesheets, and `insertRule` rules are wrapped in `@scope ([data-name="<appName>"])`, and static `@keyframes` names are automatically prefixed per app.

> Note: Style isolation is off by default and one-way—it prevents micro-app styles from leaking out, without blocking host styles from affecting the micro-app. It requires native `@scope` support (Chrome / Edge 118+, Safari 17.4+, or Firefox 146+) with no polyfill. Portals mounted outside the container remain outside the scope; mount them into `props.container` instead.

### Standalone Sandbox & Companion Packages

Alongside the runtime itself, 3.0 ships three companion capabilities as standalone packages:

- `@qiankunjs/sandbox` is a JS sandbox rewritten around the Proxy + Membrane pattern, enabled by default with IE support dropped. Even outside a micro-frontend architecture, you can import it standalone to isolate globals, timers, and event listeners of trusted third-party scripts.
- `@qiankunjs/react` and `@qiankunjs/vue` ship official `<MicroApp />` components. After 2.0 introduced `loadMicroApp`, most teams had to write their own wrapper component; 3.0 builds in loading and error boundary slots so micro-apps behave like regular components.
- `@qiankunjs/bundler-plugin` supports both Webpack 4 / 5 and Vite, removing the need to hand-configure `library`, `libraryTarget`, `jsonpFunction`, and related options.

3.0 also trims features outside a micro-frontend framework's scope. `initGlobalState` has been removed—pass your own store or event bus via `props` instead—and global options on `start()` now live at the application level.

## Migration Highlights

Here are the most common changes when upgrading from 2.x to 3.0. For the full reference, see [Migrating from qiankun 2.x](/cookbook/migrate-from-2x).

### 1. `entry` only accepts HTML Entry, `container` only accepts `HTMLElement`

```diff
 registerMicroApps([
   {
     name: 'react-app',
-    entry: { scripts: ['//localhost:7100/main.js'], styles: ['//localhost:7100/main.css'] },
+    entry: '//localhost:7100',
-    container: '#subapp',
+    container: document.querySelector('#subapp')!,
     activeRule: '/react',
   },
 ]);
```

### 2. Move options from `start()` to per-app `configuration`

```diff
-registerMicroApps(apps);
-start({
-  prefetch: 'all',
-  sandbox: { experimentalStyleIsolation: true },
-  singular: true,
-});
+registerMicroApps(
+  apps.map((app) => ({
+    ...app,
+    configuration: {
+      sandbox: {
+        styleIsolation: true,
+      },
+    },
+  })),
+);
+start();
```

### 3. Bundler integration plugin `@qiankunjs/bundler-plugin`

Webpack:

```diff
-const packageName = require('./package.json').name;
+const { QiankunWebpackPlugin } = require('@qiankunjs/bundler-plugin');

 module.exports = {
   output: {
-    library: `${packageName}`,
-    libraryTarget: 'umd',
-    jsonpFunction: `webpackJsonp_${packageName}`,
-    globalObject: 'window',
+    publicPath: 'auto',
   },
+  plugins: [
+    new HtmlWebpackPlugin({ template: './src/index.html' }),
+    new QiankunWebpackPlugin(),
+  ],
 };
```

Vite:

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { qiankun } from '@qiankunjs/bundler-plugin/vite';

export default defineConfig({
  plugins: [react(), qiankun()],
});
```

### 4. `unmount()` vs `unload()`

3.0 caches instances loaded via `loadMicroApp` for a short window. `unmount()` removes the view and reuses the instance on the next mount; call `unload()` when you want to tear down the sandbox and release resources completely:

```ts
const app = loadMicroApp({ name: 'account-app', entry, container });
await app.mountPromise;

await app.unmount(); // Temporarily remove; reusable on remount
await app.unload();  // Destroy completely
```

## Try It Out

Install:

```bash
npm i qiankun
```

If you use a coding agent such as Claude Code or Codex, install the official Skill to generate host and micro-app setups following 3.0 conventions:

```bash
npx skills add umijs/qiankun
```

To see it in action right away, visit the live demo at [examples.qiankunjs.com](https://examples.qiankunjs.com). It includes both React and Vue hosts, micro-apps across multiple stacks, and a standalone sandbox demo where you can test global variables, timers, and style isolation directly.

Alongside 3.0, we also launched a redesigned logo and a standalone documentation site at [www.qiankunjs.com](/), with refreshed tutorials, cookbooks, API references, error troubleshooting guides, and runtime internals. The previous site at `qiankun.umijs.org` redirects automatically, and the 2.x documentation remains archived at [v2.qiankun.umijs.org](https://v2.qiankun.umijs.org). If you run into issues, feel free to open an issue on GitHub 👻.

- GitHub: [umijs/qiankun](https://github.com/umijs/qiankun)
- Documentation: [www.qiankunjs.com](https://www.qiankunjs.com)
- 2.x Docs Archive: [v2.qiankun.umijs.org](https://v2.qiankun.umijs.org)
- Live examples: [examples.qiankunjs.com](https://examples.qiankunjs.com)
- 3.0 Roadmap: [3.0 Roadmap (#1378)](https://github.com/umijs/qiankun/discussions/1378)

## Acknowledgements

Thank you to every contributor who helped build qiankun 3.x (in alphabetical order):

@aladdin-add @bravepg @chessl @gongshun @hakushinring @huangkevin-apr @ice-zjchen @internettrans @linghaoSu @nayonglin @officialasishkumar @qiongshusheng @qiYuei @wanghangit
