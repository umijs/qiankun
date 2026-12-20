# esm-unsupported: Required ESM sandbox capabilities are unavailable

[中文](/zh-CN/errors/esm-unsupported)

## Cause

The browser failed the ESM sandbox's dynamic multiple-import-map check. When a micro-app's module graph contains static circular dependencies or typed static imports (`with { type: 'json' | 'css' }`), the ESM sandbox falls back to dynamic import maps. In a separate same-origin iframe, qiankun injects an import map and executes a module, then adds a second map and executes another module. A module loading failure in either step produces this error.

The check runs lazily only when a module graph requires dynamic import maps, and its result is reused within the host document. Classic scripts and acyclic ESM module graphs do not trigger the check.

## Troubleshooting

1. Check [Browser support](/guide/browser-support) for the native ESM requirements. Support for ES modules or a single import map is insufficient.
2. Inspect the console for CSP violations. Enforced CSP restrictions normally produce `esm-capability-check-failed`, but this code does not replace a full CSP investigation.
3. Catch `microApp.mountPromise` and inspect `error instanceof QiankunError` and `error.code` instead of matching browser error messages.

## Solution

Use a browser that supports dynamic multiple import maps, remove static circular dependencies and typed static imports from the micro-app (including lazy chunks), or provide a Classic build entry for the host to select. qiankun 3.0 provides no dynamic import-map shim fallback. Disabling the sandbox does not preserve isolation as a compatibility fallback. Do not require users to change experimental browser preferences.

If the check cannot finish, qiankun reports [esm-capability-check-failed: ESM capability check could not complete](/errors/esm-capability-check-failed).

## Related

- [Browser support](/guide/browser-support)
- [Error codes and solutions](/errors/)
- [esm-unsupported：ESM 沙箱所需能力不可用](/zh-CN/errors/esm-unsupported)
