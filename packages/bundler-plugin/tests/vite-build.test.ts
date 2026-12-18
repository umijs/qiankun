// @vitest-environment node
import { load } from 'cheerio';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type InlineConfig, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';
import { qiankun } from '../src/vite';

interface BuiltEntry {
  chunk: Rolldown.OutputChunk;
  html: string;
  warnings: string[];
}

function getBundleOutput(result: Awaited<ReturnType<typeof build>>): Array<Rolldown.OutputBundle[string]> {
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!('output' in bundle)) {
    throw new Error('Expected a production build');
  }
  return bundle.output;
}

function resolveMarkedEntryChunk(
  output: Array<Rolldown.OutputBundle[string]>,
  htmlFileName = 'index.html',
): {
  chunk: Rolldown.OutputChunk;
  html: string;
} {
  const htmlAsset = output.find((item) => item.type === 'asset' && item.fileName === htmlFileName);
  if (htmlAsset?.type !== 'asset' || typeof htmlAsset.source !== 'string') {
    throw new Error(`Expected built HTML asset ${htmlFileName}`);
  }

  const $ = load(htmlAsset.source);
  const entryScripts = $('script[type="module"][entry]');
  expect(entryScripts).toHaveLength(1);

  const src = entryScripts.attr('src');
  if (!src) {
    throw new Error('Expected entry script to have a src attribute');
  }
  const normalizedSrc = src.split(/[?#]/)[0].replace(/^\//, '');
  const chunk = output.find((item) => item.type === 'chunk' && item.fileName === normalizedSrc);
  if (chunk?.type !== 'chunk') {
    throw new Error(`Expected entry chunk matching ${normalizedSrc}`);
  }
  return { chunk, html: htmlAsset.source };
}

async function buildTempApp(
  files: Record<string, string>,
  extraBuild: InlineConfig['build'] = {},
): Promise<BuiltEntry> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'qiankun-vite-'));
  const warnings: string[] = [];

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      writeFileSync(join(root, relativePath), content);
    }

    const result = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [qiankun()],
      build: {
        write: false,
        ...extraBuild,
        rolldownOptions: {
          ...extraBuild.rolldownOptions,
          onwarn(warning) {
            warnings.push(`${warning.code ?? 'WARN'}: ${warning.message}`);
          },
        },
      },
    });

    const output = getBundleOutput(result);
    const { chunk, html } = resolveMarkedEntryChunk(output);
    return { chunk, html, warnings };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function importChunk(code: string): Promise<Record<string, unknown>> {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return (await import(dataUrl)) as Record<string, unknown>;
}

