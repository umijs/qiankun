# QIANKUN PROJECT KNOWLEDGE BASE

Qiankun 3.0 is a micro-frontend framework built on [single-spa](https://github.com/single-spa/single-spa) around **streaming HTML-entry loading**, a **Proxy-membrane JS sandbox**, and native **ESM-sandbox** execution. It is a pnpm monorepo built with Vite 8; `tsc` emits declarations.

> Requires Node `^22.15 || >=24`, `pnpm@11.13.1`. Never use npm/yarn at the root.

## STRUCTURE & PROGRESSIVE DISCLOSURE — read the scoped doc before editing

```
qiankun/
├── packages/
│   ├── qiankun/         # Public APIs (register/loadMicroApp, start, prefetch) + loadApp orchestration
│   ├── sandbox/         # Proxy membrane + Compartment       → packages/sandbox/AGENTS.md
│   ├── loader/          # Streaming HTML-entry (writable-dom) → packages/loader/AGENTS.md
│   ├── shared/          # Transpilers, fetch-utils, esm-sandbox → packages/shared/AGENTS.md
│   ├── single-spa/      # Vendored @qiankunjs/single-spa fork → packages/single-spa/README.md
│   ├── ui-bindings/     # <MicroApp> components: react/ vue/ shared/
│   └── bundler-plugin/  # Webpack(4/5) + Vite plugins
├── skills/              # Agent skills (`npx skills add umijs/qiankun`) — content only, no build/publish
├── e2e/                 # Playwright against BUILT dist      → e2e/README.md
├── examples/            # Hosts (main = react, vue-host = vue) + sub-apps
└── docs/                # VitePress site + README rules      → docs/AGENTS.md
```

## ARCHITECTURE

`loadApp` (`packages/qiankun/src/core/loadApp.ts`) orchestrates each micro-app:

1. **fetch** — `makeFetchCacheable(makeFetchRetryable(makeFetchThrowable(fetch)))`.
2. **sandbox** — `createSandbox()` builds a Proxy-membrane `window`/`document` view; patchers (`dynamicAppend`, timers, listeners, history) return `free()` cleanups called on unmount. Without a container it uses the JS-only preset; a container enables DOM containment.
3. **loader** — `loadEntry(entry, container, opts)` streams HTML through `writable-dom`, virtualizing `<head>` → `<qiankun-head>` and running each node through `nodeTransformer`.
4. **transpilers** (`shared/assets-transpilers`) rewrite scripts/links/styles before live DOM insertion.

Apps sharing one container serialize DOM writes FIFO via `core/containerOccupancy.ts` (two critical sections: load-phase streaming and mount→unmount). Classic `<script entry>` runs via sandbox-scoped blob URLs (exports = `sandbox.latestSetProp`); `<script type="module">` runs via `EsmSandboxEngine` (`shared/esm-sandbox`) with lexer rewriting and dynamic import maps. Opt-in `styleIsolation` wraps styles in runtime CSS `@scope`.

Internal dependency graph (never invert it):

```
qiankun → loader → sandbox → shared
                   sandbox → shared
qiankun → single-spa   (vendored fork; zero deps — must not import shared/sandbox/loader)
ui-bindings/{react,vue} → ui-bindings/shared → qiankun
```

## COMMANDS

```bash
pnpm install                                  # install workspace deps
pnpm run build                                # build all (packages + examples)
pnpm run build:packages                       # build packages/** only (prereq for e2e & examples)

pnpm run test                                 # vitest + release/guardrail script tests (aliased to src)
pnpm --filter @qiankunjs/shared exec vitest run path/to.test.ts  # single test file

pnpm run test:e2e                             # build all + Chromium e2e suite
pnpm run test:e2e:coverage                    # build packages + Chromium e2e + 100% coverage gate

pnpm run ci                                   # build + check:coverage-ignores + eslint + prettier:check
pnpm run check:guardrails                     # PR diff non-null & exported-optionality guardrails
pnpm run start:example | pnpm run docs:dev    # local examples / VitePress docs
```

## CONVENTIONS

- **TypeScript (strict + type-checked ESLint):** no `any`, `as any`, `@ts-ignore`, or `@ts-expect-error`; use inline type imports (`import { type Foo, bar }`); `no-unnecessary-condition` is an error; `@qiankunjs/*` aliases resolve to `packages/*/src` in tsconfig & vitest.
- **Tooling:** Vite 8 builds browser JS (ESM+CJS) and `tsc` emits `.d.ts`. `@typescript/native` (TS 7) owns `tsc`, while `typescript` intentionally aliases `@typescript/typescript6` for tools needing the programmatic API (`typescript-eslint`, `vue-tsc`).
- **Releases & commits:** Conventional Commits enforced by commitlint. Never hand-write `.changeset/*.md` — CI auto-derives changesets from commits (`.changeset/README.md`); post-publish GitHub Release notes can be polished via `/release-changelog`.
- **Review-fix closure & matrix verification:** When addressing code-review findings, account for every item (including Minor/Nit) as either fixed or deliberately kept with explicit technical justification — never silently skip items. When changes affect cross-browser specs, run the affected E2E tests on WebKit and Firefox in addition to Chromium.

## TESTING

Define externally observable behavior first, then pick the smallest environment that genuinely proves it:

- **Browser-first for browser semantics** — native ESM / import maps, CSS (`@scope`, cascade, CSSOM), DOM containment, streaming HTML, and load/mount/unmount lifecycles default to real-browser tests (`e2e/README.md`). Firefox lacks dynamic import maps → annotate ESM-sandbox e2e with `test.fail(firefox, …)`.
- **Unit tests for algorithms & state machines** — chunking, queues, cache/resource ownership, error propagation, and deterministic interleavings.
- **Right-sized fixtures & deterministic sync** — focus full-app e2e on built `dist` and host↔micro-app integration; never mock browser primitives at the layer meant to verify them; never use `waitForTimeout` / fixed sleeps — use explicit barriers and web-first assertions.
- **Cross-layer pruning** — trim tests that only restate implementation or inspect private bookkeeping once behavioral coverage is verified.
- **Coverage & deletion discipline (CI-gated)** — `test:e2e:coverage` enforces 100% across tracked browser packages, `check:coverage-ignores` permits `v8 ignore` only for `dev-only` / `SSR` / `Vue 2 compat`, and `check:guardrails` blocks unjustified new `!` assertions and optional-to-required exported API tightenings. **Never** delete defensive checks, malformed-input handling, idempotency guards, or structured error paths just to raise coverage — add a regression test unless closed internal unreachability is proven.

## ANTI-PATTERNS

- **NEVER** put more than one `entry` script in an HTML entry (`QiankunError`).
- **ALWAYS** unmount micro-apps (`loadMicroApp`/patchers return handles/`free()`); leaks break remount & multi-instance.
- In sandbox code, **never touch the real `window`/`document.head`** — go through the proxied view.
- `loader/src/writable-dom/` accepts **generic designs only** — never qiankun-coupled semantics (use `assetTransformer`).
- All e2e ports must come from `e2e/ports.ts`.
- **Performance judgment order:** proportional impact first (scales with asset/network/app size), readability second, constant single-digit-ms savings last (watch out for ~50ms benchmark fixtures exaggerating fixed ms). Fix root causes at the source rather than downstream exemptions.
