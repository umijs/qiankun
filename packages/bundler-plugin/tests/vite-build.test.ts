// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { qiankun } from '../src/vite';

it('keeps the lifecycle exports on the built HTML entry chunk', async () => {
  const result = await build({
    root: fileURLToPath(new URL('./fixtures/vite', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    plugins: [qiankun()],
    build: { write: false },
  });

  const bundle = Array.isArray(result) ? result[0] : result;
  if (!('output' in bundle)) throw new Error('Expected a production build');
  const { output } = bundle;
  const entry = output.find((item) => item.type === 'chunk' && item.isEntry);
  expect(entry?.type === 'chunk' && entry.exports).toEqual(expect.arrayContaining(['bootstrap', 'mount', 'unmount']));
});
