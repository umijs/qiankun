/**
 * @author Kuitos
 * @since 2026-07-04
 */

/**
 * Single-pass identifier token scan over the raw module source, intersected with the globals base set.
 *
 * Superset-safe by design: any real bare global reference is guaranteed to appear as a full token in
 * the source text (no misses, a miss would mean a sandbox escape), while false hits inside strings or
 * comments only add an unused name to the destructuring set (harmless). Therefore no lexical analysis
 * of string/comment/template boundaries is needed here.
 *
 * Besides the base set, dunder-style identifiers (`__X__`) are also collected: it is the bundler
 * feature-flag idiom (e.g. Vue's `__VUE_OPTIONS_API__`) where modules create such globals at runtime
 * and read them back as bare identifiers — invisible to any static whitelist. They are bound live
 * (see rewriteModule); a false positive that collides with a module-own declaration is healed by the
 * redeclaration probe retry, exactly like base-set collisions.
 *
 * Known boundary: runtime-created globals with NON-dunder names read as bare identifiers are not
 * covered — such reads resolve against the real global scope, not the sandbox view.
 */
export function scanReferencedGlobals(source: string, globalsBaseSet: ReadonlySet<string>): string[] {
  const identifierPattern = /[A-Za-z_$][\w$]*/g;
  const hits = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = identifierPattern.exec(source))) {
    const token = match[0];
    if (globalsBaseSet.has(token) || isLiveBindableDunderName(token)) {
      hits.add(token);
    }
  }
  return Array.from(hits);
}

const dunderNamePattern = /^__[\w$]+__$/;
// Object.prototype legacy accessors and internal names must never become bindings
const excludedDunderNames = new Set([
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

/** dunder identifiers (`__X__`) that qualify for the live global binding injection */
export function isLiveBindableDunderName(token: string): boolean {
  const len = token.length;
  if (
    len <= 4 ||
    token.charCodeAt(0) !== 95 ||
    token.charCodeAt(1) !== 95 ||
    token.charCodeAt(len - 2) !== 95 ||
    token.charCodeAt(len - 1) !== 95
  ) {
    return false;
  }
  return dunderNamePattern.test(token) && !token.startsWith('__qk_') && !excludedDunderNames.has(token);
}

const dunderDeclarationPattern = /\b(?:var|let|const|class|function)\s*\*?\s+(__[\w$]+__)\b/g;

/**
 * Dunder names DECLARED somewhere in the module source (webpack ESM output declares
 * __webpack_exports__/__WEBPACK_DEFAULT_EXPORT__ etc. at module top level). Binding those live
 * would guarantee one redeclaration probe round per name, so the rewriter pre-excludes them.
 * Superset caveat: a name declared only in a nested scope but ALSO read bare at top level loses
 * its live binding — rare enough that the cheap regex wins; the probe retry stays as the safety
 * net for any collision this scan misses.
 */
export function scanDeclaredDunderNames(source: string): Set<string> {
  const declared = new Set<string>();
  dunderDeclarationPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = dunderDeclarationPattern.exec(source))) {
    declared.add(match[1]);
  }
  return declared;
}

const isLineTerminator = (ch: number): boolean => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;

const isExtraWhitespace = (ch: number): boolean =>
  ch === 32 ||
  ch === 9 ||
  ch === 11 ||
  ch === 12 ||
  ch === 0xa0 ||
  ch === 0xfeff ||
  ch === 0x1680 ||
  (ch >= 0x2000 && ch <= 0x200a) ||
  ch === 0x202f ||
  ch === 0x205f ||
  ch === 0x3000;

const isIdentStart = (ch: number): boolean =>
  (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36 || ch >= 0x80;

const isIdentPart = (ch: number): boolean => isIdentStart(ch) || (ch >= 48 && ch <= 57);

const regexPrecedingKeywords = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'of',
  'instanceof',
  'new',
  'else',
  'do',
  'default',
  'extends',
  'break',
  'continue',
  'debugger',
]);

const controlHeaderKeywords = new Set(['if', 'while', 'for', 'with']);

const BRACE_NORMAL = 0;
const BRACE_NON_HOISTING = 1;
const BRACE_TEMPLATE_EXPR = 2;

const PAREN_NORMAL = 0;
const PAREN_CONTROL = 1;
const PAREN_FN_PARAMS = 2;