describe('qiankun vite plugin production build', () => {
  it('keeps named lifecycle exports on the entry-marked HTML chunk', async () => {
    const result = await build({
      root: fileURLToPath(new URL('./fixtures/vite', import.meta.url)),
      configFile: false,
      logLevel: 'silent',
      plugins: [qiankun()],
      build: { write: false },
    });

    const { chunk } = resolveMarkedEntryChunk(getBundleOutput(result));
    expect(chunk.exports).toEqual(expect.arrayContaining(['bootstrap', 'mount', 'unmount']));
  });

  it('preserves default-exported lifecycle objects (export default { bootstrap, mount, unmount })', async () => {
    const { chunk, warnings } = await buildTempApp(
      {
        'index.html': '<!doctype html><html><body><script type="module" src="./main.js"></script></body></html>',
        'main.js':
          'export default { async bootstrap() { return "b"; }, async mount() { return "m"; }, async unmount() { return "u"; } };',
      },
      { modulePreload: false },
    );

    expect(warnings).toEqual([]);
    expect(chunk.exports).toContain('default');

    const ns = await importChunk(chunk.code);
    const lifecycles = ns.default as {
      bootstrap: () => Promise<string>;
      mount: () => Promise<string>;
      unmount: () => Promise<string>;
    };
    expect(await lifecycles.bootstrap()).toBe('b');
    expect(await lifecycles.mount()).toBe('m');
    expect(await lifecycles.unmount()).toBe('u');
  });

  it('ignores stylesheets, inline styles, and modulepreload polyfill while keeping lifecycles', async () => {
    const { chunk, html, warnings } = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="./app.css" />
    <style>body { color: red; }</style>
  </head>
  <body style="margin: 0">
    <script type="module" src="./main.js"></script>
  </body>
</html>`,
        'app.css': '.title { color: blue; }',
        'main.js':
          'export async function bootstrap() {} export async function mount() {} export async function unmount() {}',
      },
      { modulePreload: { polyfill: true } },
    );

    expect(warnings).toEqual([]);
    expect(chunk.exports).toEqual(expect.arrayContaining(['bootstrap', 'mount', 'unmount']));
    expect(html).toContain('rel="stylesheet"');
  });

  it('selects the first complete lifecycle module across multiple module scripts without conflicts or thenable hijacking', async () => {
    const { chunk, warnings } = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <body>
    <script type="module" src="./main.js"></script>
    <script type="module" src="./helper.js"></script>
  </body>
</html>`,
        'main.js': `
export async function bootstrap() { return 'main-b'; }
export async function mount() { return 'main-m'; }
export async function unmount() { return 'main-u'; }
export async function update() { return 'main-up'; }
`,
        'helper.js': `
export function mount() { return 'helper-m'; }
export function then(resolve) { resolve('hijacked'); }
`,
      },
      { modulePreload: false },
    );

    expect(warnings).toEqual([]);
    expect(chunk.exports).toEqual(['default']);

    const ns = await importChunk(chunk.code);
    const lifecycles = ns.default as {
      bootstrap: () => Promise<string>;
      mount: () => Promise<string>;
      unmount: () => Promise<string>;
      update: () => Promise<string>;
    };
    expect(await lifecycles.bootstrap()).toBe('main-b');
    expect(await lifecycles.mount()).toBe('main-m');
    expect(await lifecycles.unmount()).toBe('main-u');
    expect(await lifecycles.update()).toBe('main-up');
  });

  it('prevents a later helper default export from shadowing an earlier default-exported lifecycle module', async () => {
    const { chunk, warnings } = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <body>
    <script type="module" src="./main.js"></script>
    <script type="module" src="./tracker.js"></script>
  </body>
</html>`,
        'main.js':
          'export default { async bootstrap() { return "b"; }, async mount() { return "m"; }, async unmount() { return "u"; } };',
        'tracker.js': 'export default function track() { return "tracked"; }',
      },
      { modulePreload: false },
    );

    expect(warnings).toEqual([]);
    const ns = await importChunk(chunk.code);
    const lifecycles = ns.default as { mount: () => Promise<string> };
    expect(await lifecycles.mount()).toBe('m');
  });

  it('picks a valid lifecycle entry that appears after a non-lifecycle helper script and respects document order', async () => {
    const helperFirst = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <body>
    <script type="module" src="./helper.js"></script>
    <script type="module" src="./main.js"></script>
  </body>
</html>`,
        'helper.js': 'export default function init() { return "init"; } export function mount() { return "helper"; }',
        'main.js':
          'export async function bootstrap() {} export async function mount() { return "main"; } export async function unmount() {}',
      },
      { modulePreload: false },
    );

    expect(helperFirst.warnings).toEqual([]);
    const helperFirstNs = await importChunk(helperFirst.chunk.code);
    expect(await (helperFirstNs.default as { mount: () => Promise<string> }).mount()).toBe('main');

    const files = {
      'first.js':
        'export async function bootstrap() {} export async function mount() { return "first"; } export async function unmount() {}',
      'second.js': 'export default { async bootstrap() {}, async mount() { return "second"; }, async unmount() {} };',
    };

    const firstWins = await buildTempApp(
      {
        ...files,
        'index.html':
          '<!doctype html><html><body><script type="module" src="./first.js"></script><script type="module" src="./second.js"></script></body></html>',
      },
      { modulePreload: false },
    );
    const secondWins = await buildTempApp(
      {
        ...files,
        'index.html':
          '<!doctype html><html><body><script type="module" src="./second.js"></script><script type="module" src="./first.js"></script></body></html>',
      },
      { modulePreload: false },
    );

    expect(firstWins.warnings).toEqual([]);
    expect(secondWins.warnings).toEqual([]);
    const firstNs = await importChunk(firstWins.chunk.code);
    const secondNs = await importChunk(secondWins.chunk.code);
    expect(await (firstNs.default as { mount: () => Promise<string> }).mount()).toBe('first');
    expect(await (secondNs.default as { mount: () => Promise<string> }).mount()).toBe('second');
  });

  it('does not fabricate a lifecycle object from exports scattered across separate scripts', async () => {
    const { chunk, warnings } = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <body>
    <script type="module" src="./a.js"></script>
    <script type="module" src="./b.js"></script>
    <script type="module" src="./c.js"></script>
  </body>
</html>`,
        'a.js': 'export async function bootstrap() {}',
        'b.js': 'export async function mount() {}',
        'c.js': 'export async function unmount() {}',
      },
      { modulePreload: false },
    );

    expect(warnings).toEqual([]);
    const ns = await importChunk(chunk.code);
    expect(ns.default).toBeUndefined();
  });

  it('skips external module scripts without failing or breaking the bundled entry exports', async () => {
    const { chunk, warnings } = await buildTempApp(
      {
        'index.html': `<!doctype html>
<html>
  <body>
    <script type="module" src="/external-dep.js"></script>
    <script type="module" src="./main.js"></script>
  </body>
</html>`,
        'main.js':
          'export async function bootstrap() {} export async function mount() {} export async function unmount() {}',
      },
      {
        rolldownOptions: {
          external: ['/external-dep.js'],
        },
      },
    );

    expect(warnings).toEqual([]);
    expect(chunk.exports).toEqual(expect.arrayContaining(['bootstrap', 'mount', 'unmount']));
  });

  it('does not override preserveEntrySignatures for non-HTML entry builds', async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'qiankun-vite-non-html-'));
    try {
      writeFileSync(join(root, 'worker.js'), 'export const unusedExport = 42; self.onmessage = () => {};');
      const result = await build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [qiankun()],
        build: {
          write: false,
          rolldownOptions: {
            input: join(root, 'worker.js'),
          },
        },
      });

      const output = getBundleOutput(result);
      const entry = output.find((item) => item.type === 'chunk' && item.isEntry);
      if (entry?.type !== 'chunk') {
        throw new Error('Expected a non-HTML entry chunk');
      }
      expect(entry.exports).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
