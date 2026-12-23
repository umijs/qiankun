# Browser support

qiankun 3 targets modern browsers and does not support IE. The exact requirements depend on which capabilities you enable: the base runtime is the most permissive, while native ESM and style isolation each rely on newer browser features. This page is the single source of truth for browser compatibility; other pages defer to it.

## Capabilities and their requirements

| Capability | Browser features it relies on | Browser requirement |
| --- | --- | --- |
| Base runtime (loading, classic script execution, JS sandbox) | `Proxy`, `TransformStream`, `URL.createObjectURL` | Any recent mainstream Chrome, Edge, Safari, or Firefox |
| Native ESM micro-apps ([Native ESM support](/concepts/esm-sandbox)) | Native ES modules and `blob:` URLs; dynamically injected multiple import maps on demand when static circular dependencies or typed static imports are present | Acyclic module graphs: any recent mainstream Chrome, Edge, Safari, or Firefox; graphs with static circular dependencies or typed static imports: Chrome/Edge 133+, Safari 18.4+, Firefox 162+ |
| Style isolation ([Style isolation](/concepts/style-isolation)) | Native CSS `@scope`, with no polyfill or fallback | Chrome/Edge 118+, Safari 17.4+, Firefox 146+ |

The rows stack: if you only ship classic micro-apps without style isolation, the first row is all that matters; each additional capability tightens the browser matrix by its own row.

## Prefer runtime detection over version lists

The base runtime can be detected at runtime, so there is no need to maintain a browser version list yourself:

```ts
import { isRuntimeCompatible } from 'qiankun';

if (isRuntimeCompatible()) {
  // load micro-apps
}
```

Note that [`isRuntimeCompatible()`](/api/is-runtime-compatible) only covers the three base-runtime features — it does **not** check dynamic multiple import maps or CSS `@scope`. Evaluate style isolation separately against the table above. qiankun automatically checks dynamic multiple-import-map support only when an ESM module graph actually needs dynamic import maps (due to static circular dependencies or typed static imports); no additional detection API call is needed.

## ESM loading capability check

For acyclic ESM module graphs, qiankun links child `blob:` URLs directly into their dependents in dependency order without injecting `<script type="importmap">` or running this capability check.

Only when a module graph contains **static circular dependencies** or **typed static imports** (`with { type: 'json' | 'css' }`) does qiankun fall back to dynamic import maps. Before injecting them, qiankun tests in a separate same-origin `about:blank` iframe whether injecting a first import map and executing a module, then adding a second map and executing another module, succeeds. This avoids changing the host document's mappings. The probe uses local blobs without fetching external resources. Its result is reused within the host document; Classic scripts and acyclic ESM graphs do not trigger the check. The synchronous behavior of `isRuntimeCompatible()` stays the same.

Handle check failures through `mountPromise`:

```ts
import { loadMicroApp, QiankunError } from 'qiankun';

const app = loadMicroApp({ name, entry, container });
void app.mountPromise.catch((error: unknown) => {
  if (error instanceof QiankunError && error.code === 'esm-unsupported') {
    // Ask the user to use a supported browser, or select a Classic build entry.
    return;
  }
  console.error(error);
});
```

[esm-unsupported: Required ESM sandbox capabilities are unavailable](/errors/esm-unsupported) means a probe module could not use its map. An inaccessible iframe, initialization failure, enforced CSP restriction on probe scripts, or a check exceeding five seconds produces [esm-capability-check-failed: ESM capability check could not complete](/errors/esm-capability-check-failed). The latter does not establish whether the browser supports the ESM sandbox. The check does not replace CSP, CORS, or network checks for micro-app resources.

## Firefox and native ESM

Starting with Firefox 162, dynamic multiple import maps are enabled by default, so both acyclic ESM graphs and graphs with static circular dependencies or typed static imports (`with { type: 'json' | 'css' }`) run natively.

On Firefox versions earlier than 162, acyclic ESM module graphs still link directly through `blob:` URLs without dynamic import maps and run natively, whereas loading a graph that contains static circular dependencies or typed static imports falls back to dynamic import maps and fails with `esm-unsupported` — even if the initial graph is acyclic, a lazily loaded dynamic `import()` subgraph that introduces a circular dependency fails when that subgraph loads.

Circular dependencies are difficult to guarantee away across real-world application code, third-party packages, and split chunks, and qiankun 3.0 provides no shim fallback for dynamic import maps. If your application must support Firefox versions earlier than 162 and cannot guarantee that all module graphs (including lazy chunks) stay free of circular dependencies and typed static imports, deliver micro-apps as classic scripts instead (for example a Webpack build); the base runtime and style isolation (Firefox 146+) are unaffected.

## Keep reading

- [Native ESM support](/concepts/esm-sandbox) — the full constraints and development notes for ESM micro-apps.
- [Style isolation](/concepts/style-isolation) — what `@scope` does and does not contain.
- [isRuntimeCompatible](/api/is-runtime-compatible) — the runtime detection API.
