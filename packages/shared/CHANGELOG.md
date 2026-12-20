# @qiankunjs/shared

## 1.1.0

### Minor Changes

- feat(esm-sandbox): add direct-blob topological linking, cspNonce, and modulepreload streaming (#3252)

### Patch Changes

- perf(shared): optimize ESM source maps, rewrite reuse, lazy global subscription, and probe safety (#3246)
- perf(shared): optimize CSS animation namespacing, scope check, and @import prefetch (#3245)
- perf(shared): prune unnecessary ESM redeclaration probes with sound static scanner (#3247)

## 1.0.0

### Major Changes

- 5d7d92a: Release 1.0.0 alongside qiankun 3.0.0

### Minor Changes

- feat(qiankun): unload micro app generations and release owned resources (#3204)
- 1c5458c: feat(qiankun): container occupancy gate + sandbox pipeline-mark internalization (#3169)
- feat(qiankun): abort loading when configured timeout expires (#3205)
- 1c5458c: feat(sandbox): align Compartment module loading (#3159)
- feat: add typed exports for published packages (#3189)
- feat(esm-sandbox): detect unsupported native ESM environments (#3216)
- feat: add stable qiankun error codes and solution links (#3199)

### Patch Changes

- perf(esm-sandbox): isolate module source fetch cache (#3196)
- fix: preserve teardown during updates and release asset ownership (#3215)
- fix(esm-sandbox): publish module mappings after graph probes settle (#3222)
- 1c5458c: fix: make preloads consumable, unclog the stylesheet ledger, and stabilize the perf gate (#3163)
- fix(esm-sandbox): preserve real src and data-consumed on ESM script elements (#3233)
- 1c5458c: refactor(sandbox): converge dynamic DOM attribution on the insertion point (#3165)
- fix(style-isolation): preserve CSS-in-JS animations and updates (#3229)
- fix: strengthen browser behavior coverage and runtime isolation (#3224)

## 0.1.0-rc.14

### Minor Changes

- feat(qiankun): container occupancy gate + sandbox pipeline-mark internalization (#3169)
- feat(sandbox): align Compartment module loading (#3159)

### Patch Changes

- fix: make preloads consumable, unclog the stylesheet ledger, and stabilize the perf gate (#3163)
- refactor(sandbox): converge dynamic DOM attribution on the insertion point (#3165)

## 0.0.1-rc.13

### Patch Changes

- 7d8591e: refactor(shared): replace semver with compare-versions
- 57a6129: feat: improve fetch error message by prepending url
- 34069e1: fix: should not transform URLs that already include a protocol

## 0.0.1-rc.12

### Patch Changes

- ea18ce6: feat(shared): introduce retryable and throwable to fetch-utils

## 0.0.1-rc.11

### Patch Changes

- 56fef69: feat: remove webpack chunk cache attributes just while there are multi instances loaded on document
- 99bf65f: feat: support huge inline-script who might be split into multiple chunks during transfer

## 0.0.1-rc.10

### Patch Changes

- a826cf5e: fix: remove inline script source-url
- 3e43a111: fix: optimize types and add a warning for preload
- feb544f0: fix: dynamic append element should support for the same container between micro apps

## 0.0.1-rc.9

### Patch Changes

- bd12dbad: fix: defer scripts should wait until html loaded

## 0.0.1-rc.8

### Patch Changes

- 98b071bf: feat: support defer scripts and keep the executing order to consist with browser

## 0.0.1-rc.7

### Patch Changes

- f2af2e36: feat: extract NodeTransformer type to shared package

## 0.0.1-rc.6

### Patch Changes

- 54b0878e: feat(loader): compatible with defer entry script
- 7ba95cf2: feat: change script src before it execute thus we can be more consistent with the native browser logic
- 312abbc7: feat: remove lru-cache and move wrapFetch to shared package
- 6f074136: feat(transpiler): assets transpiler should work well while sandbox disabled

## 0.0.1-rc.5

### Patch Changes

- 5f77347b: feat(sandbox): support dynamic sync scripts executed by order in sandbox
- 8e54e129: feat: add isRuntimeCompatible api to check qiankun3 compatibility

## 0.0.1-rc.4

### Patch Changes

- 76b6bff7: 🐛 compatible with webpack chunk cache logic

## 0.0.1-rc.3

### Patch Changes

- Updated dependencies [39301f19]
  - @qiankunjs/sandbox@0.0.1-rc.3

## 0.0.1-rc.2

### Patch Changes

- b23d3d7b: 🐛fix preload is invalid while reused dependency is working
  - @qiankunjs/sandbox@0.0.1-rc.2

## 0.0.1-rc.1

### Patch Changes

- ebb2bcaa: 🐛fix findDependency logic while peerDeps is undefined
  - @qiankunjs/sandbox@0.0.1-rc.1

## 0.0.1-beta.6

### Patch Changes

- ffd77800: ✨support to transform head/body tags to qiankun head/body in stream
- Updated dependencies [ffd77800]
  - @qiankunjs/sandbox@0.0.1-beta.6

## 0.0.1-alpha.5

### Patch Changes

- fcb49aad: ✨add peerDependencies to micro app dependencies
- 065d2c54: 🐛fix the async mode detect bug
- 931dc1f7: 🎨 optimize code
  - @qiankunjs/sandbox@0.0.1-alpha.5

## 0.0.1-alpha.4

### Patch Changes

- 62d3b482: 🏷️ fix typings temporary
- ⚡️ support preload with dependencies reusing
  - @qiankunjs/sandbox@0.0.1-alpha.4

## 0.0.1-alpha.3

### Patch Changes

- e12d29ae: 💡add TODO comments
- daaa9ccc: ✨support code block in sandbox
- Updated dependencies [daaa9ccc]
  - @qiankunjs/sandbox@0.0.1-alpha.3

## 0.0.1-alpha.2

### Patch Changes

- 33e65888: fix: changeset
- Updated dependencies [33e65888]
  - @qiankunjs/sandbox@0.0.1-alpha.2

## 0.0.1-alpha.1

### Patch Changes

- Updated dependencies
  - @qiankunjs/sandbox@0.0.1-alpha.1

## 0.0.1-alpha.0

### Patch Changes

- 3.0 alpha
- Updated dependencies
  - @qiankunjs/sandbox@0.0.1-alpha.0
