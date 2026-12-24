import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const toPosix = (p) => p.split(sep).join('/');

const MAX_START_STOP_LINES = 20;

const COMMENT_DIRECTIVE_RE = /\b(?:(?:v8|c8|istanbul)\s+ignore|node:coverage\s+(?:disable|enable|ignore))\b([\s\S]*)/i;
const NODE_COVERAGE_RE = /\bnode:coverage\b/i;
const ALLOWED_VERB_RE = /^\s*(start|stop|if|else|next)\b(.*)$/is;
const NUMERIC_NEXT_RE = /^\s*\d+\b/;
const REASON_RE = /--\s*(.+?)\s*$/;

const DEV_CODE_RE =
  /process\.env\.NODE_ENV\s*(?:===|!==)\s*['"]development['"]|waitingDiagnosisTimer|performance\.getEntriesByName/;
const SSR_CODE_RE = /typeof\s+(?:window|document)\s*(?:===|!==)\s*['"]undefined['"]/;
const VUE2_CODE_RE = /\bisVue2\b|typeof\s+\w+Slot\s*===\s*['"]function['"]/;

export function isTrackableSource(relPosixPath) {
  if (!relPosixPath.startsWith('packages/')) return false;
  if (!relPosixPath.includes('/src/')) return false;
  if (!/\.(?:ts|tsx)$/.test(relPosixPath) || relPosixPath.endsWith('.d.ts')) return false;
  if (
    relPosixPath.startsWith('packages/single-spa/') ||
    relPosixPath.includes('/__tests__/') ||
    relPosixPath.includes('/writable-dom/') ||
    relPosixPath.includes('/dist/') ||
    /\.(?:test|spec)\.(?:ts|tsx)$/.test(relPosixPath)
  ) {
    return false;
  }
  return true;
}

function collectComments(relPosixPath, content) {
  const sf = ts.createSourceFile(
    relPosixPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    relPosixPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const seen = new Map();
  const recordRanges = (ranges) => {
    if (!ranges) return;
    for (const r of ranges) {
      if (seen.has(r.pos)) continue;
      const raw = content.slice(r.pos, r.end);
      const { line } = sf.getLineAndCharacterOfPosition(r.pos);
      const body =
        r.kind === ts.SyntaxKind.SingleLineCommentTrivia
          ? raw.slice(2)
          : raw.replace(/^\/\*+/, '').replace(/\*\/$/, '');
      seen.set(r.pos, { pos: r.pos, line: line + 1, body });
    }
  };

  function visit(node) {
    recordRanges(ts.getLeadingCommentRanges(content, node.pos));
    recordRanges(ts.getTrailingCommentRanges(content, node.end));
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  }

  visit(sf);
  return [...seen.values()].sort((a, b) => a.pos - b.pos);
}

/**
 * Validate coverage ignore directives in a single file.
 * Only dev-only diagnostics, SSR fallbacks, and Vue 2 compat shims are allowed,
 * every directive must use an allowed narrow verb (`if`, `else`, `next`, or paired `start`/`stop` <= 20 lines)
 * and state an explicit `-- <reason>`.
 */
export function findCoverageIgnoreViolations(relPosixPath, content) {
  const lines = content.split('\n');
  const violations = [];
  let approvedCount = 0;
  let openStartLine = null;

  for (const comment of collectComments(relPosixPath, content)) {
    const match = COMMENT_DIRECTIVE_RE.exec(comment.body);
    if (!match) continue;

    const lineNumber = comment.line;
    if (NODE_COVERAGE_RE.test(match[0])) {
      violations.push({
        file: relPosixPath,
        line: lineNumber,
        message: 'Disallowed "node:coverage" directive; use narrowly scoped "v8 ignore" directives only where allowed.',
      });
      continue;
    }

    const rest = (match[1] ?? '').trim();
    const verbMatch = ALLOWED_VERB_RE.exec(rest);
    if (!verbMatch) {
      violations.push({
        file: relPosixPath,
        line: lineNumber,
        message: `Disallowed coverage ignore directive verb ("${rest.split(/\s+/)[0] || rest}"). Only "if", "else", "next", and paired "start"/"stop" are permitted.`,
      });
      continue;
    }

    const verb = verbMatch[1].toLowerCase();
    const afterVerb = (verbMatch[2] ?? '').replace(/\s+/g, ' ').trim();

    if (verb === 'stop') {
      if (openStartLine === null) {
        violations.push({
          file: relPosixPath,
          line: lineNumber,
          message: 'Unmatched "v8 ignore stop" without a preceding "v8 ignore start".',
        });
      } else {
        if (lineNumber - openStartLine > MAX_START_STOP_LINES) {
          violations.push({
            file: relPosixPath,
            line: openStartLine,
            message: `Coverage ignore start/stop block spans ${lineNumber - openStartLine} lines (max ${MAX_START_STOP_LINES}). Keep ignores tightly scoped.`,
          });
        }
        openStartLine = null;
      }
      continue;
    }

    if (verb === 'next' && NUMERIC_NEXT_RE.test(afterVerb)) {
      violations.push({
        file: relPosixPath,
        line: lineNumber,
        message:
          'Disallowed multi-statement "v8 ignore next <N>" directive; ignore only a single narrow branch or paired start/stop block.',
      });
      continue;
    }

    if (verb === 'start') {
      if (openStartLine !== null) {
        violations.push({
          file: relPosixPath,
          line: lineNumber,
          message: `Nested "v8 ignore start" while block from line ${openStartLine} is still open.`,
        });
        continue;
      }
      openStartLine = lineNumber;
    }

    const reasonMatch = afterVerb.match(REASON_RE);
    if (!reasonMatch) {
      violations.push({
        file: relPosixPath,
        line: lineNumber,
        message:
          'Coverage ignore directive must include an explicit "-- <reason>" (only dev-only, SSR, or Vue 2 compat are allowed).',
      });
      continue;
    }

    const reason = reasonMatch[1];
    const windowText = lines.slice(lineNumber - 1, Math.min(lines.length, lineNumber + 4)).join('\n');

    const isDevAllowed = /\bdev-only\b/i.test(reason) && DEV_CODE_RE.test(windowText);
    const isSsrAllowed = /\bssr\b/i.test(reason) && SSR_CODE_RE.test(windowText);
    const isVue2Allowed =
      relPosixPath.startsWith('packages/ui-bindings/vue/') &&
      /\bvue\s*2\b/i.test(reason) &&
      VUE2_CODE_RE.test(windowText);

    if (!isDevAllowed && !isSsrAllowed && !isVue2Allowed) {
      violations.push({
        file: relPosixPath,
        line: lineNumber,
        message: `Disallowed coverage ignore directive ("${reason}"). Cover runtime branches with tests or prove unreachability; only dev-only, SSR, and Vue 2 compat ignores are permitted.`,
      });
      continue;
    }

    approvedCount += 1;
  }

  if (openStartLine !== null) {
    violations.push({
      file: relPosixPath,
      line: openStartLine,
      message: 'Unclosed "v8 ignore start" without a matching "v8 ignore stop".',
    });
  }

  return { violations, approvedCount };
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      const rel = toPosix(relative(repoRoot, full));
      if (isTrackableSource(rel)) out.push({ full, rel });
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packagesDir = join(repoRoot, 'packages');
  if (!existsSync(packagesDir)) {
    throw new Error(`packages directory not found at ${packagesDir}`);
  }
  const files = walkFiles(packagesDir);
  const allViolations = [];
  let totalApproved = 0;

  for (const { full, rel } of files) {
    const content = readFileSync(full, 'utf8');
    const { violations, approvedCount } = findCoverageIgnoreViolations(rel, content);
    allViolations.push(...violations);
    totalApproved += approvedCount;
  }

  if (allViolations.length > 0) {
    console.error('[check-coverage-ignores] Found disallowed coverage ignore directives:');
    for (const v of allViolations) {
      console.error(`  ${v.file}:${v.line}: ${v.message}`);
    }
    process.exit(1);
  }

  console.log(
    `Verified ${totalApproved} approved coverage-ignore directive(s) across ${files.length} package source files.`,
  );
}
