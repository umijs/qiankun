import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { latestChangesetBaseline, listCommits } from './commit-utils.mjs';

function withTempRepo(t, run) {
  const dir = mkdtempSync(join(tmpdir(), 'qiankun-commit-utils-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runGit = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  runGit('init');
  const commit = (message) => {
    runGit('commit', '--allow-empty', '-m', message);
    return runGit('rev-parse', 'HEAD');
  };

  return run({ dir, runGit, commit });
}

test('advances baseline to the version commit before the new release tag exists', (t) =>
  withTempRepo(t, ({ dir, runGit, commit }) => {
    commit('chore: update versions (rc) (#3152)');
    runGit('tag', 'v3.0.0-rc.22');
    commit('feat(qiankun): ship stable feature');

    assert.equal(latestChangesetBaseline(dir), 'v3.0.0-rc.22');
    assert.equal(listCommits(latestChangesetBaseline(dir), { cwd: dir }).length, 1);

    // Merging the stable Version PR deletes .changeset/*.md before publish creates v3.0.0.
    const versionSha = commit('chore: update versions (#3207)');
    assert.equal(latestChangesetBaseline(dir), versionSha);
    assert.deepEqual(listCommits(latestChangesetBaseline(dir), { cwd: dir }), []);

    // A follow-up commit after the version commit only scans that new commit.
    commit('fix(qiankun): post-release hotfix');
    const commits = listCommits(latestChangesetBaseline(dir), { cwd: dir });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].subject, 'fix(qiankun): post-release hotfix');
  }));

test('uses a newer v* release tag when it is ahead of the last version commit', (t) =>
  withTempRepo(t, ({ dir, runGit, commit }) => {
    commit('chore: update versions (#3207)');
    commit('fix(qiankun): manual patch');
    runGit('tag', 'v3.0.1');
    commit('feat(qiankun): next feature');

    assert.equal(latestChangesetBaseline(dir), 'v3.0.1');
    const commits = listCommits(latestChangesetBaseline(dir), { cwd: dir });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].subject, 'feat(qiankun): next feature');
  }));
