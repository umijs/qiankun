import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const changelogFunctions = require('./changeset-changelog.cjs');

test('collapses multiple upstream changesets into one sorted dependency line', async () => {
  const deps = [
    { name: '@qiankunjs/shared', newVersion: '1.1.0' },
    { name: '@qiankunjs/loader', newVersion: '1.0.1' },
    { name: '@qiankunjs/sandbox', newVersion: '1.1.0' },
  ];
  const originalOrder = deps.map((d) => d.name);

  const line = await changelogFunctions.getDependencyReleaseLine(
    [
      { id: 'auto-1111111', summary: 'change 1', releases: [] },
      { id: 'auto-2222222', summary: 'change 2', releases: [] },
      { id: 'auto-3333333', summary: 'change 3', releases: [] },
      { id: 'auto-4444444', summary: 'change 4', releases: [] },
    ],
    deps,
  );

  assert.equal(
    line,
    '- Updated dependencies: @qiankunjs/loader@1.0.1, @qiankunjs/sandbox@1.1.0, @qiankunjs/shared@1.1.0',
  );
  assert.deepEqual(
    deps.map((d) => d.name),
    originalOrder,
  );
});

test('returns empty string when no dependencies were updated', async () => {
  const line = await changelogFunctions.getDependencyReleaseLine(
    [{ id: 'auto-1111111', summary: 'change 1', releases: [] }],
    [],
  );

  assert.equal(line, '');
});

test('formats release lines with and without commit hashes and multiline summaries', async () => {
  assert.equal(
    await changelogFunctions.getReleaseLine({
      summary: 'perf(sandbox): optimize hot paths (#3244)',
    }),
    '- perf(sandbox): optimize hot paths (#3244)',
  );

  assert.equal(
    await changelogFunctions.getReleaseLine({
      commit: '1c5458c99999',
      summary: 'fix(qiankun): preserve teardown   \nkeep details\n  nested bullet  ',
    }),
    '- 1c5458c: fix(qiankun): preserve teardown\n  keep details\n    nested bullet',
  );
});

test('changesets CLI resolves config.json changelog path and writes collapsed dependency lines', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qiankun-changeset-changelog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, '.changeset'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'packages/shared'), { recursive: true });
  mkdirSync(join(dir, 'packages/sandbox'), { recursive: true });

  const config = JSON.parse(readFileSync(join(ROOT, '.changeset/config.json'), 'utf8'));
  config.commit = false;
  writeFileSync(join(dir, '.changeset/config.json'), `${JSON.stringify(config, null, 2)}\n`);
  copyFileSync(join(ROOT, 'scripts/changeset-changelog.cjs'), join(dir, 'scripts/changeset-changelog.cjs'));

  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture-root', private: true }, null, 2)}\n`);
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  writeFileSync(
    join(dir, 'packages/shared/package.json'),
    `${JSON.stringify({ name: '@qiankunjs/shared', version: '1.0.0' }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, 'packages/sandbox/package.json'),
    `${JSON.stringify(
      {
        name: '@qiankunjs/sandbox',
        version: '1.0.0',
        dependencies: { '@qiankunjs/shared': 'workspace:^' },
      },
      null,
      2,
    )}\n`,
  );

  const runGit = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  runGit('init');
  runGit('add', '.');
  runGit('commit', '-m', 'chore: init');

  // Uncommitted auto-generated changesets (matching CI behavior)
  writeFileSync(
    join(dir, '.changeset/auto-1111111.md'),
    '---\n"@qiankunjs/shared": minor\n---\n\nfeat(shared): first change (#1)\n',
  );
  writeFileSync(
    join(dir, '.changeset/auto-2222222.md'),
    '---\n"@qiankunjs/shared": patch\n---\n\nperf(shared): second change (#2)\n',
  );
  writeFileSync(
    join(dir, '.changeset/auto-3333333.md'),
    '---\n"@qiankunjs/sandbox": patch\n---\n\nperf(sandbox): hot path (#3)\n',
  );

  const changesetBin = join(ROOT, 'node_modules/.bin/changeset');
  execFileSync(changesetBin, ['version'], { cwd: dir, encoding: 'utf8' });

  const sandboxChangelog = readFileSync(join(dir, 'packages/sandbox/CHANGELOG.md'), 'utf8');
  assert.equal(
    sandboxChangelog.trim(),
    `# @qiankunjs/sandbox

## 1.0.1

### Patch Changes

- perf(sandbox): hot path (#3)
- Updated dependencies: @qiankunjs/shared@1.1.0`,
  );
});
