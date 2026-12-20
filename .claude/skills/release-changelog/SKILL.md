---
name: release-changelog
description: Polish a published qiankun GitHub Release's aggregated notes into a bilingual (Chinese then English) write-up with an agent. Use after a release goes out — turning the mechanically-aggregated, per-package release notes into a clean, human-readable, Chinese + English write-up (highlights, de-duped cross-package lines, clearer wording) via `gh release edit`. Triggers include "polish the release notes", "clean up the GitHub release", "improve the changelog for the latest release".
---

# Release changelog

Qiankun releases are commit-driven: CI auto-derives changesets from Conventional Commits, changesets writes each sub-package's own `CHANGELOG.md` (so npm shows a per-package changelog), and on publish `scripts/generate-release-notes.mjs` aggregates those into **one GitHub Release** per version.

That aggregated Release is **mechanical** (raw per-package changelog lines). This skill polishes it into a human-readable, **bilingual** write-up — a Chinese version on top, an English version below — after the fact, directly on the GitHub Release, without touching any committed changelog. Read `.changeset/README.md` for the surrounding flow.

## When to run

After a release has been published (the "Version Packages" PR was merged and CI created the GitHub Release). Typically: "polish the latest release notes".

## Steps

1. **Find the release to polish** (default: the most recent one):

   ```bash
   gh release list --limit 5
   gh release view <tag> --json tagName,name,body
   ```

   Confirm the target tag with the user if it's not obviously the latest.

2. **Read the mechanical notes** from the release `body`. This is the raw material — the aggregated per-package changelog. Do not invent anything not present in it (cross-check against `git log <prev-tag>..<tag>` and `gh pr view <pr> --json author` only to understand changes and look up exact GitHub `@username` logins, not to add unlisted changes).

3. **Polish** the notes, keeping the per-package structure so consumers still see each sub-package and its version. Polishing means:
   - Lead with a short **Highlights** list (2–5 bullets) when the release has notable user-facing changes; skip it for small patch releases.
   - Prefix each bullet with a matching change-type emoji for quick scanning (e.g. `✨` feature, `🐛` bug fix, `⚡` performance, `💥` breaking change).
   - Rewrite terse lines into clear, user-facing wording; end each per-package line with `by @<author> (#PR)` (using the PR author's GitHub login, not the git display name). Including `@<author>` mentions automatically triggers GitHub's native **Contributors** avatar bar at the bottom of the Release page, so no separate manual Contributors section is needed.
   - De-duplicate: a change that touched many packages is often better stated once under the facade `qiankun` section than repeated under every package.
   - Drop noise (pure "Updated dependencies" internal bumps).

4. **Produce a bilingual document** — the full **简体中文** version first, then the full **English** version, separated by a `---` rule. Keep the identical per-package structure, `@<author>` mentions, and `(#PR)` references in both halves; translate the prose (highlights, descriptions), never the package names, versions, usernames, or PR numbers. Template:

   ```markdown
   <!-- 简体中文 -->

   ## 更新亮点

   - ✨ ...

   ## qiankun `<version>`

   - ✨ ... by @<author> (#PR)

   ---

   <!-- English -->

   ## Highlights

   - ✨ ...

   ## qiankun `<version>`

   - ✨ ... by @<author> (#PR)
   ```

5. **Show the user the proposed notes** and get approval.

6. **Update the release** (does not re-tag or re-publish npm; pass `--draft=false` when the user confirms publishing a draft release):

   ```bash
   gh release edit <tag> --notes-file <polished.md>
   # Or, to publish a CI-created draft release at the same time (triggers release notifications):
   gh release edit <tag> --notes-file <polished.md> --draft=false
   ```

## Do not

- Do not run `gh release create`, re-tag, or re-publish to npm — only edit the notes of an existing release.
- Do not edit any `CHANGELOG.md` or `.changeset/*` — the per-package changelogs are the committed record; this skill only refines the GitHub Release prose.
- Do not add changes that aren't in the mechanical notes / commit history.
