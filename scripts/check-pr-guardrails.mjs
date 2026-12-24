import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { isTrackableSource } from './check-coverage-ignores.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const toPosix = (p) => p.split(sep).join('/');

const JUSTIFIED_NON_NULL_RE = /(?:\/\/|\/\*)\s*non-null\s*:\s*\S/i;

function parseSource(filePath, content) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
}

function findEnclosingStatementLine(node, sf) {
  let cur = node;
  while (cur && !ts.isStatement(cur) && cur.parent) {
    cur = cur.parent;
  }
  return sf.getLineAndCharacterOfPosition((cur ?? node).getStart(sf)).line;
}

function normalizeExpr(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function collectUnjustifiedNonNulls(filePath, content) {
  if (!content) return [];
  const sf = parseSource(filePath, content);
  const lines = content.split('\n');
  const results = [];

  function visit(node) {
    if (ts.isNonNullExpression(node)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getEnd() - 1);
      const stmtLine = findEnclosingStatementLine(node, sf);
      const checkLines = new Set([line, line - 1, stmtLine, stmtLine - 1]);
      let justified = false;
      for (const idx of checkLines) {
        if (idx >= 0 && idx < lines.length && JUSTIFIED_NON_NULL_RE.test(lines[idx])) {
          justified = true;
          break;
        }
      }
      if (!justified) {
        const text = node.getText(sf);
        results.push({ line: line + 1, text, key: normalizeExpr(text) });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return results;
}

/**
 * Prevent PRs from silently replacing null/undefined checks with unjustified `!` non-null assertions.
 * Compares per-expression multisets so replacing `a!` with a new unjustified `b!` in the same file
 * is still caught; newly added `!` assertions must carry `// non-null: <invariant>`.
 */
export function analyzeNonNullDelta(filePath, baseContent, headContent) {
  const baseCounts = new Map();
  for (const item of collectUnjustifiedNonNulls(filePath, baseContent)) {
    baseCounts.set(item.key, (baseCounts.get(item.key) ?? 0) + 1);
  }

  const newlyAdded = [];
  for (const item of collectUnjustifiedNonNulls(filePath, headContent)) {
    const remaining = baseCounts.get(item.key) ?? 0;
    if (remaining > 0) {
      baseCounts.set(item.key, remaining - 1);
    } else {
      newlyAdded.push({ line: item.line, text: item.text });
    }
  }

  if (newlyAdded.length === 0) return [];

  return [
    {
      file: filePath,
      added: newlyAdded.length,
      locations: newlyAdded,
      message: `Added ${newlyAdded.length} unjustified non-null assertion(s) ("!"). Prefer explicit guards/type narrowing, or document the invariant with "// non-null: <reason>".`,
    },
  ];
}

function getPropertyName(nameNode, sf) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return nameNode.getText(sf);
}

function collectExportedPropertyOptionality(filePath, content) {
  const map = new Map();
  if (!content) return map;
  const sf = parseSource(filePath, content);

  const isExported = (node) => Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));

  // Collect locally named re-exports (`export { Foo }`, `export type { Foo }`, `export { type Foo }`).
  const reExportedNames = new Set();
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        reExportedNames.add((spec.propertyName ?? spec.name).text);
      }
    }
  }

  const recordMembers = (typeName, members) => {
    for (const member of members) {
      if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue;
      const prop = getPropertyName(member.name, sf);
      const { line } = sf.getLineAndCharacterOfPosition(member.getStart(sf));
      map.set(`${typeName}.${prop}`, { optional: Boolean(member.questionToken), line: line + 1 });
    }
  };

  const recordParams = (fnName, params) => {
    for (const param of params) {
      if (!ts.isIdentifier(param.name)) continue;
      const { line } = sf.getLineAndCharacterOfPosition(param.getStart(sf));
      map.set(`${fnName}(${param.name.text})`, {
        optional: Boolean(param.questionToken || param.initializer || param.dotDotDotToken),
        line: line + 1,
      });
    }
  };

  const inspectTypeNode = (typeName, typeNode) => {
    if (ts.isTypeLiteralNode(typeNode)) {
      recordMembers(typeName, typeNode.members);
    } else if (ts.isIntersectionTypeNode(typeNode)) {
      for (const part of typeNode.types) inspectTypeNode(typeName, part);
    } else if (ts.isParenthesizedTypeNode(typeNode)) {
      inspectTypeNode(typeName, typeNode.type);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && (isExported(stmt) || reExportedNames.has(stmt.name.text))) {
      recordMembers(stmt.name.text, stmt.members);
    } else if (ts.isTypeAliasDeclaration(stmt) && (isExported(stmt) || reExportedNames.has(stmt.name.text))) {
      inspectTypeNode(stmt.name.text, stmt.type);
    } else if (
      ts.isFunctionDeclaration(stmt) &&
      stmt.name &&
      (isExported(stmt) || reExportedNames.has(stmt.name.text))
    ) {
      recordParams(stmt.name.text, stmt.parameters);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          (isExported(stmt) || reExportedNames.has(decl.name.text)) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          recordParams(decl.name.text, decl.initializer.parameters);
        }
      }
    }
  }

  return map;
}

