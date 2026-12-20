'use strict';

/**
 * Custom Changesets changelog generator.
 *
 * `@changesets/changelog-git` emits one `- Updated dependencies [sha]` line per
 * upstream changeset. Because CI generates `.changeset/auto-<sha>.md` right
 * before `changeset version`, those files are uncommitted (`commit` is unset),
 * which turns N upstream changes into N duplicate `- Updated dependencies`
 * lines in every downstream package's CHANGELOG.md and the Version Packages PR.
 *
 * This module keeps the standard `getReleaseLine` output and collapses internal
 * dependency updates into a single sorted line that stays compatible with
 * `scripts/generate-release-notes.mjs` filtering.
 */

async function getReleaseLine(changeset) {
  const [firstLine, ...futureLines] = changeset.summary.split('\n').map((line) => line.trimEnd());
  let returnVal = `- ${changeset.commit ? `${changeset.commit.slice(0, 7)}: ` : ''}${firstLine}`;

  if (futureLines.length > 0) {
    returnVal += `\n${futureLines.map((line) => `  ${line}`).join('\n')}`;
  }

  return returnVal;
}

async function getDependencyReleaseLine(_changesets, dependenciesUpdated) {
  if (dependenciesUpdated.length === 0) return '';

  const updatedDeps = [...dependenciesUpdated]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((dep) => `${dep.name}@${dep.newVersion}`);

  return `- Updated dependencies: ${updatedDeps.join(', ')}`;
}

module.exports = {
  getReleaseLine,
  getDependencyReleaseLine,
};
