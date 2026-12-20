# @qiankunjs/sandbox

## 1.1.0

### Minor Changes

- feat(esm-sandbox): add direct-blob topological linking, cspNonce, and modulepreload streaming (#3252)

### Patch Changes

- perf(sandbox): optimize membrane, rebindTarget2Fn, and documentView hot paths (#3244)
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @qiankunjs/shared@1.1.0

## 1.0.0

### Major Changes

- 5d7d92a: Release 1.0.0 alongside qiankun 3.0.0

### Minor Changes

- feat(qiankun): unload micro app generations and release owned resources (#3204)
- 1c5458c: feat(qiankun): container occupancy gate + sandbox pipeline-mark internalization (#3169)
- 1c5458c: feat(sandbox): align Compartment module loading (#3159)
- 1c5458c: feat(qiankun): expose compartment sandbox configuration and plugins (#3160)
- 1c5458c: feat(sandbox): expose standalone sandbox controller (#3161)
- feat(sandbox): route insertAdjacentElement through the dynamic append pipeline (#3223)
- feat: add typed exports for published packages (#3189)
- feat(esm-sandbox): detect unsupported native ESM environments (#3216)
- feat: add stable qiankun error codes and solution links (#3199)

### Patch Changes

- 1c5458c: refactor(sandbox): align Compartment global and classic-script semantics (#3155)
- perf(esm-sandbox): isolate module source fetch cache (#3196)
- fix(sandbox): patch virtual head before document access
- 1c5458c: fix(sandbox): lazily mirror globals and expand performance benchmarks (#3148)
- 1c5458c: fix: make preloads consumable, unclog the stylesheet ledger, and stabilize the perf gate (#3163)
- fix(sandbox): keep dynamic stylesheets in their sandbox and order across remounts (#3228)
- refactor: narrow the public qiankun API surface (#3200)
- fix(esm-sandbox): preserve real src and data-consumed on ESM script elements (#3233)
- 1c5458c: refactor(sandbox): converge dynamic DOM attribution on the insertion point (#3165)
- fix(style-isolation): preserve CSS-in-JS animations and updates (#3229)
- fix: strengthen browser behavior coverage and runtime isolation (#3224)
- Updated dependencies
- Updated dependencies [1c5458c]
- Updated dependencies
- Updated dependencies [1c5458c]
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [1c5458c]
- Updated dependencies
- Updated dependencies [1c5458c]
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [5d7d92a]
  - @qiankunjs/shared@1.0.0

## 0.1.0-rc.18

### Minor Changes

- feat(qiankun): container occupancy gate + sandbox pipeline-mark internalization (#3169)
- feat(sandbox): align Compartment module loading (#3159)
- feat(qiankun): expose compartment sandbox configuration and plugins (#3160)
- feat(sandbox): expose standalone sandbox controller (#3161)

### Patch Changes

- refactor(sandbox): align Compartment global and classic-script semantics (#3155)
- fix(sandbox): lazily mirror globals and expand performance benchmarks (#3148)
- fix: make preloads consumable, unclog the stylesheet ledger, and stabilize the perf gate (#3163)
- refactor(sandbox): converge dynamic DOM attribution on the insertion point (#3165)
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @qiankunjs/shared@0.1.0-rc.14

## 0.0.1-rc.17

### Patch Changes

- 9c56910: feat: support addEventListener with once options to avoid memory leak
- 6d252c6: chore: optimize code
- Updated dependencies [ea18ce6]
  - @qiankunjs/shared@0.0.1-rc.12

## 0.0.1-rc.16

### Patch Changes

- 99bf65f: feat: support huge inline-script who might be split into multiple chunks during transfer
- Updated dependencies [56fef69]
- Updated dependencies [99bf65f]
  - @qiankunjs/shared@0.0.1-rc.11

## 0.0.1-rc.15

### Patch Changes

- c3416647: fix: double quote link element href as selector

## 0.0.1-rc.14

### Patch Changes

- 8c526255: Revert "fix(sandbox): non-hijacking elements should be appended to global document (#2861)"

## 0.0.1-rc.13

### Patch Changes

- f09c1538: feat: pass container with parameters rather than getter function
- d904f5d8: fix(sandbox): compatible with dynamically appending stylesheets to detached containers
- b2d2c11a: feat: optimize lifecycle validate log
- feb544f0: fix: dynamic append element should support for the same container between micro apps
- 9082546e: fix(sandbox): compatible with dynamically appending scripts to detached containers
- 62048537: fix(sandbox): non-hijacking elements should be appended to global document
- Updated dependencies [a826cf5e]
- Updated dependencies [3e43a111]
- Updated dependencies [feb544f0]
  - @qiankunjs/shared@0.0.1-rc.10

## 0.0.1-rc.12

### Patch Changes

- bd12dbad: fix: defer scripts should wait until html loaded
- Updated dependencies [bd12dbad]
  - @qiankunjs/shared@0.0.1-rc.9

## 0.0.1-rc.11

### Patch Changes

- 98b071bf: feat: support defer scripts and keep the executing order to consist with browser
- Updated dependencies [98b071bf]
  - @qiankunjs/shared@0.0.1-rc.8

## 0.0.1-rc.10

### Patch Changes

- f2af2e36: feat: extract NodeTransformer type to shared package
- Updated dependencies [f2af2e36]
  - @qiankunjs/shared@0.0.1-rc.7

## 0.0.1-rc.9

### Patch Changes

- d3e9872d: feat(sandbox): use cloneNode api instead of importNode for compatible
- 7cc06bd4: feat(loader): add lru cache for assets fetch by default
- Updated dependencies [54b0878e]
- Updated dependencies [7ba95cf2]
- Updated dependencies [312abbc7]
- Updated dependencies [6f074136]
  - @qiankunjs/shared@0.0.1-rc.6

## 0.0.1-rc.8

### Patch Changes

- 43bf37a5: fix(sandbox): should get container from getter function in every accessing
- a34a92a9: feat(sandbox): micro app mounting should wait unit rebuilding link element loaded to avoid unstyleed content flash
- 7cf93b54: fix(sandbox): createElement hijack must be paired to avoid rewriting leak
- 32106b11: fix(sandbox): dynamic async script order should calculate on the fly

## 0.0.1-rc.7

### Patch Changes

- 5f77347b: feat(sandbox): support dynamic sync scripts executed by order in sandbox
- Updated dependencies [5f77347b]
- Updated dependencies [8e54e129]
  - @qiankunjs/shared@0.0.1-rc.5

## 0.0.1-rc.6

### Patch Changes

- 2aca545c: fix: should invoke getContainer method to get container every time to avoid reference misordering

## 0.0.1-rc.5

### Patch Changes

- 3d1d3367: fix: should patch the container head/body element immediately rather than patch its functions with proxy

## 0.0.1-rc.4

### Patch Changes

- 488447ad: ✨ set proxy appendChild/insertBefore method for every sandbox rather than modify prototype on HTMLElement
- dc4d9aef: 🐛parallel sandbox should use different compartment id
- e7d788ef: feat: not rebind non-native global properties
- 76b6bff7: 🐛 compatible with webpack chunk cache logic
- Updated dependencies [76b6bff7]
  - @qiankunjs/shared@0.0.1-rc.4

## 0.0.1-rc.3

### Patch Changes

- 39301f19: 🔀 merge master
  - @qiankunjs/shared@0.0.1-rc.3

## 0.0.1-rc.2

### Patch Changes

- Updated dependencies [b23d3d7b]
  - @qiankunjs/shared@0.0.1-rc.2

## 0.0.1-rc.1

### Patch Changes

- Updated dependencies [ebb2bcaa]
  - @qiankunjs/shared@0.0.1-rc.1

## 0.0.1-beta.6

### Patch Changes

- ffd77800: ✨support to transform head/body tags to qiankun head/body in stream
- Updated dependencies [ffd77800]
  - @qiankunjs/shared@0.0.1-beta.6

## 0.0.1-alpha.5

### Patch Changes

- Updated dependencies [fcb49aad]
- Updated dependencies [065d2c54]
- Updated dependencies [931dc1f7]
  - @qiankunjs/shared@0.0.1-alpha.5

## 0.0.1-alpha.4

### Patch Changes

- Updated dependencies [62d3b482]
  - @qiankunjs/shared@0.0.1-alpha.4

## 0.0.1-alpha.3

### Patch Changes

- daaa9ccc: ✨support code block in sandbox
- Updated dependencies [e12d29ae]
- Updated dependencies [daaa9ccc]
  - @qiankunjs/shared@0.0.1-alpha.3

## 0.0.1-alpha.2

### Patch Changes

- 33e65888: fix: changeset
- Updated dependencies [33e65888]
  - @qiankunjs/shared@0.0.1-alpha.2

## 0.0.1-alpha.1

### Patch Changes

- Updated dependencies
  - @qiankunjs/shared@0.0.1-alpha.1

## 0.0.1-alpha.0

### Patch Changes

- 3.0 alpha
- Updated dependencies
  - @qiankunjs/shared@0.0.1-alpha.0
