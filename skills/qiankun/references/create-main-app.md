# Create a main (host) app

Prerequisites: the shared facts in [SKILL.md](../SKILL.md) — app name, framework, port, package versions.

1. Scaffold the shell (any framework; this example creates a React + TS shell called `main-app` on port `7099`) and install qiankun:

   ```bash
   pnpm create vite main-app --template react-ts
   cd main-app
   pnpm add qiankun @qiankunjs/react
   ```

   Use `@qiankunjs/vue` instead for a Vue component host, or install just `qiankun` for the framework-agnostic path.

   Pin the port in `vite.config.ts` (`server: { port: 7099, strictPort: true }`).

2. Pick ONE loading style:

   **`MicroApp` component (recommended for React/Vue shells)** — mounts on render, unmounts on component unmount, with built-in loading and error UI. Pass business data as extra props in React or via `appProps` in Vue:

   ```tsx
   import { MicroApp } from '@qiankunjs/react'; // same component name in @qiankunjs/vue

   export default function SubAppPage() {
     return <MicroApp name="sub-app" entry="//localhost:7101" autoSetLoading />;
   }
   ```

   **Router-driven registration (framework-agnostic)** — qiankun mounts/unmounts apps as the URL matches `activeRule`. Register once, after the shell has created `<div id="micro-app-container"></div>`. Keep that element mounted for the lifetime of the registration:

   ```ts
   import { registerMicroApps, start } from 'qiankun';

   const container = document.getElementById('micro-app-container');
   if (!container) throw new Error('Missing #micro-app-container');

   registerMicroApps([
     {
       name: 'sub-app',
       entry: '//localhost:7101',
       container,
       activeRule: '/sub-app',
     },
   ]);

   start();
   ```

   For manual loading, call `loadMicroApp({ name, entry, container }, configuration)` with a mounted `HTMLElement`. Keep the returned handle and call `.unmount()` when the app leaves.

3. Pass [per-app runtime configuration](https://www.qiankunjs.com/api/configuration#where-to-pass-configuration) according to the loading style:

   - `registerMicroApps`: set the `configuration` field on the registered app.
   - `loadMicroApp`: pass configuration as the second argument; the third argument is for lifecycle hooks.
   - React/Vue `MicroApp`: use the `settings` prop (`settings={options}` in React, `:settings="options"` in Vue).

   The JavaScript sandbox is enabled by default. To opt in to CSS scoping, use `{ sandbox: { styleIsolation: true } }`. This requires browser support for CSS `@scope`.

## Verify

1. Run both dev servers and open the shell at `http://localhost:7099`. Activate the route, render the component, or invoke the manual loader. The micro-app must mount in the shell without console errors.
2. Deactivate the route, remove the component, or call `.unmount()` on the manual handle. Verify that the micro-app's content is removed; mount it again to check that it still works.
3. If you enabled CSS isolation, verify that a micro-app stylesheet applies inside its container but does not affect matching host elements outside it.
4. The sub app must still render standalone at `http://localhost:7101` — see [create-micro-app.md](create-micro-app.md).
