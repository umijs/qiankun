import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const toPosix = (p) => p.split(sep).join('/');

const DIRECTIVE_RE = /(?:\/\*|\/\/)\s*(?:v8|c8|istanbul)\s+ignore\b([^*]*?)(?:\*\/|$)/g;
const STOP_RE = /^\s*stop\b/i;
const REASON_RE = /--\s*(.+?)\s*$/;

const DEV_CODE_RE =
  /process\.env\.NODE_ENV\s*(?:===|!==)\s*['"]development['"]|waitingDiagnosisTimer|performance\.getEntriesByName/;
const SSR_CODE_RE = /typeof\s+(?:window|document)\s*===\s*['"]undefined['"]/;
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

/**
 * Validate coverage ignore directives in a single file.
 * Only dev-only diagnostics, SSR fallbacks, and Vue 2 compat shims are allowed,
 * and every directive must state an explicit `-- <reason>`.
 */
export function findCoverageIgnoreViolations(relPosixPath, content) {
  const lines = content.split('\n');
  const violations = [];
  let approvedCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    DIRECTIVE_RE.lastIndex = 0;
    let match;
    while ((match = DIRECTIVE_RE.exec(line)) !== null) {
      const rest = match[1] ?? '';
      if (STOP_RE.test(rest)) continue;

      const lineNumber = i + 1;
      const reasonMatch = rest.match(REASON_RE);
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
      const windowText = lines.slice(i, Math.min(lines.length, i + 5)).join('\n');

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