/**
 * Catch accidental breaking API tightenings where an exported interface/type property or method
 * changes from optional (`prop?: T` / `fn?(): void`) to required (`prop: T` / `fn(): void`).
 */
export function analyzeExportedOptionalityDelta(filePath, baseContent, headContent) {
  const baseProps = collectExportedPropertyOptionality(filePath, baseContent);
  const headProps = collectExportedPropertyOptionality(filePath, headContent);
  const violations = [];

  for (const [key, baseMeta] of baseProps) {
    const headMeta = headProps.get(key);
    if (baseMeta.optional && headMeta && !headMeta.optional) {
      violations.push({
        file: filePath,
        line: headMeta.line,
        property: key,
        message: `Exported member "${key}" was tightened from optional to required (potential breaking API change). Set ALLOW_BREAKING_API=1 if intentional.`,
      });
    }
  }

  return violations;
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function resolveBaseRef(explicitBase) {
  if (explicitBase) {
    try {
      git(['rev-parse', '--verify', explicitBase]);
      return explicitBase;
    } catch {
      throw new Error(`[check-pr-guardrails] Explicit --base ref "${explicitBase}" could not be resolved.`);
    }
  }

  const candidates = [
    process.env.PR_GUARDRAILS_BASE,
    process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined,
    'origin/master',
    'master',
  ].filter(Boolean);

  for (const ref of candidates) {
    try {
      git(['rev-parse', '--verify', ref]);
      return ref;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

function readGitFile(ref, relPath) {
  try {
    return git(['show', `${ref}:${relPath}`]);
  } catch {
    return '';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const baseFlagIdx = process.argv.indexOf('--base');
  const explicitBase = baseFlagIdx >= 0 ? process.argv[baseFlagIdx + 1] : undefined;
  const baseRef = resolveBaseRef(explicitBase);
  if (!baseRef) {
    console.warn('[check-pr-guardrails] No base git ref found; skipping diff guardrails.');
    process.exit(0);
  }

  const mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
  const changed = new Set(
    [
      ...git(['diff', '--name-only', `${mergeBase}...HEAD`]).split('\n'),
      ...git(['diff', '--name-only']).split('\n'),
      ...git(['diff', '--name-only', '--cached']).split('\n'),
    ]
      .map((f) => toPosix(f.trim()))
      .filter((f) => f && isTrackableSource(f)),
  );

  const allowBreakingApi = process.env.ALLOW_BREAKING_API === '1';
  const nonNullViolations = [];
  const apiViolations = [];

  for (const relPath of changed) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const baseContent = readGitFile(mergeBase, relPath);
    const headContent = readFileSync(absPath, 'utf8');

    nonNullViolations.push(...analyzeNonNullDelta(relPath, baseContent, headContent));
    if (!allowBreakingApi) {
      apiViolations.push(...analyzeExportedOptionalityDelta(relPath, baseContent, headContent));
    }
  }

  if (nonNullViolations.length > 0 || apiViolations.length > 0) {
    for (const v of nonNullViolations) {
      console.error(`[check-pr-guardrails] ${v.file}: ${v.message}`);
      for (const loc of v.locations) {
        console.error(`    line ${loc.line}: ${loc.text}`);
      }
    }
    for (const v of apiViolations) {
      console.error(`[check-pr-guardrails] ${v.file}:${v.line}: ${v.message}`);
    }
    process.exit(1);
  }

  console.log(`Verified PR diff guardrails across ${changed.size} modified package source file(s) (base: ${baseRef}).`);
}
