// Single source of truth for all e2e fixture ports.
// Referenced by playwright.config.ts (which passes them to servers/serve.mjs via argv)
// and by the main fixture app for its sub-app entry URLs.
export const PORTS = {
  main: 7500,
  'sub-classic': 7501,
  'sub-esm': 7502,
  'sub-misbehaving': 7503,
  'standalone-sandbox': 7504,
  'sub-nested': 7505,
} as const;

export const SUB_APP_ENTRIES = {
  'sub-classic': `http://localhost:${PORTS['sub-classic']}`,
  'sub-style-base': `http://localhost:${PORTS['sub-classic']}/style-assets/entry.html`,
  // same server, dedicated pages exercising classic script streaming semantics
  'sub-classic-multiscript': `http://localhost:${PORTS['sub-classic']}/multiscript.html`,
  // explicit <head>, intentionally no <body>: exercises the fragment parsing + sandbox body facade
  'sub-classic-bodyless': `http://localhost:${PORTS['sub-classic']}/bodyless.html`,
  'sub-classic-broken-asset': `http://localhost:${PORTS['sub-classic']}/broken-asset.html`,
  // the app monkey-patches the document.head/body appendChild it sees before injecting styles
  'sub-classic-patched-append': `http://localhost:${PORTS['sub-classic']}/patched-append.html`,
  // inline <style>@import url(...)</style> rewritten asynchronously to @scope
  'sub-classic-async-import': `http://localhost:${PORTS['sub-classic']}/async-import.html`,
  // inline script immediately after </head>, before MutationObserver can patch the virtual head
  'sub-classic-early-head': `http://localhost:${PORTS['sub-classic']}/early-head.html`,
  'sub-esm': `http://localhost:${PORTS['sub-esm']}`,
  // uppercase <script type="MODULE"> verifying case-insensitive module handling in writable-dom + transpiler
  'sub-esm-uppercase': `http://localhost:${PORTS['sub-esm']}/uppercase-type.html`,
  // same server, dedicated page whose HTML carries a <link rel="modulepreload">
  'sub-esm-preload': `http://localhost:${PORTS['sub-esm']}/preload.html`,
  // concurrent module graphs exercising probe-before-publish import-map isolation
  'sub-esm-concurrent': `http://localhost:${PORTS['sub-esm']}/concurrent-race.html`,
  // concurrent dynamic imports with shared & independent global-colliding modules
  'sub-esm-concurrent-dynamic': `http://localhost:${PORTS['sub-esm']}/concurrent.html`,
  // cyclic ESM module graph requiring minimal dynamic import-map fallback (+ optional cspNonce)
  'sub-esm-cyclic': `http://localhost:${PORTS['sub-esm']}/cyclic.html`,
  // ESM initial + lazy modules exercising bare setInterval / window & document listeners across remounts
  'sub-esm-side-effects': `http://localhost:${PORTS['sub-esm']}/side-effects.html`,
  'sub-misbehaving': `http://localhost:${PORTS['sub-misbehaving']}`,
  // a classic app that is itself a qiankun host: it loads sub-classic-bodyless inside its own DOM
  'sub-nested': `http://localhost:${PORTS['sub-nested']}`,
  // resolves to a 404 on purpose: the error-handling suite asserts the failure path
  'sub-missing': `http://localhost:${PORTS['sub-misbehaving']}/missing/`,
  // classic sub-app variants exposing update() + action button for React/Vue host binding tests
  'sub-binding-a': `http://localhost:${PORTS['sub-classic']}/binding-target.html`,
  'sub-binding-b': `http://localhost:${PORTS['sub-classic']}/binding-target-b.html`,
  // keep-alive in-place pause/resume fixtures (iframe, form, scroll, ResizeObserver, timers/listeners, global styles, portal)
  'sub-keep-alive-a': `http://localhost:${PORTS['sub-classic']}/keep-alive-a.html`,
  'sub-keep-alive-b': `http://localhost:${PORTS['sub-classic']}/keep-alive-b.html`,
} as const;