const FN_NONE = 0;
const FN_AFTER_KEYWORD = 1;
const FN_AFTER_STAR = 2;
const FN_AFTER_NAME = 3;

const TEMPLATE_UNTERMINATED = 0;
const TEMPLATE_CLOSED = 1;
const TEMPLATE_EXPR = 2;

/**
 * Superset-sound static check for whether `scanSource` could declare any identifier in `candidates`
 * at module top level (via `const`, `let`, `var`, `using`, `await using`, `function`, or `class`).
 *
 * Returning `false` guarantees zero module-level redeclaration collision with `candidates`, allowing
 * `EsmSandboxEngine` to skip `probeModule()`. Any ambiguous or unrecognized lexical construct returns
 * `true` conservatively so the authoritative browser probe decides.
 */
export function hasPossibleTopLevelCollision(scanSource: string, candidates: ReadonlySet<string>): boolean {
  if (candidates.size === 0) return false;

  const len = scanSource.length;
  let i = 0;

  // Hashbang comment at byte 0 (`#!...`)
  if (len >= 2 && scanSource.charCodeAt(0) === 35 && scanSource.charCodeAt(1) === 33) {
    i = 2;
    while (i < len && !isLineTerminator(scanSource.charCodeAt(i))) i++;
  }

  const braceStack: number[] = [];
  const parenStack: number[] = [];
  let bracketDepth = 0;
  let nonHoistingVarDepth = 0;
  let pendingCandidate = false;
  const state = {
    fnState: FN_NONE,
    nextBraceIsNonHoisting: false,
    prevTok: '',
    prevPrevTok: '',
    prevWasMemberAccess: false,
    slashStartsRegex: true,
  };

  const advance = (
    tok: string,
    nextSlashRegex: boolean,
    memberAccess = false,
    nextFnState = FN_NONE,
    nextBraceNonHoist = false,
  ): void => {
    state.prevPrevTok = state.prevTok;
    state.prevTok = tok;
    state.prevWasMemberAccess = memberAccess;
    state.slashStartsRegex = nextSlashRegex;
    state.fnState = nextFnState;
    state.nextBraceIsNonHoisting = nextBraceNonHoist;
  };

  const scanTemplateChunk = (): number => {
    while (i < len) {
      const tc = scanSource.charCodeAt(i);
      if (tc === 92) {
        i += 2;
        continue;
      }
      if (tc === 96) {
        i++;
        return TEMPLATE_CLOSED;
      }
      if (tc === 36 && i + 1 < len && scanSource.charCodeAt(i + 1) === 123) {
        i += 2;
        braceStack.push(BRACE_TEMPLATE_EXPR);
        advance('${', true);
        return TEMPLATE_EXPR;
      }
      i++;
    }
    return TEMPLATE_UNTERMINATED;
  };

  while (i < len) {
    // 1. Skip whitespace and comments, tracking whether a line terminator was crossed.
    let sawLineTerminator = false;
    while (i < len) {
      const ch = scanSource.charCodeAt(i);
      if (isLineTerminator(ch)) {
        sawLineTerminator = true;
        i++;
        continue;
      }
      if (isExtraWhitespace(ch)) {
        i++;
        continue;
      }
      if (ch === 47 && i + 1 < len) {
        const next = scanSource.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < len && !isLineTerminator(scanSource.charCodeAt(i))) i++;
          continue;
        }
        if (next === 42) {
          i += 2;
          let closed = false;
          while (i + 1 < len) {
            const bc = scanSource.charCodeAt(i);
            if (bc === 42 && scanSource.charCodeAt(i + 1) === 47) {
              i += 2;
              closed = true;
              break;
            }
            if (isLineTerminator(bc)) sawLineTerminator = true;
            i++;
          }
          if (!closed) return true;
          continue;
        }
      }
      break;
    }

    if (i >= len) {
      return pendingCandidate || braceStack.length > 0 || parenStack.length > 0 || bracketDepth > 0;
    }
    if (pendingCandidate && sawLineTerminator) {
      return true;
    }

    const ch = scanSource.charCodeAt(i);

    // Conservative fallback on Unicode escape in code position (e.g. `const \u0068istory = 1`)
    if (ch === 92) return true;

    // String literal ('...' / "...")
    if (ch === 39 || ch === 34) {
      pendingCandidate = false;
      const quote = ch;
      i++;
      let closed = false;
      while (i < len) {
        const sc = scanSource.charCodeAt(i++);
        if (sc === 92) {
          if (i < len) {
            i += scanSource.charCodeAt(i) === 13 && i + 1 < len && scanSource.charCodeAt(i + 1) === 10 ? 2 : 1;
          }
          continue;
        }
        if (sc === quote) {
          closed = true;
          break;
        }
        if (isLineTerminator(sc)) return true;
      }
      if (!closed) return true;
      advance('@str', false);
      continue;
    }

    // Template literal (`...`)
    if (ch === 96) {
      pendingCandidate = false;
      i++;
      const res = scanTemplateChunk();
      if (res === TEMPLATE_UNTERMINATED) return true;
      if (res === TEMPLATE_CLOSED) advance('@tpl', false);
      continue;
    }

    // Regex literal or division (`/`)
    if (ch === 47) {
      pendingCandidate = false;
      // Non-template `}` followed by `/` or a new-line `/` after a value token can be an ASI-delimited regex.
      if (state.prevTok === '}' || (!state.slashStartsRegex && sawLineTerminator)) return true;
      if (state.slashStartsRegex) {
        i++;
        let inCharClass = false;
        let closed = false;
        while (i < len) {
          const rc = scanSource.charCodeAt(i++);
          if (rc === 92) {
            if (i >= len || isLineTerminator(scanSource.charCodeAt(i))) return true;
            i++;
            continue;
          }
          if (isLineTerminator(rc)) return true;
          if (rc === 91) {
            inCharClass = true;
          } else if (rc === 93) {
            inCharClass = false;
          } else if (rc === 47 && !inCharClass) {
            closed = true;
            break;
          }
        }
        if (!closed) return true;
        while (i < len && isIdentPart(scanSource.charCodeAt(i))) i++;
        advance('@re', false);
      } else {
        i += i + 1 < len && scanSource.charCodeAt(i + 1) === 61 ? 2 : 1;
        advance('/', true);
      }
      continue;
    }

    // Numeric literal (digits or leading `.` followed by digit)
    if (
      (ch >= 48 && ch <= 57) ||
      (ch === 46 && i + 1 < len && scanSource.charCodeAt(i + 1) >= 48 && scanSource.charCodeAt(i + 1) <= 57)
    ) {
      pendingCandidate = false;
      if (ch === 48 && i + 1 < len) {
        const prefix = scanSource.charCodeAt(i + 1);
        if (prefix === 120 || prefix === 88) {
          // 0x / 0X hex
          i += 2;
          while (i < len) {
            const c = scanSource.charCodeAt(i);
            if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 95) {
              i++;
            } else {
              break;
            }
          }
          if (i < len && scanSource.charCodeAt(i) === 110) i++;
          advance('@num', false);
          continue;
        }
        if (prefix === 98 || prefix === 66) {
          // 0b / 0B binary
          i += 2;
          while (i < len) {
            const c = scanSource.charCodeAt(i);
            if (c === 48 || c === 49 || c === 95) i++;
            else break;
          }
          if (i < len && scanSource.charCodeAt(i) === 110) i++;
          advance('@num', false);
          continue;
        }
        if (prefix === 111 || prefix === 79) {
          // 0o / 0O octal
          i += 2;
          while (i < len) {
            const c = scanSource.charCodeAt(i);
            if ((c >= 48 && c <= 55) || c === 95) i++;
            else break;
          }
          if (i < len && scanSource.charCodeAt(i) === 110) i++;
          advance('@num', false);
          continue;
        }
      }
      let hasDot = false;
      let hasExp = false;
      if (ch === 46) {
        hasDot = true;
        i++;
        while (i < len) {
          const c = scanSource.charCodeAt(i);
          if ((c >= 48 && c <= 57) || c === 95) i++;
          else break;
        }
      } else {
        while (i < len) {
          const c = scanSource.charCodeAt(i);
          if ((c >= 48 && c <= 57) || c === 95) i++;
          else break;
        }
        if (i < len && scanSource.charCodeAt(i) === 46 && (i + 1 >= len || scanSource.charCodeAt(i + 1) !== 46)) {
          hasDot = true;
          i++;
          while (i < len) {
            const c = scanSource.charCodeAt(i);
            if ((c >= 48 && c <= 57) || c === 95) i++;
            else break;
          }
        }
      }
      if (i < len) {
        const ec = scanSource.charCodeAt(i);
        if (ec === 101 || ec === 69) {
          let expIdx = i + 1;
          if (expIdx < len && (scanSource.charCodeAt(expIdx) === 43 || scanSource.charCodeAt(expIdx) === 45)) {
            expIdx++;
          }
          if (expIdx < len && scanSource.charCodeAt(expIdx) >= 48 && scanSource.charCodeAt(expIdx) <= 57) {
            hasExp = true;
            i = expIdx + 1;
            while (i < len) {
              const c = scanSource.charCodeAt(i);
              if ((c >= 48 && c <= 57) || c === 95) i++;
              else break;
            }
          }
        }
      }
      if (!hasDot && !hasExp && i < len && scanSource.charCodeAt(i) === 110) {
        i++;
      }
      advance('@num', false);
      continue;
    }

    // Private identifier (`#foo`)
    if (ch === 35) {
      pendingCandidate = false;
      if (i + 1 >= len || !isIdentStart(scanSource.charCodeAt(i + 1))) return true;
      i += 2;
      while (i < len && isIdentPart(scanSource.charCodeAt(i))) i++;
      advance('@priv', false);
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(ch)) {
      const start = i++;
      while (i < len && isIdentPart(scanSource.charCodeAt(i))) i++;
      if (i < len && scanSource.charCodeAt(i) === 92) return true;
      const tok = scanSource.slice(start, i);

      if (pendingCandidate) {
        if (tok === 'in' || tok === 'of') return true;
        pendingCandidate = false;
      }

      const isMember = state.prevWasMemberAccess;
      const atTopLevel = braceStack.length === 0 && parenStack.length === 0 && bracketDepth === 0;
      let nextFnState = FN_NONE;

      if (state.fnState === FN_AFTER_KEYWORD || state.fnState === FN_AFTER_STAR) {
        if (atTopLevel && candidates.has(tok)) return true;
        nextFnState = FN_AFTER_NAME;
      } else if (!isMember && tok === 'function') {
        nextFnState = FN_AFTER_KEYWORD;
      } else if (!isMember) {
        if (state.prevTok === 'class' && atTopLevel && candidates.has(tok)) return true;
        if (
          nonHoistingVarDepth === 0 &&
          candidates.has(tok) &&
          (state.prevTok === 'var' ||
            state.prevTok === ',' ||
            state.prevTok === '[' ||
            state.prevTok === '{' ||
            state.prevTok === ':' ||
            state.prevTok === '...' ||
            (atTopLevel && (state.prevTok === 'const' || state.prevTok === 'let' || state.prevTok === 'using')))
        ) {
          pendingCandidate = true;
        }
      }

      advance(isMember ? '@prop' : tok, !isMember && regexPrecedingKeywords.has(tok), false, nextFnState);
      continue;
    }

    // Parentheses
    if (ch === 40) {
      pendingCandidate = false;
      if (state.fnState !== FN_NONE) {
        parenStack.push(PAREN_FN_PARAMS);
      } else if (
        controlHeaderKeywords.has(state.prevTok) ||
        (state.prevTok === 'await' && state.prevPrevTok === 'for')
      ) {
        parenStack.push(PAREN_CONTROL);
      } else {
        parenStack.push(PAREN_NORMAL);
      }
      i++;
      advance('(', true);
      continue;
    }
    if (ch === 41) {
      pendingCandidate = false;
      if (parenStack.length === 0) return true;
      const kind = parenStack.pop()!;
      i++;
      advance(')', kind === PAREN_CONTROL, false, FN_NONE, kind === PAREN_FN_PARAMS);
      continue;
    }

    // Braces
    if (ch === 123) {
      pendingCandidate = false;
      if (state.nextBraceIsNonHoisting) {
        braceStack.push(BRACE_NON_HOISTING);
        nonHoistingVarDepth++;
      } else {
        braceStack.push(BRACE_NORMAL);
      }
      i++;
      advance('{', true);
      continue;
    }
    if (ch === 125) {
      if (pendingCandidate || braceStack.length === 0) return true;
      const kind = braceStack.pop()!;
      i++;
      if (kind === BRACE_TEMPLATE_EXPR) {
        const res = scanTemplateChunk();
        if (res === TEMPLATE_UNTERMINATED) return true;
        if (res === TEMPLATE_CLOSED) advance('@tpl', false);
      } else {
        if (kind === BRACE_NON_HOISTING) nonHoistingVarDepth--;
        advance('}', false);
      }
      continue;
    }

    // Brackets
    if (ch === 91) {
      pendingCandidate = false;
      bracketDepth++;
      i++;
      advance('[', true);
      continue;
    }
    if (ch === 93) {
      if (pendingCandidate || bracketDepth === 0) return true;
      bracketDepth--;
      i++;
      advance(']', false);
      continue;
    }

    // Punctuators & operators
    if (ch === 44 || ch === 59) {
      if (pendingCandidate) return true;
      i++;
      advance(ch === 44 ? ',' : ';', true);
      continue;
    }
    if (ch === 58) {
      pendingCandidate = false;
      i++;
      advance(':', true);
      continue;
    }
    if (ch === 46) {
      pendingCandidate = false;
      if (i + 2 < len && scanSource.charCodeAt(i + 1) === 46 && scanSource.charCodeAt(i + 2) === 46) {
        i += 3;
        advance('...', true);
      } else {
        i++;
        advance('.', false, true);
      }
      continue;
    }
    if (ch === 63) {
      pendingCandidate = false;
      if (
        i + 1 < len &&
        scanSource.charCodeAt(i + 1) === 46 &&
        (i + 2 >= len || scanSource.charCodeAt(i + 2) < 48 || scanSource.charCodeAt(i + 2) > 57)
      ) {
        i += 2;
        advance('?.', false, true);
      } else if (i + 1 < len && scanSource.charCodeAt(i + 1) === 63) {
        i += i + 2 < len && scanSource.charCodeAt(i + 2) === 61 ? 3 : 2;
        advance('??', true);
      } else {
        i++;
        advance('?', true);
      }
      continue;
    }
    if (ch === 61) {
      const next = i + 1 < len ? scanSource.charCodeAt(i + 1) : -1;
      if (next === 62) {
        pendingCandidate = false;
        i += 2;
        advance('=>', true, false, FN_NONE, true);
      } else if (next === 61) {
        pendingCandidate = false;
        i += i + 2 < len && scanSource.charCodeAt(i + 2) === 61 ? 3 : 2;
        advance('==', true);
      } else {
        if (pendingCandidate) return true;
        i++;
        advance('=', true);
      }
      continue;
    }
    if (ch === 42) {
      pendingCandidate = false;
      const next = i + 1 < len ? scanSource.charCodeAt(i + 1) : -1;
      if (next === 42) {
        i += i + 2 < len && scanSource.charCodeAt(i + 2) === 61 ? 3 : 2;
        advance('*', true);
      } else if (next === 61) {
        i += 2;
        advance('*', true);
      } else {
        i++;
        advance('*', true, false, state.fnState === FN_AFTER_KEYWORD ? FN_AFTER_STAR : FN_NONE);
      }
      continue;
    }
    if (ch === 43 || ch === 45) {
      pendingCandidate = false;
      const next = i + 1 < len ? scanSource.charCodeAt(i + 1) : -1;
      if (next === ch) {
        i += 2;
        advance('++', false);
      } else {
        i += next === 61 ? 2 : 1;
        advance('+', true);
      }
      continue;
    }
    if (ch === 33 || ch === 37 || ch === 38 || ch === 60 || ch === 62 || ch === 94 || ch === 124 || ch === 126) {
      pendingCandidate = false;
      const next = i + 1 < len ? scanSource.charCodeAt(i + 1) : -1;
      if (ch === 33 && next === 61) {
        i += i + 2 < len && scanSource.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else if ((ch === 38 || ch === 124 || ch === 60) && next === ch) {
        i += i + 2 < len && scanSource.charCodeAt(i + 2) === 61 ? 3 : 2;
      } else if (ch === 62 && next === 62) {
        const third = i + 2 < len ? scanSource.charCodeAt(i + 2) : -1;
        i += third === 62 ? (i + 3 < len && scanSource.charCodeAt(i + 3) === 61 ? 4 : 3) : third === 61 ? 3 : 2;
      } else {
        i += next === 61 && ch !== 126 ? 2 : 1;
      }
      advance('@op', true);
      continue;
    }

    // Unrecognized character (e.g. decorator `@` or invalid syntax): conservative fallback
    return true;
  }

  return pendingCandidate || braceStack.length > 0 || parenStack.length > 0 || bracketDepth > 0;
}
