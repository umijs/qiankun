import { type ModuleSource } from '@qiankunjs/shared';
import { expect, test } from './test';
import { type CoverageHarness } from '../fixtures/main/src/coverage-harness';
import { FIREFOX_ESM_LIMITATION } from './helpers';

test.describe('esm-sandbox edge cases (real browser)', () => {
  test('covers identifier-scan, import-bindings, rewrite, source-map, precompile, and registries', async ({
    page,
    browserName,
  }) => {
    test.fail(browserName === 'firefox', FIREFOX_ESM_LIMITATION);
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      await h.shared.prepareEsmLexer();

      // 1. import-bindings + rewriteModule edge cases
      const baseResolve = (spec: string, ref: string) => new URL(spec, ref).href;
      const baseOpts = {
        url: 'https://edge.test/app/main.js',
        instanceKey: '__qk_inst_edge__',
        globalsBaseSet: new Set(['window', 'document', 'customGlobal', 'globalThis']),
        resolveSpecifier: baseResolve,
      };

      // Reserved __qk_ specifier in static import -> module-specifier-reserved
      let reservedErr = '';
      try {
        h.shared.rewriteModule({
          ...baseOpts,
          source: `import '__qk_reserved/a.js';`,
        });
      } catch (e) {
        reservedErr = (e as { code?: string }).code ?? '';
      }

      // import-bindings: default + namespace `* as ns` + `{ a, b as c, "str" as d, }` + comments + side-effect + re-export
      // + typed static import (`with { type: 'json' }`) + dynamic typed import + nested dynamic import + trailing comma + declared dunder
      const complexRewrite = h.shared.rewriteModule({
        ...baseOpts,
        source: [
          `import def, * as ns from './ns.js';`,
          `import { a, b as c, "weird-key" as d, } /* window */ from './named.js';`,
          `import './side.js';`,
          `export { x } from './reexport.js';`,
          `import cfg from './cfg.json' with { type: 'json' };`,
          `const __CUSTOM_DUNDER__ = 1;`,
          `const dyn1 = () => import('./sub.js',);`,
          `const dyn2 = () => import('./data.json', { with: { type: 'json' } });`,
          `const dynNested = () => import(import.meta.url + (await import('./inner.js')).p);`,
          `export const out = [def, ns, a, c, d, cfg, __CUSTOM_DUNDER__, dyn1, dyn2, dynNested, window, document];`,
        ].join('\n'),
      });

      // 2. source-map.ts edge cases via rewriteModule
      const makeInlineMap = (obj: Record<string, unknown>, base64 = true) => {
        const json = JSON.stringify(obj);
        if (base64) {
          return `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${btoa(json)}`;
        }
        return `//# sourceMappingURL=data:application/json,${encodeURIComponent(json)}`;
      };

      // Base64 inline map with null source, sourceRoot, valid URL + invalid URL (custom catch), CRLF + sourceURL + blank lines
      const smBase64 = h.shared.rewriteModule({
        ...baseOpts,
        source:
          `export const a = window;\r\n` +
          makeInlineMap({
            version: 3,
            sourceRoot: 'http://[bad/',
            sources: [null, 'a.js'],
            mappings: 'AAAA',
          }) +
          `\r\n//# sourceURL=https://edge.test/app/main.js\r\n   \n`,
      });

      // URI-encoded inline map without sources and without mappings
      const smUri = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n` + makeInlineMap({ version: 3 }, false),
      });

      // Normal valid sourceRoot + relative source
      const smValidRoot = h.shared.rewriteModule({
        ...baseOpts,
        source:
          `export const a = window;\n` +
          makeInlineMap({ version: 3, sourceRoot: 'src/', sources: ['index.ts'], mappings: 'AAAA' }),
      });

      // Trailing sourceMappingURL followed by non-pragma code or */ -> ignored (not stripped)
      const smFollowedByCode = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=foo.map\nconsole.log(1);`,
      });
      const smHasCloseComment = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=foo.map*/`,
      });
      const smTrailingCloseComment = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=foo.map\n//# sourceURL=bar.js*/`,
      });

      // Invalid data: pattern (not application/json) and invalid JSON base64 payload
      const smBadData = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=data:text/plain,hello`,
      });
      const smBadJson = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=data:application/json;base64,${btoa('{bad json')}`,
      });

      // External map -> stripped
      const smExternal = h.shared.rewriteModule({
        ...baseOpts,
        source: `export const a = window;\n//# sourceMappingURL=app.js.map`,
      });

      // 3. identifier-scan.ts (hasPossibleTopLevelCollision) via EsmSandboxEngine + ModuleSource
      // Passing raw snippets in ModuleSource.source lets us exercise every scanner state & bailout cleanly
      const scanSnippets: string[] = [
        // Numeric literals: hex (0x / 0X + _ + n), binary (0b / 0B + _ + n), octal (0o / 0O + _ + n),
        // leading dot float (.5_0), decimal dot (1.5_0), dot-dot edge (1..toString()), exponents (1e+2_0, 1E-2, 1e2, 1eX), bigint (123n)
        `const n = [0x1a_fF, 0X09n, 0b10_1, 0B01n, 0o7_0, 0O12n, .5_0, 1.5_0, 1.5, 1e+2_0, 1E-2, 1e2, 123n];`,
        `const eNotNum = 1e;`,
        `const numAtEnd = 1`,
        // Private identifiers (#field)
        `class C { #priv = 1; m() { return this.#priv; } }`,
        // Strings with escapes (\n, \r\n line continuation, \\, \')
        `const s = "a\\nb\\\r\nc\\'d\\\\"; const s2 = 'x\\y';`,
        // Template literal with escape (\`) and expression (${...})
        'const t = `hi \\` ${1 + 2} end`;',
        // Regex with escapes, char class containing slash, flags, AND division + /=
        `const r = /a\\/b[c/d]e/gim; const d = r / 2; let x = 4; x /= 2;`,
        // Spread (...), optional chaining (?. vs ?.5), nullish (??, ??=), equality (==, ===, =),
        // exponent/mul (**, **=, *=, *), generator function* f(){}, inc/dec (++, --, +=, -=),
        // logical/bitwise/shift (!=, !==, !, &&, &&=, ||, ||=, <<, <<=, >>, >>=, >>>, >>>=, ^=, ~=, ~, %=)
        [
          `function* gen(a, ...rest) { yield* rest; }`,
          `const o = { a: 1 }; const p = o?.a ? .5 : 1;`,
          `let v = 1; v ??= 2; v = v ?? 3; const eq = (v == 1) || (v === 2) || (v != 3) || (v !== 4);`,
          `v **= 2; v = v ** 2; v *= 2; v = v * 2; v++; v--; v += 1; v -= 1;`,
          `v &&= 1; v ||= 2; v <<= 1; v = v << 1; v >>= 1; v = v >> 1; v >>>= 1; v = v >>> 1;`,
          `v ^= 1; v %= 2; v = ~v; const b = !v; const c = ~1;`,
          `for await (const k of [1]) {}`,
          `const arr = [1, 2]; const fn = (x) => { var window = 1; return x; };`,
        ].join('\n'),
        // Trailing operators at EOF (next === -1 branches)
        `1 =`,
        `1 *`,
        `1 +`,
        `1 !`,
        `1 >>`,
        `1 >>>`,
        `1 /`,
        `1 ?`,
        `1 ?.`,
        `1 .`,
        // Bailout cases (each returns true):
        `/* unterminated block comment`,
        `var window\n = 1;`,
        `"unterminated string`,
        `"string with\nnewline"`,
        `"trailing escape\\`,
        '`unterminated template',
        '`tpl ${1} unterminated',
        `const r = /unterminated`,
        `const r = /bad\\\nescape/`,
        `const r = /bad\\`,
        `const r = /bad\n/`,
        `{} /regex/`,
        `a\n/regex/`,
        `#123`,
        `#`,
        `\\u0061`,
        `win\\u0064ow`,
        `for (var window of [1]) {}`,
        `for (var window in {}) {}`,
        `var window = 1;`,
        `const window = 1;`,
        `let window, b;`,
        `const [window] = [1];`,
        `const { a: window } = { a: 1 };`,
        `class window {}`,
        `function window() {}`,
        `function* window() {}`,
        `1)`,
        `1}`,
        `1]`,
        `@decorator`,
        // pendingCandidate followed by non-in/of identifier (L455)
        `var window foo;`,
      ];

      const scanModules: Record<string, { source: ModuleSource }> = {};
      scanSnippets.forEach((snippet, idx) => {
        const url = `https://scan.test/s${idx}.js`;
        scanModules[url] = {
          source: {
            instanceKey: '__qk_scan_src__',
            source: snippet,
            code: `export const idx = ${idx};`,
            deps: [],
            typedDeps: [],
            destructured: ['window'],
            importMetaUrl: url,
          },
        };
      });

      const scanEngine = new h.shared.EsmSandboxEngine({
        appName: 'scan-app',
        instanceId: 101,
        entryUrl: 'https://scan.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        modules: scanModules,
      });
      await Promise.all(scanSnippets.map((_, idx) => scanEngine.load(`https://scan.test/s${idx}.js`)));
      scanEngine.dispose();

      // 4. precompileModuleSource + linkModuleSourceCode (static dep, typed dep, dynamic import, external URL, missing child)
      const precompiled = h.shared.precompileModuleSource({
        source: [
          `import { v } from './dep.js';`,
          `import j from './info.json' with { type: 'json' };`,
          `export const dyn = () => import('https://pre.test/a.json', { with: { type: 'json' } });`,
          `export const val = v + j.k + (typeof window);`,
        ].join('\n'),
        url: 'https://pre.test/entry.js',
        globalsBaseSet: ['window'],
        resolveHook: baseResolve,
      });
      // Also craft a precompiled ModuleSource that has a non-prefixed static import (precompile.ts L111)
      // and a prefixed static import absent from `deps` (engine.ts L1135 `if (child)` false)
      const customPrecompiled: ModuleSource = {
        ...precompiled,
        code: `import 'https://external.test/noop.js';\nimport '${precompiled.instanceKey}/https://pre.test/unlisted.js';\n${precompiled.code}`,
      };
      // Test linkModuleSourceCode via engine with custom moduleImporter (avoiding real network for external.test/info.json)
      const preEngine = new h.shared.EsmSandboxEngine({
        appName: 'pre-app',
        instanceId: 102,
        entryUrl: 'https://pre.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        modules: {
          'https://pre.test/entry.js': { source: customPrecompiled },
          'https://pre.test/dep.js': { source: 'export const v = 41;' },
        },
        moduleImporter: async () => ({ ok: true }),
      });
      await preEngine.load('https://pre.test/entry.js');
      // Also test same-instanceKey typed dep (value === raw in linkModuleSourceCode)
      const sameKeySource: ModuleSource = {
        instanceKey: preEngine.instanceKey,
        source: `import j from './info.json' with { type: 'json' }; export default j;`,
        code: `import j from "${preEngine.instanceKey}/https://pre.test/info.json" with { type: 'json' };\nexport default j;`,
        deps: [],
        typedDeps: ['https://pre.test/info.json'],
        destructured: [],
        importMetaUrl: 'https://pre.test/samekey.js',
      };
      const preEngine2 = new h.shared.EsmSandboxEngine({
        appName: 'pre-app-2',
        instanceId: 103,
        entryUrl: 'https://pre.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        modules: {
          'https://pre.test/samekey.js': { source: sameKeySource },
        },
        moduleImporter: async () => ({ ok: true }),
      });
      // Match instanceKey directly on sameKeySource so L121 `value !== raw` evaluates false!
      sameKeySource.instanceKey = preEngine2.instanceKey;
      sameKeySource.code = `import j from "${preEngine2.instanceKey}/https://pre.test/info.json" with { type: 'json' };\nexport default j;`;
      await preEngine2.load('https://pre.test/samekey.js');
      preEngine.dispose();
      preEngine2.dispose();

      // 5. import-map-registry edge cases (empty entries, shared owners, multi-entry injection, resetImportMapRegistry)
      const relEmpty = h.shared.injectImportMapEntries({});
      relEmpty();
      const relA = h.shared.injectImportMapEntries({
        '__qk_reg_test__/shared': 'https://edge.test/shared.js',
        '__qk_reg_test__/second': 'https://edge.test/second.js',
      });
      // Injecting same specifier again increments owners on existing entry
      const relB = h.shared.injectImportMapEntries({
        '__qk_reg_test__/shared': 'https://edge.test/shared.js',
      });
      // Releasing relB decrements owners (still > 0), then relA decrements both to 0 & removes script
      relB();
      // Calling relB a second time is idempotent
      relB();
      // Inject another entry, reset registry, then call release (entry !== injectedEntries.get(spec))
      const relC = h.shared.injectImportMapEntries({
        '__qk_reg_test__/reset': 'https://edge.test/reset.js',
      });
      h.shared.resetImportMapRegistry();
      relC();
      relA();

      // 6. instance-registry edge case (register twice so accessorKey already exists on globalThis -> L41 false branch)
      const fakeInst = {
        view: {},
        resolve: (s: string) => s,
        dynamicImport: async () => ({}),
        track: () => undefined,
        getNamespace: () => undefined,
      };
      const h1 = h.shared.registerEsmInstance(fakeInst);
      const h2 = h.shared.registerEsmInstance(fakeInst);
      h.shared.unregisterEsmInstance(h1.token);
      h.shared.unregisterEsmInstance(h2.token);

      return {
        reservedErr,
        hasTypedDep: complexRewrite.typedDeps.includes('https://edge.test/app/cfg.json'),
        hasBase64Map: smBase64.code.includes('sourceMappingURL=data:application/json;base64,'),
        hasUriMap: smUri.code.includes('sourceMappingURL=data:application/json;base64,'),
        hasValidRoot: smValidRoot.code.includes('sourceMappingURL=data:application/json;base64,'),
        keptFollowed: smFollowedByCode.code.includes('foo.map'),
        keptClose: smHasCloseComment.code.includes('foo.map*/'),
        keptTrailingClose: smTrailingCloseComment.code.includes('foo.map'),
        strippedBadData: !smBadData.code.includes('sourceMappingURL'),
        strippedBadJson: !smBadJson.code.includes('sourceMappingURL'),
        strippedExternal: !smExternal.code.includes('sourceMappingURL'),
        sameAccessorKey: h1.accessorKey === h2.accessorKey,
      };
    });

    expect(result).toEqual({
      reservedErr: 'module-specifier-reserved',
      hasTypedDep: true,
      hasBase64Map: true,
      hasUriMap: true,
      hasValidRoot: true,
      keptFollowed: true,
      keptClose: true,
      keptTrailingClose: true,
      strippedBadData: true,
      strippedBadJson: true,
      strippedExternal: true,
      sameAccessorKey: true,
    });
  });

  test('covers EsmSandboxEngine descriptors, import maps, resolveHook, preloadModule, Vite client, and self-loop', async ({
    page,
    browserName,
  }) => {
    test.fail(browserName === 'firefox', FIREFOX_ESM_LIMITATION);
    await page.goto('/coverage-harness.html');

    // Serve a real JSON endpoint and JS modules via Playwright route for typed import & preload tests
    await page.route('https://esm-edge.test/**', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/data.json')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answer: 42 }) });
        return;
      }
      if (url.endsWith('/preloaded.js')) {
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export const p = "pre";' });
        return;
      }
      if (url.endsWith('/cred.js')) {
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export const c = "cred";' });
        return;
      }
      if (url.endsWith('/fail.js')) {
        await route.abort('failed');
        return;
      }
      await route.fulfill({ status: 404, body: 'not found' });
    });

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const errors: Record<string, string> = {};
      const catchCode = async (fn: () => unknown): Promise<string> => {
        try {
          await fn();
          return '';
        } catch (e) {
          return (e as { code?: string }).code ?? String(e);
        }
      };

      // 1. importHook + loadHook conflict
      errors.hooksConflict = await catchCode(
        () =>
          new h.shared.EsmSandboxEngine({
            appName: 'conflict',
            instanceId: 201,
            entryUrl: 'https://esm-edge.test/',
            fetch: window.fetch.bind(window),
            getGlobalsView: () => ({}),
            globalsBaseSet: [],
            importHook: async () => ({ source: '' }),
            loadHook: async () => ({ source: '' }),
          }),
      );

      // 2. Descriptor validation errors (non-object, 0 fields, 2 fields, bad source, bad namespace [null, primitive, array], bad specifier)
      const makeInvalidDescEngine = (desc: unknown) =>
        new h.shared.EsmSandboxEngine({
          appName: 'inv-desc',
          instanceId: 202,
          entryUrl: 'https://esm-edge.test/',
          fetch: window.fetch.bind(window),
          getGlobalsView: () => ({}),
          globalsBaseSet: [],
          importHook: async () => desc as never,
        });

      const invalidDescriptors: Array<[string, unknown]> = [
        ['nullDesc', null],
        ['emptyDesc', {}],
        ['twoFields', { source: 'export const a = 1;', namespace: {} }],
        ['badSourceNum', { source: 123 }],
        ['badSourceObj', { source: { instanceKey: 'x', source: 1 } }],
        ['badNsNull', { namespace: null }],
        ['badNsArray', { namespace: [1, 2] }],
        ['badSpecEmpty', { specifier: '' }],
        ['badSpecNum', { specifier: 123 }],
      ];
      for (const [k, d] of invalidDescriptors) {
        const eng = makeInvalidDescEngine(d);
        errors[k] = await catchCode(() => eng.import('./x.js'));
        eng.dispose();
      }

      // 3. resolveHook errors (__qk_ input, empty return, __qk_ return) & bare unresolved specifier
      const resEng1 = new h.shared.EsmSandboxEngine({
        appName: 'res-1',
        instanceId: 203,
        entryUrl: 'https://esm-edge.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        resolveHook: (spec) => {
          if (spec === 'empty') return '';
          if (spec === 'reserved-out') return '__qk_bad__/a.js';
          return spec;
        },
      });
      errors.resReservedIn = await catchCode(() => resEng1.import('__qk_in__/a.js'));
      errors.resEmpty = await catchCode(() => resEng1.import('empty'));
      errors.resReservedOut = await catchCode(() => resEng1.import('reserved-out'));
      resEng1.dispose();

      // Disposed engine calls
      errors.disposedImport = await catchCode(() => resEng1.import('./a.js'));
      errors.disposedLoad = await catchCode(() => resEng1.load('./a.js'));

      // 4. Main feature engine: import map (scopes warning, no imports, exact, prefix longest-first, invalid JSON),
      //    namespace descriptor (default, ident, non-ident key), redirect + redirect cycle,
      //    self-loop SCC, typed static JSON import (2nd time hits warnedTypedModule true),
      //    /@vite/client stub, import.meta.resolve, credentials loadContext, preloadModule edges
      const eng = new h.shared.EsmSandboxEngine({
        appName: 'edge-main',
        instanceId: 204,
        entryUrl: 'https://esm-edge.test/app/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        materializeRedirect: (full) => {
          if (full === 'https://esm-edge.test/app/to-vite.js') return 'https://esm-edge.test/@vite/client';
          if (full === 'https://esm-edge.test/app/redir.js') return 'https://esm-edge.test/app/target.js';
          return undefined;
        },
        modules: {
          'https://esm-edge.test/app/target.js': { source: 'export const t = "target";' },
          'https://esm-edge.test/app/ns.js': {
            namespace: { default: 'defVal', named: 7, 'weird-export': 'ok' },
          },
          'https://esm-edge.test/app/ns-consumer.js': {
            source: `import def, * as ns from './ns.js'; export const all = [def, ns.named, ns['weird-export']];`,
          },
          'https://esm-edge.test/app/cyc1.js': { specifier: './cyc2.js' },
          'https://esm-edge.test/app/cyc2.js': { specifier: './cyc1.js' },
          'https://esm-edge.test/app/self.js': {
            source: `import * as selfNs from './self.js'; export const selfOk = typeof selfNs === 'object';`,
          },
          'https://esm-edge.test/app/typed1.js': {
            source: `import d from 'https://esm-edge.test/data.json' with { type: 'json' }; export const n = d.answer;`,
          },
          'https://esm-edge.test/app/typed2.js': {
            source: `import d from 'https://esm-edge.test/data.json' with { type: 'json' }; export const n = d.answer + 1;`,
          },
          'https://esm-edge.test/app/meta-res.js': {
            source: `export const r1 = import.meta.resolve('./target.js'); export const r2 = import.meta.resolve('exact-mod');`,
          },
          'https://esm-edge.test/app/exact.js': { source: 'export const e = "exact";' },
          'https://esm-edge.test/lib/sub/item.js': { source: 'export const p = "prefix";' },
          'https://esm-edge.test/app/vite-user.js': {
            source: [
              `import { createHotContext, updateStyle, removeStyle, injectQuery } from '/@vite/client';`,
              `const hot = createHotContext('/x');`,
              `hot.accept(); hot.dispose(() => {}); hot.prune(() => {}); hot.invalidate(); hot.on('a', () => {}); hot.off('a', () => {}); hot.send('a');`,
              `updateStyle('id', 'css'); removeStyle('id');`,
              `export const q = injectQuery('/a.js', 't=1');`,
            ].join('\n'),
          },
          'https://esm-edge.test/app/shared-dep.js': { source: 'export const s = 1;' },
          'https://esm-edge.test/app/diamond.js': {
            source: `import './d1.js'; import './d2.js'; export const ok = true;`,
          },
          'https://esm-edge.test/app/d1.js': { source: `import './shared-dep.js'; export const a = 1;` },
          'https://esm-edge.test/app/d2.js': { source: `import './shared-dep.js'; export const b = 2;` },
        },
      });

      // Import map cases: scopes warning, empty object (no imports), exact + multiple prefixes + invalid JSON
      eng.registerImportMap(JSON.stringify({ scopes: { '/s/': { a: '/b.js' } } }), 'https://esm-edge.test/app/');
      eng.registerImportMap(
        JSON.stringify({
          imports: {
            'exact-mod': './exact.js',
            'lib/': '../lib/',
            'lib/sub/': '../lib/sub/',
          },
        }),
        'https://esm-edge.test/app/',
      );
      eng.registerImportMap('{invalid-json', 'https://esm-edge.test/app/');

      // Bare unresolved specifier
      errors.bareUnresolved = await catchCode(() => eng.import('no-such-bare-spec'));
      // Redirect cycle
      errors.redirectCycle = await catchCode(() => eng.import('./cyc1.js'));

      const nsConsumed = await eng.import('./ns-consumer.js');
      const redirNs = await eng.import('./redir.js');
      const exactNs = await eng.import('exact-mod');
      const prefixNs = await eng.import('lib/sub/item.js');
      const selfNs = await eng.import('./self.js');
      const typed1Ns = await eng.import('./typed1.js');
      const typed2Ns = await eng.import('./typed2.js');
      const metaResNs = await eng.import('./meta-res.js');
      const viteNs = await eng.import('./vite-user.js');
      const diamondNs = await eng.import('./diamond.js');

      // Test credentials loadContext via evaluateModuleScript with credentials: 'include'
      const credNs = await eng.evaluateModuleScript({
        url: 'https://esm-edge.test/cred.js',
        baseUrl: 'https://esm-edge.test/',
        credentials: 'include',
      });

      // preloadModule edge cases:
      // - aborted signal
      const abortedCtrl = new AbortController();
      abortedCtrl.abort('already');
      eng.preloadModule('https://esm-edge.test/preloaded.js', undefined, abortedCtrl.signal);
      // - unresolvable bare specifier (catch L505)
      eng.preloadModule('unresolvable-bare');
      // - already in modules (L508)
      eng.preloadModule('./target.js');
      // - materializeRedirect to /@vite/client (L510)
      eng.preloadModule('./to-vite.js');
      // - preload with caller abort mid-flight (L525-530) & fetch rejection (L556-561)
      let pendingResolve: ((r: Response) => void) | undefined;
      const preloadEng = new h.shared.EsmSandboxEngine({
        appName: 'preload-edge',
        instanceId: 205,
        entryUrl: 'https://esm-edge.test/',
        fetch: (input, init) => {
          const url = String(input);
          if (url.endsWith('/sync-throw.js')) {
            throw new Error('sync fetch throw');
          }
          if (url.endsWith('/abort-me.js')) {
            return new Promise<Response>((resolve, reject) => {
              pendingResolve = resolve;
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
          }
          if (url.endsWith('/reject-me.js')) {
            return Promise.reject(new Error('async fetch fail'));
          }
          return window.fetch(input, init);
        },
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      // sync throw in fetch (L546-548)
      preloadEng.preloadModule('https://esm-edge.test/sync-throw.js');
      // caller abort mid-flight (L525-530, L556-561)
      const midCtrl = new AbortController();
      preloadEng.preloadModule('https://esm-edge.test/abort-me.js', 'include', midCtrl.signal);
      midCtrl.abort('cancel');
      // duplicate preload & async rejection
      preloadEng.preloadModule('https://esm-edge.test/reject-me.js');
      await Promise.resolve();
      await Promise.resolve();
      // dispose while preload is in-flight (L524 onDispose)
      preloadEng.preloadModule('https://esm-edge.test/abort-me.js');
      preloadEng.dispose();
      // preload after dispose (L499)
      preloadEng.preloadModule('https://esm-edge.test/preloaded.js');
      void pendingResolve;

      // Also call instance.resolve without baseUrl (hits L385 `baseUrl ?? this.entryBaseUrl`)
      const inst = (
        globalThis as unknown as Record<string, (token: string) => { resolve: (s: string, b?: string) => string }>
      )[eng.instanceHandle.accessorKey](eng.instanceHandle.token);
      const resolvedNoBase = inst.resolve('./target.js');

      eng.dispose();

      return {
        errors,
        nsAll: nsConsumed.all,
        redirT: redirNs.t,
        exactE: exactNs.e,
        prefixP: prefixNs.p,
        selfOk: selfNs.selfOk,
        typed1: typed1Ns.n,
        typed2: typed2Ns.n,
        metaR1: metaResNs.r1,
        metaR2: metaResNs.r2,
        viteQ: viteNs.q,
        diamondOk: diamondNs.ok,
        credC: credNs.c,
        resolvedNoBase,
      };
    });

    expect(result.errors).toEqual({
      hooksConflict: 'module-hooks-conflict',
      nullDesc: 'module-descriptor-invalid',
      emptyDesc: 'module-descriptor-invalid',
      twoFields: 'module-descriptor-invalid',
      badSourceNum: 'module-descriptor-invalid',
      badSourceObj: 'module-descriptor-invalid',
      badNsNull: 'module-descriptor-invalid',
      badNsArray: 'module-descriptor-invalid',
      badSpecEmpty: 'module-descriptor-invalid',
      badSpecNum: 'module-descriptor-invalid',
      resReservedIn: 'module-specifier-reserved',
      resEmpty: 'module-resolve-invalid',
      resReservedOut: 'module-specifier-reserved',
      disposedImport: 'compartment-disposed',
      disposedLoad: 'compartment-disposed',
      bareUnresolved: 'module-unresolved',
      redirectCycle: 'module-redirect-cycle',
    });
    expect(result.nsAll).toEqual(['defVal', 7, 'ok']);
    expect(result.redirT).toBe('target');
    expect(result.exactE).toBe('exact');
    expect(result.prefixP).toBe('prefix');
    expect(result.selfOk).toBe(true);
    expect(result.typed1).toBe(42);
    expect(result.typed2).toBe(43);
    expect(result.metaR1).toBe('https://esm-edge.test/app/target.js');
    expect(result.metaR2).toBe('https://esm-edge.test/app/exact.js');
    expect(result.viteQ).toBe('/a.js');
    expect(result.diamondOk).toBe(true);
    expect(result.credC).toBe('cred');
    expect(result.resolvedNoBase).toBe('https://esm-edge.test/app/target.js');
  });

  test('covers document module lifecycle, probe/rebuild, live binding subscription, and dispose races', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 1. 0 document modules -> resolves undefined; registerDocumentModule after sealed -> module-registration-sealed
      const emptyDocEng = new h.shared.EsmSandboxEngine({
        appName: 'empty-doc',
        instanceId: 301,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      const emptyRes = await emptyDocEng.importDocumentModules();
      let sealedCode = '';
      try {
        emptyDocEng.registerDocumentModule({ code: 'export const x = 1;', baseUrl: 'https://doc.test/' });
      } catch (e) {
        sealedCode = (e as { code?: string }).code ?? '';
      }
      emptyDocEng.dispose();

      // 2. Non-explicit-entry: isLifecycleNamespace picks matching module; also non-entry SyntaxError & runtime error & prepare error
      const hookLog: string[] = [];
      const docEng1 = new h.shared.EsmSandboxEngine({
        appName: 'doc-1',
        instanceId: 302,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        isLifecycleNamespace: (ns) => typeof ns.mount === 'function',
        modules: {
          'https://doc.test/missing-export-dep.js': { source: 'export const a = 1;' },
          'https://doc.test/link-err.js': {
            source: 'import { nope } from "./missing-export-dep.js"; export { nope };',
          },
          'https://doc.test/runtime-err.js': { source: 'throw new Error("boom-non-entry");' },
          'https://doc.test/life.js': { source: 'export const mount = () => "mounted";' },
          'https://doc.test/after.js': { source: 'export const trailing = 1;' },
        },
        importHook: async (spec) => {
          if (spec === 'https://doc.test/prep-fail.js') throw new Error('prep failed');
          if (spec === 'https://doc.test/cap-fail.js') {
            throw new h.shared.QiankunError('no esm', 'esm-unsupported');
          }
          return { source: 'export const ok = 1;' };
        },
      });
      // Non-entry prepare error (no onError hook)
      docEng1.registerDocumentModule({ url: 'https://doc.test/prep-fail.js', baseUrl: 'https://doc.test/' });
      // Non-entry capability error (records capabilityError, also with onError)
      docEng1.registerDocumentModule({
        url: 'https://doc.test/cap-fail.js',
        baseUrl: 'https://doc.test/',
        onError: () => hookLog.push('cap-err'),
      });
      // Non-entry link SyntaxError (with onError)
      docEng1.registerDocumentModule({
        url: 'https://doc.test/link-err.js',
        baseUrl: 'https://doc.test/',
        onError: () => hookLog.push('link-err'),
      });
      // Non-entry runtime error (with onLoad)
      docEng1.registerDocumentModule({
        url: 'https://doc.test/runtime-err.js',
        baseUrl: 'https://doc.test/',
        onLoad: () => hookLog.push('rt-load'),
      });
      // Inline non-entry runtime error (no url -> '(inline)', no hooks)
      docEng1.registerDocumentModule({
        code: 'throw new Error("inline-rt");',
        baseUrl: 'https://doc.test/',
      });
      // Inline non-entry SyntaxError (no hooks)
      docEng1.registerDocumentModule({
        code: 'import { noSuch } from "https://doc.test/missing-export-dep.js"; export { noSuch };',
        baseUrl: 'https://doc.test/',
      });
      // Lifecycle module + trailing module
      docEng1.registerDocumentModule({
        url: 'https://doc.test/life.js',
        baseUrl: 'https://doc.test/',
        onLoad: () => hookLog.push('life-load'),
      });
      docEng1.registerDocumentModule({ url: 'https://doc.test/after.js', baseUrl: 'https://doc.test/' });
      const pickedLife = await docEng1.importDocumentModules();
      const lifeResult = typeof pickedLife?.mount === 'function' ? (pickedLife.mount as () => string)() : '';
      docEng1.dispose();

      // 3. No explicit entry + no isLifecycleNamespace -> resolves last executed module
      const docEngLast = new h.shared.EsmSandboxEngine({
        appName: 'doc-last',
        instanceId: 303,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      docEngLast.registerDocumentModule({ code: 'export const v = "first";', baseUrl: 'https://doc.test/' });
      docEngLast.registerDocumentModule({ code: 'export const v = "last";', baseUrl: 'https://doc.test/' });
      const lastNs = await docEngLast.importDocumentModules();
      docEngLast.dispose();

      // 4. No explicit entry + capabilityError (esm-capability-check-failed) + no lifecycle match -> rejects capabilityError
      const docEngCap = new h.shared.EsmSandboxEngine({
        appName: 'doc-cap',
        instanceId: 304,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        importHook: async () => {
          throw new h.shared.QiankunError('probe failed', 'esm-capability-check-failed');
        },
      });
      docEngCap.registerDocumentModule({ url: 'https://doc.test/a.js', baseUrl: 'https://doc.test/' });
      docEngCap.registerDocumentModule({ url: 'https://doc.test/b.js', baseUrl: 'https://doc.test/' });
      let capRejectCode = '';
      try {
        await docEngCap.importDocumentModules();
      } catch (e) {
        capRejectCode = (e as { code?: string }).code ?? '';
      }
      docEngCap.dispose();

      // 5. Explicit entry runtime error -> calls onLoad & rejects entryDeferred
      const docEngExplicitErr = new h.shared.EsmSandboxEngine({
        appName: 'doc-exp-err',
        instanceId: 305,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      let expOnLoadCalled = false;
      docEngExplicitErr.registerDocumentModule({
        code: 'throw new Error("explicit-entry-boom");',
        baseUrl: 'https://doc.test/',
        isEntry: true,
        onLoad: () => {
          expOnLoadCalled = true;
        },
      });
      let expErrMsg = '';
      try {
        await docEngExplicitErr.importDocumentModules();
      } catch (e) {
        expErrMsg = (e as Error).message;
      }
      docEngExplicitErr.dispose();

      // 6. evaluateModuleScript: SyntaxError (onError), runtime error (onLoad), and dispose during prepare/execute (skip hooks)
      const evalEng = new h.shared.EsmSandboxEngine({
        appName: 'eval-edge',
        instanceId: 306,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        modules: {
          'https://doc.test/dep.js': { source: 'export const x = 1;' },
        },
      });
      const evalEvents: string[] = [];
      await evalEng
        .evaluateModuleScript({
          code: 'import { missing } from "https://doc.test/dep.js"; export { missing };',
          baseUrl: 'https://doc.test/',
          onError: () => evalEvents.push('syntax-onError'),
          onLoad: () => evalEvents.push('syntax-onLoad'),
        })
        .catch(() => undefined);
      await evalEng
        .evaluateModuleScript({
          code: 'throw new Error("eval-rt");',
          baseUrl: 'https://doc.test/',
          onError: () => evalEvents.push('rt-onError'),
          onLoad: () => evalEvents.push('rt-onLoad'),
        })
        .catch(() => undefined);
      // Also evaluateModuleScript with prepare/execute failure while disposed -> skips hooks
      let disposeDuringPrepEng: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      disposeDuringPrepEng = new h.shared.EsmSandboxEngine({
        appName: 'eval-disp-prep',
        instanceId: 307,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        importHook: async () => {
          disposeDuringPrepEng!.dispose();
          throw new Error('after-dispose');
        },
      });
      await disposeDuringPrepEng
        .evaluateModuleScript({
          url: 'https://doc.test/x.js',
          baseUrl: 'https://doc.test/',
          onError: () => evalEvents.push('should-not-run'),
        })
        .catch(() => undefined);

      let disposeDuringExecEng: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      disposeDuringExecEng = new h.shared.EsmSandboxEngine({
        appName: 'eval-disp-exec',
        instanceId: 308,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        modules: { 'https://doc.test/y.js': { source: 'export const y = 1;' } },
        moduleImporter: async () => {
          disposeDuringExecEng!.dispose();
          throw new Error('exec-after-dispose');
        },
      });
      await disposeDuringExecEng
        .evaluateModuleScript({
          url: 'https://doc.test/y.js',
          baseUrl: 'https://doc.test/',
          onError: () => evalEvents.push('should-not-run'),
          onLoad: () => evalEvents.push('should-not-run'),
        })
        .catch(() => undefined);

      // 7. executeModuleScripts disposed mid-prepare and mid-execute (L482-483, L1296, L1318)
      let docDisp1: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      docDisp1 = new h.shared.EsmSandboxEngine({
        appName: 'doc-disp-1',
        instanceId: 309,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        importHook: async () => {
          docDisp1!.dispose();
          throw new Error('prep-disp');
        },
      });
      docDisp1.registerDocumentModule({ url: 'https://doc.test/z.js', baseUrl: 'https://doc.test/' });
      const docDisp1Code = await docDisp1.importDocumentModules().then(
        () => 'unexpected-resolve',
        (e: unknown) => (e as { code?: string }).code ?? String(e),
      );

      let docDisp2: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      docDisp2 = new h.shared.EsmSandboxEngine({
        appName: 'doc-disp-2',
        instanceId: 310,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        modules: { 'https://doc.test/w.js': { source: 'export const w = 1;' } },
        moduleImporter: async () => {
          docDisp2!.dispose();
          throw new Error('exec-disp');
        },
      });
      docDisp2.registerDocumentModule({ url: 'https://doc.test/w.js', baseUrl: 'https://doc.test/' });
      const docDisp2Code = await docDisp2.importDocumentModules().then(
        () => 'unexpected-resolve',
        (e: unknown) => (e as { code?: string }).code ?? String(e),
      );

      // 8. probeModule + rebuildModule:
      //    - precompiled colliding module (compiledBody undefined -> L1091 compiles + source-map cachedLines hit)
      //    - plain colliding module (compiledBody already defined -> L1091 defined branch)
      //    - custom moduleImporter succeeding on probeUrl (L1065-1066)
      //    - same modules entry evaluated under two credentials contexts (L800 descriptorPromises cache hit)
      const base64Map = btoa(JSON.stringify({ version: 3, sources: ['a.js'], mappings: 'AAAA' }));
      const preColliding = h.shared.precompileModuleSource({
        source: [
          `import './helper.js';`,
          `const window = 'local-win';`,
          `export const res = window + typeof document + typeof __LIVE_DUNDER__;`,
          `//# sourceMappingURL=data:application/json;base64,${base64Map}`,
        ].join('\n'),
        url: 'https://probe.test/collide.js',
        globalsBaseSet: ['window', 'document'],
        resolveHook: (s, r) => new URL(s, r).href,
      });
      const probeEng = new h.shared.EsmSandboxEngine({
        appName: 'probe-edge',
        instanceId: 311,
        entryUrl: 'https://probe.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window, document, __LIVE_DUNDER__: 'ok' }),
        globalsBaseSet: ['window', 'document'],
        modules: {
          'https://probe.test/helper.js': { source: 'export const h = 1;' },
          'https://probe.test/collide.js': { source: preColliding },
          'https://probe.test/plain-collide.js': {
            source: `const window = 'plain'; export const p = window + typeof document;`,
          },
        },
      });
      const collideNs = await probeEng.import('https://probe.test/collide.js');
      await probeEng.import('https://probe.test/plain-collide.js');
      // Same explicit module URL under different credentials -> descriptorPromises cache hit (L800 false)
      await probeEng.evaluateModuleScript({
        url: 'https://probe.test/helper.js',
        baseUrl: 'https://probe.test/',
        credentials: 'include',
      });
      probeEng.dispose();

      // probeModule with custom moduleImporter that resolves cleanly -> hits L1065-1066
      const probeResolveEng = new h.shared.EsmSandboxEngine({
        appName: 'probe-resolve',
        instanceId: 3111,
        entryUrl: 'https://probe.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        modules: {
          'https://probe.test/ok.js': { source: 'const window = 1; export const x = window;' },
        },
        moduleImporter: async () => ({ x: 1 }),
      });
      await probeResolveEng.load('https://probe.test/ok.js');
      probeResolveEng.dispose();

      // Inline document module failing during prepare (L1306 task.url ?? '(inline)' false)
      // + isLifecycleNamespace throwing -> hits L483 `!entryDeferred.isSettled()` true branch
      const docErrEng = new h.shared.EsmSandboxEngine({
        appName: 'doc-err-extra',
        instanceId: 3112,
        entryUrl: 'https://doc.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        isLifecycleNamespace: () => {
          throw new Error('lifecycle-check-boom');
        },
      });
      docErrEng.registerDocumentModule({
        code: `import '__qk_reserved__/bad.js';`,
        baseUrl: 'https://doc.test/',
      });
      docErrEng.registerDocumentModule({
        code: `export const ok = 1;`,
        baseUrl: 'https://doc.test/',
      });
      await docErrEng.importDocumentModules().catch(() => undefined);
      docErrEng.dispose();

      // preloadModule consumed by import() before caller aborts signal -> hits L526 false branch
      let releaseSlowFetch: ((r: Response) => void) | undefined;
      const consumedPreloadEng = new h.shared.EsmSandboxEngine({
        appName: 'preload-consumed',
        instanceId: 3113,
        entryUrl: 'https://preload.test/',
        fetch: () =>
          new Promise<Response>((resolve) => {
            releaseSlowFetch = resolve;
          }),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      const consumedCtrl = new AbortController();
      consumedPreloadEng.preloadModule('https://preload.test/slow.js', undefined, consumedCtrl.signal);
      // import() consumes & deletes the preloadedSources entry synchronously inside fetchModuleSource
      const slowImportPromise = consumedPreloadEng.import('https://preload.test/slow.js').catch(() => undefined);
      await Promise.resolve();
      await Promise.resolve();
      consumedCtrl.abort('too-late');
      releaseSlowFetch?.(new Response('export const s = 1;', { status: 200 }));
      await slowImportPromise;
      consumedPreloadEng.dispose();

      let probeDispEng: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      probeDispEng = new h.shared.EsmSandboxEngine({
        appName: 'probe-disp',
        instanceId: 312,
        entryUrl: 'https://probe.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({ window }),
        globalsBaseSet: ['window'],
        modules: {
          'https://probe.test/c.js': { source: 'const window = 1; export const x = window;' },
        },
        moduleImporter: async () => {
          // dispose() clears createdModuleUrls, so finally's `createdModuleUrls.delete(probeUrl)` returns false (L1076)
          probeDispEng!.dispose();
          throw new Error('disposed-during-probe');
        },
      });
      const probeDispCode = await probeDispEng.import('https://probe.test/c.js').then(
        () => 'unexpected-resolve',
        (e: unknown) => (e as { code?: string }).code ?? String(e),
      );

      // 9. trackLiveBinding edges: disposed (L723), no subscribeGlobalSets (L730), throwing subscribeGlobalSets (L739-742),
      //    re-entrant throwing subscribeGlobalSets (alreadyTracked === true -> L739 false),
      //    disposed inside subscribeGlobalSets -> finalizeGlobalSetSubscription calls unsubscribe() (L750-751)
      let subUnsubCalled = 0;
      let throwSubscribe = true;
      let reenterOnce = true;
      let disposeInSubscribe = false;
      let trackEng: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      type RawInstance = {
        track: (fn: () => void) => void;
        dynamicImport: (credKey: string, spec: unknown, ...args: unknown[]) => Promise<unknown>;
      };
      const getInst = (e: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']>): RawInstance =>
        (globalThis as unknown as Record<string, (token: string) => RawInstance>)[e.instanceHandle.accessorKey](
          e.instanceHandle.token,
        );
      const dummyRefresh = () => undefined;
      trackEng = new h.shared.EsmSandboxEngine({
        appName: 'track-edge',
        instanceId: 313,
        entryUrl: 'https://track.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        subscribeGlobalSets: () => {
          if (reenterOnce) {
            reenterOnce = false;
            // Re-enter track with same dummyRefresh while alreadyTracked is true -> inner catch skips delete (L739 false)
            getInst(trackEng!).track(dummyRefresh);
          }
          if (throwSubscribe) throw new Error('subscribe boom');
          if (disposeInSubscribe) trackEng!.dispose();
          return () => {
            subUnsubCalled++;
          };
        },
      });

      const trackInst = getInst(trackEng);
      // Throwing subscribeGlobalSets removes refresh (L739-742) and re-entrant call hits alreadyTracked === true
      let subThrew = false;
      try {
        trackInst.track(dummyRefresh);
      } catch {
        subThrew = true;
      }
      // Now dispose inside subscribeGlobalSets -> finalizeGlobalSetSubscription calls unsubscribe() (L750-751)
      throwSubscribe = false;
      disposeInSubscribe = true;
      trackInst.track(dummyRefresh);
      // Calling track after disposed -> early return (L723)
      trackInst.track(dummyRefresh);

      // track() on engine without subscribeGlobalSets (L730)
      const noSubEng = new h.shared.EsmSandboxEngine({
        appName: 'no-sub',
        instanceId: 314,
        entryUrl: 'https://track.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      getInst(noSubEng).track(() => undefined);

      // dynamicImport edge cases: unknown credentialsKey (L1380-1384) and no trailing baseUrl string (L1387)
      let missingCtxCode = '';
      try {
        await getInst(noSubEng).dynamicImport('bogus-cred-key', './x.js');
      } catch (e) {
        missingCtxCode = (e as { code?: string }).code ?? '';
      }
      // Base-less dynamicImport (args empty -> falls back to entryBaseUrl)
      const noSubEng2 = new h.shared.EsmSandboxEngine({
        appName: 'no-sub-2',
        instanceId: 315,
        entryUrl: 'https://track.test/base/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        modules: { 'https://track.test/base/m.js': { source: 'export const ok = 99;' } },
      });
      const baseLessRes = (await getInst(noSubEng2).dynamicImport('same-origin', './m.js')) as { ok?: number };
      noSubEng.dispose();
      noSubEng2.dispose();

      // 10. track(moduleUrl) when disposed during createModuleUrl (L614-616)
      let revokedInTrack = '';
      let createUrlCount = 0;
      let trackDispEng: InstanceType<CoverageHarness['shared']['EsmSandboxEngine']> | undefined;
      trackDispEng = new h.shared.EsmSandboxEngine({
        appName: 'track-disp',
        instanceId: 316,
        entryUrl: 'https://track.test/',
        fetch: window.fetch.bind(window),
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        modules: { 'https://track.test/a.js': { source: 'export const a = 1;' } },
        createModuleUrl: (code) => {
          createUrlCount++;
          const u = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
          // First call is runtime module in constructor; 2nd call is a.js -> dispose before returning
          if (createUrlCount === 2) {
            trackDispEng!.dispose();
          }
          return u;
        },
        revokeModuleUrl: (u) => {
          revokedInTrack = u;
          URL.revokeObjectURL(u);
        },
      });
      let trackDispCode = '';
      try {
        await trackDispEng.load('https://track.test/a.js');
      } catch (e) {
        trackDispCode = (e as { code?: string }).code ?? '';
      }

      evalEng.dispose();

      return {
        emptyRes,
        sealedCode,
        hookLog,
        lifeResult,
        lastV: lastNs?.v,
        capRejectCode,
        expOnLoadCalled,
        expErrMsg,
        evalEvents,
        docDisp1Code,
        docDisp2Code,
        probeDispCode,
        collideRes: collideNs.res,
        subThrew,
        subUnsubCalled,
        missingCtxCode,
        baseLessOk: baseLessRes.ok,
        trackDispCode,
        revokedNonEmpty: revokedInTrack.startsWith('blob:'),
      };
    });

    expect(result).toEqual({
      emptyRes: undefined,
      sealedCode: 'module-registration-sealed',
      hookLog: ['cap-err', 'link-err', 'rt-load', 'life-load'],
      lifeResult: 'mounted',
      lastV: 'last',
      capRejectCode: 'esm-capability-check-failed',
      expOnLoadCalled: true,
      expErrMsg: 'explicit-entry-boom',
      evalEvents: ['syntax-onError', 'rt-onLoad'],
      docDisp1Code: 'compartment-disposed',
      docDisp2Code: 'compartment-disposed',
      probeDispCode: 'compartment-disposed',
      collideRes: 'local-winobjectstring',
      subThrew: true,
      subUnsubCalled: 1,
      missingCtxCode: 'module-context-missing',
      baseLessOk: 99,
      trackDispCode: 'compartment-disposed',
      revokedNonEmpty: true,
    });
  });

  test('covers source-map atob/btoa fallback and capability.ts probe failure, CSP, and timeout paths', async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      await h.shared.prepareEsmLexer();

      // 1. source-map.ts atob/btoa fallback with >32KB UTF-8 inline source map
      type U8Ctor = Uint8ArrayConstructor & { fromBase64?: (input: string) => Uint8Array };
      type U8Proto = Uint8Array & { toBase64?: () => string };
      const origFromBase64 = (Uint8Array as U8Ctor).fromBase64;
      const origToBase64 = (Uint8Array.prototype as U8Proto).toBase64;
      let fallbackOk = false;
      try {
        delete (Uint8Array as U8Ctor).fromBase64;
        delete (Uint8Array.prototype as U8Proto).toBase64;
        const largeUtf8 = `// 中文注释\n${'const a = 1;\n'.repeat(3000)}`;
        const rawMap = JSON.stringify({
          version: 3,
          sources: ['./big.ts'],
          mappings: 'AAAA',
          sourcesContent: [largeUtf8],
        });
        const bytes = new TextEncoder().encode(rawMap);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
        }
        const rewritten = h.shared.rewriteModule({
          url: 'https://edge.test/big.js',
          instanceKey: '__qk_fallback__',
          globalsBaseSet: new Set(['window']),
          resolveSpecifier: (s, r) => new URL(s, r).href,
          source: `export { x } from './dep.js';\nexport const y = window;\n//# sourceMappingURL=data:application/json;base64,${btoa(bin)}`,
        });
        fallbackOk = rewritten.code.includes('sourceMappingURL=data:application/json;base64,');
      } finally {
        if (origFromBase64 !== undefined) (Uint8Array as U8Ctor).fromBase64 = origFromBase64;
        if (origToBase64 !== undefined) (Uint8Array.prototype as U8Proto).toBase64 = origToBase64;
      }

      // Helper: trigger a fresh probeEsmSupport() by using a unique cspNonce on a self-loop module
      const runCapabilityProbe = async (cspNonce: string): Promise<string> => {
        const eng = new h.shared.EsmSandboxEngine({
          appName: `cap-${cspNonce}`,
          instanceId: 400,
          entryUrl: 'https://cap.test/',
          fetch: window.fetch.bind(window),
          getGlobalsView: () => ({}),
          globalsBaseSet: [],
          cspNonce,
          modules: {
            'https://cap.test/self.js': {
              source: `import './self.js'; export const ok = 1;`,
            },
          },
        });
        try {
          await eng.load('https://cap.test/self.js');
          return 'ok';
        } catch (e) {
          return (e as { code?: string }).code ?? String(e);
        } finally {
          eng.dispose();
        }
      };

      const origCreateElement = document.createElement.bind(document);
      const origDocAppend = document.documentElement.appendChild.bind(document.documentElement);

      // 2a. Outer catch: documentElement.appendChild throws (capability.ts L133)
      document.documentElement.appendChild = ((node: Node) => {
        if (node instanceof HTMLIFrameElement && node.dataset.qiankun === 'esm-capability') {
          throw new Error('outer append failed');
        }
        return origDocAppend(node);
      }) as typeof document.documentElement.appendChild;
      const outerErrCode = await runCapabilityProbe('nonce-outer-throw');
      document.documentElement.appendChild = origDocAppend;

      // 2b. Inaccessible iframe: contentDocument === null (capability.ts L84-87)
      document.createElement = ((tag: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tag, options);
        if (tag.toLowerCase() === 'iframe') {
          Object.defineProperty(el, 'contentDocument', { get: () => null, configurable: true });
        }
        return el;
      }) as typeof document.createElement;
      const inaccessibleCode = await runCapabilityProbe('nonce-inaccessible');
      document.createElement = origCreateElement;

      // 2c. Inner run() catch: probeHead.appendChild throws (capability.ts L127)
      document.documentElement.appendChild = ((node: Node) => {
        const res = origDocAppend(node);
        if (node instanceof HTMLIFrameElement && node.dataset.qiankun === 'esm-capability') {
          const head = node.contentDocument!.head;
          head.appendChild = () => {
            throw new Error('inner head append failed');
          };
        }
        return res;
      }) as typeof document.documentElement.appendChild;
      const innerErrCode = await runCapabilityProbe('nonce-inner-throw');
      document.documentElement.appendChild = origDocAppend;

      // 2d. frame.onerror fires before probe finishes (capability.ts L77)
      document.documentElement.appendChild = ((node: Node) => {
        const res = origDocAppend(node);
        if (node instanceof HTMLIFrameElement && node.dataset.qiankun === 'esm-capability') {
          const head = node.contentDocument!.head;
          // Hold script execution so frame.onerror settles first
          head.appendChild = (<T extends Node>(child: T) => child) as typeof head.appendChild;
          queueMicrotask(() => {
            node.onerror?.(new Event('error'));
          });
        }
        return res;
      }) as typeof document.documentElement.appendChild;
      const frameErrCode = await runCapabilityProbe('nonce-frame-error');
      document.documentElement.appendChild = origDocAppend;

      // 2e. CSP report-only + enforced non-script-src violations (ignored) + enforced script-src violation (fails)
      //     + late frame.onerror and script.onload after settled (capability.ts L47, L106)
      document.documentElement.appendChild = ((node: Node) => {
        const res = origDocAppend(node);
        if (node instanceof HTMLIFrameElement && node.dataset.qiankun === 'esm-capability') {
          const checkDoc = node.contentDocument!;
          const head = checkDoc.head;
          head.appendChild = (<T extends Node>(child: T) => {
            if (child.nodeName === 'SCRIPT' && (child as unknown as HTMLScriptElement).type === 'module') {
              const scriptEl = child as unknown as HTMLScriptElement;
              const savedOnload = scriptEl.onload;
              const savedFrameOnerror = node.onerror;
              queueMicrotask(() => {
                // Report-only violation -> ignored (disposition !== 'enforce')
                const reportEvt = new Event('securitypolicyviolation') as SecurityPolicyViolationEvent;
                Object.defineProperty(reportEvt, 'disposition', { value: 'report' });
                Object.defineProperty(reportEvt, 'effectiveDirective', { value: 'script-src-elem' });
                checkDoc.dispatchEvent(reportEvt);
                // Enforced non-script-src violation -> ignored (!effectiveDirective.startsWith('script-src'))
                const styleEvt = new Event('securitypolicyviolation') as SecurityPolicyViolationEvent;
                Object.defineProperty(styleEvt, 'disposition', { value: 'enforce' });
                Object.defineProperty(styleEvt, 'effectiveDirective', { value: 'style-src' });
                checkDoc.dispatchEvent(styleEvt);
                // Enforced script-src violation -> settles with esm-capability-check-failed
                const enforcedEvt = new Event('securitypolicyviolation') as SecurityPolicyViolationEvent;
                Object.defineProperty(enforcedEvt, 'disposition', { value: 'enforce' });
                Object.defineProperty(enforcedEvt, 'effectiveDirective', { value: 'script-src-elem' });
                checkDoc.dispatchEvent(enforcedEvt);
                // Late invocations after settle hit settled guards in finish() and script.onload
                savedFrameOnerror?.call(node, new Event('error'));
                savedOnload?.call(scriptEl, new Event('load'));
              });
            }
            return child;
          }) as typeof head.appendChild;
        }
        return res;
      }) as typeof document.documentElement.appendChild;
      const cspCode = await runCapabilityProbe('nonce-csp-violation');
      document.documentElement.appendChild = origDocAppend;

      // 2g. Concurrent diamond graph hits collectGraph entry deduplication (engine.ts L1014)
      let releaseSharedFetch!: () => void;
      const sharedFetchGate = new Promise<void>((r) => {
        releaseSharedFetch = r;
      });
      const aFetched = new h.shared.Deferred<void>();
      const bFetched = new h.shared.Deferred<void>();
      const sharedEntered = new h.shared.Deferred<void>();
      let sharedFetchCalls = 0;
      const diamondFetch: typeof window.fetch = async (input) => {
        const u = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (u === 'https://diamond-dedup.test/entry.js') {
          return new Response(`import { a } from './a.js'; import { b } from './b.js'; export const sum = a + b;`, {
            status: 200,
            headers: { 'content-type': 'text/javascript' },
          });
        }
        if (u === 'https://diamond-dedup.test/a.js') {
          aFetched.resolve();
          return new Response(`import { s } from './shared.js'; export const a = s + 1;`, {
            status: 200,
            headers: { 'content-type': 'text/javascript' },
          });
        }
        if (u === 'https://diamond-dedup.test/b.js') {
          bFetched.resolve();
          return new Response(`import { s } from './shared.js'; export const b = s + 2;`, {
            status: 200,
            headers: { 'content-type': 'text/javascript' },
          });
        }
        if (u === 'https://diamond-dedup.test/shared.js') {
          sharedFetchCalls += 1;
          sharedEntered.resolve();
          await sharedFetchGate;
          return new Response(`export const s = 10;`, {
            status: 200,
            headers: { 'content-type': 'text/javascript' },
          });
        }
        return window.fetch(input);
      };
      const diamondEng = new h.shared.EsmSandboxEngine({
        appName: 'diamond-dedup',
        instanceId: 401,
        entryUrl: 'https://diamond-dedup.test/',
        fetch: diamondFetch,
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
      });
      const diamondLoad = diamondEng.import('https://diamond-dedup.test/entry.js');
      // Wait explicitly until both branches (a.js & b.js) have been fetched and shared.js has entered the gate
      await Promise.all([aFetched.promise, bFetched.promise, sharedEntered.promise]);
      releaseSharedFetch();
      const diamondMod = (await diamondLoad) as unknown as { sum: number };
      const diamondSum = diamondMod.sum;
      diamondEng.dispose();

      // 2f. Start a hung probe for 5s timeout (fast-forwarded from Playwright clock below)
      let markTimeoutProbeStarted!: () => void;
      const timeoutProbeStarted = new Promise<void>((r) => {
        markTimeoutProbeStarted = r;
      });
      document.documentElement.appendChild = ((node: Node) => {
        const res = origDocAppend(node);
        if (node instanceof HTMLIFrameElement && node.dataset.qiankun === 'esm-capability') {
          const head = node.contentDocument!.head;
          head.appendChild = (<T extends Node>(child: T) => child) as typeof head.appendChild;
          document.documentElement.appendChild = origDocAppend;
          markTimeoutProbeStarted();
        }
        return res;
      }) as typeof document.documentElement.appendChild;
      (window as unknown as { __timeoutProbePromise?: Promise<string> }).__timeoutProbePromise =
        runCapabilityProbe('nonce-timeout');
      await timeoutProbeStarted;

      return {
        fallbackOk,
        outerErrCode,
        inaccessibleCode,
        innerErrCode,
        frameErrCode,
        cspCode,
        diamondSum,
        sharedFetchCalls,
      };
    });

    await page.clock.fastForward(5000);
    const timeoutCode = await page.evaluate(async () => {
      const p = (window as unknown as { __timeoutProbePromise?: Promise<string> }).__timeoutProbePromise!;
      delete (window as unknown as { __timeoutProbePromise?: Promise<string> }).__timeoutProbePromise;
      return p;
    });

    expect({ ...result, timeoutCode }).toEqual({
      fallbackOk: true,
      outerErrCode: 'esm-capability-check-failed',
      inaccessibleCode: 'esm-capability-check-failed',
      innerErrCode: 'esm-capability-check-failed',
      frameErrCode: 'esm-capability-check-failed',
      cspCode: 'esm-capability-check-failed',
      diamondSum: 23,
      sharedFetchCalls: 1,
      timeoutCode: 'esm-capability-check-failed',
    });
  });
});
