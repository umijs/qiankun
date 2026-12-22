/** A lossless token stream for the CSS names/declarations that isolation rewrites. */
interface Token {
  kind: 'ident' | 'string' | 'function' | 'number' | 'trivia' | 'delimiter';
  text: string;
  value: string;
  substitution?: boolean;
}

const cssWide = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const KEYFRAMES_RE = /^(?:-webkit-|-moz-|-o-)?keyframes$/i;
const ANIMATION_PROP_RE = /^(?:-webkit-|-moz-|-o-)?animation(?:-name)?$/;
// Exact escape pre-filter: catches animation/keyframes and CSS escapes that can decode to
// ASCII letters [a-zA-Z], '-', or line continuations (including full 6-digit hex escapes),
// while skipping Tailwind punctuation escapes (\:, \/, \[, \]) and iconfont PUA escapes (\e600).
const MAY_HAVE_ANIMATION_RE =
  /animation|keyframes|\\(?:[g-z-\r\n\f]|0{0,3}(?:2d|[46][1-9a-f]|[57][0-9a])(?![0-9a-f])|0{4}(?:2d|[46][1-9a-f]|[57][0-9a]))/i;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isCssWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isNameStart(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    code === 95 ||
    code === 45 ||
    code === 92 ||
    code >= 0x80
  );
}

function isNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45 ||
    code === 92 ||
    code >= 0x80
  );
}

function escapeEnd(css: string, start: number): number {
  const len = css.length;
  let i = start + 1;
  if (i >= len) return len;
  const code = css.charCodeAt(i);
  if (isHexDigit(code)) {
    const hexLimit = Math.min(i + 6, len);
    i += 1;
    while (i < hexLimit && isHexDigit(css.charCodeAt(i))) i += 1;
    if (i < len) {
      const ws = css.charCodeAt(i);
      if (ws === 13 && i + 1 < len && css.charCodeAt(i + 1) === 10) return i + 2;
      if (isCssWhitespace(ws)) return i + 1;
    }
    return i;
  }
  if (code === 13 && i + 1 < len && css.charCodeAt(i + 1) === 10) return i + 2;
  return i + 1;
}

function skipString(css: string, start: number, quote: number): number {
  const len = css.length;
  let i = start + 1;
  while (i < len) {
    const code = css.charCodeAt(i);
    if (code === quote) return i + 1;
    i = code === 92 ? escapeEnd(css, i) : i + 1;
  }
  return len;
}

function skipTrivia(css: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const code = css.charCodeAt(i);
    if (isCssWhitespace(code)) {
      i += 1;
    } else if (code === 47 && i + 1 < end && css.charCodeAt(i + 1) === 42) {
      const close = css.indexOf('*/', i + 2);
      if (close === -1 || close + 2 > end) return end;
      i = close + 2;
    } else {
      break;
    }
  }
  return i;
}

/** Skip a balanced `(...)` or `[...]` group, matching only its own delimiter kind. */
function findBalancedEnd(css: string, start: number, openCode: number, closeCode: number): number {
  const len = css.length;
  let depth = 1;
  let i = start + 1;
  while (i < len && depth > 0) {
    const code = css.charCodeAt(i);
    if (code === 92) {
      i = escapeEnd(css, i);
    } else if (code === 47 && i + 1 < len && css.charCodeAt(i + 1) === 42) {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
    } else if (code === 34 || code === 39) {
      i = skipString(css, i, code);
    } else if (code === openCode) {
      depth += 1;
      i += 1;
    } else if (code === closeCode) {
      depth -= 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return depth === 0 ? i : -1;
}

function skipBalanced(css: string, start: number, openCode: number, closeCode: number): number {
  const end = findBalancedEnd(css, start, openCode, closeCode);
  return end === -1 ? css.length : end;
}

function matchNumberEnd(css: string, start: number): number {
  const len = css.length;
  let i = start;
  const first = css.charCodeAt(i);
  if (first === 43 || first === 45) {
    i += 1;
    if (i >= len) return -1;
  }
  let hasDigits = false;
  while (i < len && isDigit(css.charCodeAt(i))) {
    hasDigits = true;
    i += 1;
  }
  if (i < len && css.charCodeAt(i) === 46 && i + 1 < len && isDigit(css.charCodeAt(i + 1))) {
    hasDigits = true;
    i += 2;
    while (i < len && isDigit(css.charCodeAt(i))) i += 1;
  }
  if (!hasDigits) return -1;
  if (i < len) {
    const exp = css.charCodeAt(i);
    if (exp === 101 || exp === 69) {
      let j = i + 1;
      if (j < len && (css.charCodeAt(j) === 43 || css.charCodeAt(j) === 45)) j += 1;
      if (j < len && isDigit(css.charCodeAt(j))) {
        i = j + 1;
        while (i < len && isDigit(css.charCodeAt(i))) i += 1;
      }
    }
  }
  return i;
}

function readIdentEnd(css: string, start: number, end: number): number {
  if (start >= end) return -1;
  if (!isNameStart(css.charCodeAt(start))) return -1;
  if (matchNumberEnd(css, start) !== -1) return -1;
  let i = start;
  while (i < end && isNameChar(css.charCodeAt(i))) {
    i = css.charCodeAt(i) === 92 ? escapeEnd(css, i) : i + 1;
  }
  // An ident immediately followed by '(' is a function token, not a bare ident.
  if (i < end && css.charCodeAt(i) === 40) return -1;
  return Math.min(i, end);
}

function decodeName(name: string): string {
  return name.replace(
    /\\([\da-fA-F]{1,6})(?:\r\n|[\t\n\f\r ])?|\\([^\n\r\f])|\\(?:\r\n|[\n\r\f])/g,
    (_match, hex: string | undefined, escaped: string | undefined) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return String.fromCodePoint(
          code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code,
        );
      }
      return escaped ?? '';
    },
  );
}

function tokenize(css: string): Token[] {
  const tokens: Token[] = [];
  const len = css.length;
  let index = 0;
  while (index < len) {
    const start = index;
    const code = css.charCodeAt(index);
    let kind: Token['kind'] = 'delimiter';
    if (isCssWhitespace(code)) {
      index += 1;
      while (index < len && isCssWhitespace(css.charCodeAt(index))) index += 1;
      kind = 'trivia';
    } else if (code === 47 && index + 1 < len && css.charCodeAt(index + 1) === 42) {
      const end = css.indexOf('*/', index + 2);
      /* v8 ignore next -- callers only slice closed comments into tokenize() */
      index = end === -1 ? len : end + 2;
      kind = 'trivia';
    } else if (code === 34 || code === 39) {
      index = skipString(css, index, code);
      kind = 'string';
    } else {
      const numberEnd = matchNumberEnd(css, index);
      if (numberEnd !== -1) {
        index = numberEnd;
        while (index < len) {
          const c = css.charCodeAt(index);
          if (isNameChar(c) || c === 37) {
            index = c === 92 ? escapeEnd(css, index) : index + 1;
          } else {
            break;
          }
        }
        kind = 'number';
      } else if (isNameStart(code)) {
        while (index < len && isNameChar(css.charCodeAt(index))) {
          index = css.charCodeAt(index) === 92 ? escapeEnd(css, index) : index + 1;
        }
        kind = 'ident';
      } else {
        index += 1;
      }
    }
    const text = css.slice(start, index);
    const raw = kind === 'string' ? text.slice(1, -1) : text;
    tokens.push({ kind, text, value: raw.includes('\\') ? decodeName(raw) : raw });
  }
  // Treat balanced functions and selector brackets as opaque, including commas/braces inside them.
  const grouped: Token[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const isFunction = token.kind === 'ident' && tokens[i + 1]?.text === '(';
    const opening = isFunction ? '(' : token.text;
    if (opening !== '(' && opening !== '[') {
      grouped.push(token);
      continue;
    }
    const closing = opening === '(' ? ')' : ']';
    const fnLower = isFunction ? token.value.toLowerCase() : '';
    let depth = 1;
    let substitution = isFunction && (fnLower === 'var' || fnLower === 'env');
    let end = i + (isFunction ? 2 : 1);
    for (; end < tokens.length && depth > 0; end += 1) {
      const cur = tokens[end];
      if (cur.kind === 'ident' && end + 1 < tokens.length && tokens[end + 1].text === '(') {
        const curLower = cur.value.toLowerCase();
        if (curLower === 'var' || curLower === 'env') substitution = true;
      }
      if (cur.kind !== 'delimiter') continue;
      if (cur.text === opening) depth += 1;
      if (cur.text === closing) depth -= 1;
    }
    grouped.push({
      kind: 'function',
      text: tokens
        .slice(i, end)
        .map((t) => t.text)
        .join(''),
      value: isFunction ? fnLower : opening,
      substitution,
    });
    i = end - 1;
  }
  return grouped;
}

function namespaceName(token: Token, appName: string): void {
  const prefix = `__qk_${appName}_`;
  if (token.value.startsWith(prefix)) return;
  // A hex escape works in both identifiers and strings. Leave the original name's spelling intact.
  const escapedPrefix = prefix.replace(/[^\w-]/gu, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
  token.text =
    token.kind === 'string'
      ? `${token.text[0]}${escapedPrefix}${token.text.slice(1)}`
      : `${escapedPrefix}${token.text}`;
}

const shorthandKeywords = [
  new Set(['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'step-start', 'step-end']),
  new Set(['infinite']),
  new Set(['normal', 'reverse', 'alternate', 'alternate-reverse']),
  new Set(['none', 'forwards', 'backwards', 'both']),
  new Set(['running', 'paused']),
  new Set(['auto']), // duration: a time encountered earlier occupies this slot too
];

function rewriteAnimation(tokens: Token[], shorthand: boolean, appName: string): void {
  let start = 0;
  for (let end = 0; end <= tokens.length; end += 1) {
    if (end < tokens.length && tokens[end].text !== ',') continue;
    const entry = tokens.slice(start, end).filter((token) => token.kind !== 'trivia');
    start = end + 1;
    const important = entry.findIndex((token) => token.text === '!');
    if (important !== -1) entry.splice(important);
    // Substitutions can supply any part of a shorthand, including its name or its commas.
    if (entry.some((token) => token.substitution)) continue;
    if (entry.some((token) => token.kind === 'ident' && cssWide.has(token.value.toLowerCase()))) continue;
    if (!shorthand) {
      if (
        entry.length === 1 &&
        (entry[0].kind === 'string' || (entry[0].kind === 'ident' && entry[0].value.toLowerCase() !== 'none'))
      ) {
        namespaceName(entry[0], appName);
      }
      continue;
    }
    const used = new Set<number>();
    const names: Token[] = [];
    for (const token of entry) {
      if (token.kind === 'function' && ['cubic-bezier', 'steps', 'linear'].includes(token.value)) used.add(0);
      if (token.kind === 'number' && /^[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(token.text)) used.add(1);
      if (token.kind === 'number' && /(?:ms|s)$/i.test(token.value)) used.add(5);
      if (token.kind === 'function' && typeof CSS !== 'undefined') {
        // Let the browser type opaque math values: calc(1s) is a duration, while
        // calc(1s / 1s) is a count. Merely finding a unit in the source cannot distinguish them.
        if (CSS.supports('animation-duration', token.text)) used.add(5);
        else if (CSS.supports('animation-iteration-count', token.text)) used.add(1);
      }
      if (token.kind === 'string') names.push(token);
      if (token.kind !== 'ident') continue;
      const keyword = token.value.toLowerCase();
      const slot = shorthandKeywords.findIndex((keywords) => keywords.has(keyword));
      if (slot !== -1 && !used.has(slot)) {
        used.add(slot);
      } else if (keyword !== 'none') {
        names.push(token);
      }
    }
    // Multiple remaining names are an invalid shorthand; don't make it valid by guessing.
    if (names.length === 1) namespaceName(names[0], appName);
  }
}

/** Rename literal definitions and references independently of other sheets or insertion order. */
export function namespaceAnimations(css: string, appName: string): string {
  // Most sheets contain no animations. Escapes can spell a property or at-rule name, so the
  // pre-filter matches ASCII letter/hyphen/line-continuation escapes while ignoring iconfont PUA
  // and Tailwind punctuation escapes.
  if (!MAY_HAVE_ANIMATION_RE.test(css)) return css;

  const len = css.length;
  const customBlocks: boolean[] = [];
  let chunks: string[] | undefined;
  let lastFlush = 0;
  let segStart = 0;
  let i = 0;

  while (i < len) {
    const code = css.charCodeAt(i);
    if (code === 92) {
      i = escapeEnd(css, i);
      continue;
    }
    if (code === 47 && i + 1 < len && css.charCodeAt(i + 1) === 42) {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }
    if (code === 34 || code === 39) {
      i = skipString(css, i, code);
      continue;
    }
    if (code === 40) {
      i = skipBalanced(css, i, 40, 41);
      continue;
    }
    if (code === 91) {
      i = skipBalanced(css, i, 91, 93);
      continue;
    }
    if (code !== 123 && code !== 125 && code !== 59) {
      i += 1;
      continue;
    }

    const segEnd = i;
    const insideCustom = customBlocks.at(-1) ?? false;
    let isCustom = false;

    if (!insideCustom) {
      const pos = skipTrivia(css, segStart, segEnd);
      if (pos < segEnd) {
        const firstCode = css.charCodeAt(pos);
        if (code === 123) {
          if (firstCode === 64) {
            const kwStart = skipTrivia(css, pos + 1, segEnd);
            const kwEnd = readIdentEnd(css, kwStart, segEnd);
            if (kwEnd !== -1 && kwEnd - kwStart >= 9) {
              const rawKw = css.slice(kwStart, kwEnd);
              const kw = rawKw.includes('\\') ? decodeName(rawKw) : rawKw;
              if (KEYFRAMES_RE.test(kw)) {
                const restSlice = css.slice(kwEnd, segEnd);
                const restTokens = tokenize(restSlice);
                const sig = restTokens.filter((token) => token.kind !== 'trivia');
                if (sig.length === 1) {
                  const name = sig[0];
                  if (
                    name.kind === 'string' ||
                    (name.kind === 'ident' &&
                      !cssWide.has(name.value.toLowerCase()) &&
                      name.value.toLowerCase() !== 'none')
                  ) {
                    const before = name.text;
                    namespaceName(name, appName);
                    if (name.text !== before) {
                      chunks ??= [];
                      chunks.push(css.slice(lastFlush, kwEnd), restTokens.map((t) => t.text).join(''));
                      lastFlush = segEnd;
                    }
                  }
                }
              }
            }
          } else if (firstCode === 45 || firstCode === 92) {
            const identEnd = readIdentEnd(css, pos, segEnd);
            if (identEnd !== -1) {
              const colonPos = skipTrivia(css, identEnd, segEnd);
              if (colonPos < segEnd && css.charCodeAt(colonPos) === 58) {
                if (firstCode === 45 && pos + 1 < identEnd && css.charCodeAt(pos + 1) === 45) {
                  isCustom = true;
                } else {
                  const rawIdent = css.slice(pos, identEnd);
                  if (rawIdent.includes('\\') && decodeName(rawIdent).startsWith('--')) {
                    isCustom = true;
                  }
                }
              }
            }
          }
        } else if (firstCode === 97 || firstCode === 65 || firstCode === 45 || firstCode === 92) {
          const second = pos + 1 < segEnd ? css.charCodeAt(pos + 1) : -1;
          const maybeAnimation =
            firstCode === 92 ||
            ((firstCode === 97 || firstCode === 65) && (second === 110 || second === 78 || second === 92)) ||
            (firstCode === 45 &&
              (second === 119 ||
                second === 87 ||
                second === 109 ||
                second === 77 ||
                second === 111 ||
                second === 79 ||
                second === 92));
          if (maybeAnimation) {
            const identEnd = readIdentEnd(css, pos, segEnd);
            if (identEnd !== -1 && identEnd - pos >= 9) {
              const colonPos = skipTrivia(css, identEnd, segEnd);
              if (colonPos < segEnd && css.charCodeAt(colonPos) === 58) {
                const rawProp = css.slice(pos, identEnd);
                const property = (rawProp.includes('\\') ? decodeName(rawProp) : rawProp).toLowerCase();
                if (ANIMATION_PROP_RE.test(property)) {
                  const valueStart = colonPos + 1;
                  const valueSlice = css.slice(valueStart, segEnd);
                  const valueTokens = tokenize(valueSlice);
                  rewriteAnimation(valueTokens, !property.endsWith('-name'), appName);
                  const rewritten = valueTokens.map((t) => t.text).join('');
                  if (rewritten !== valueSlice) {
                    chunks ??= [];
                    chunks.push(css.slice(lastFlush, valueStart), rewritten);
                    lastFlush = segEnd;
                  }
                }
              }
            }
          }
        }
      }
    }

    if (code === 123) customBlocks.push(insideCustom || isCustom);
    else if (code === 125) customBlocks.pop();

    segStart = i + 1;
    i += 1;
  }

  if (!chunks) return css;
  chunks.push(css.slice(lastFlush));
  return chunks.join('');
}

function matchesScopeRootSlice(css: string, start: number, end: number, scopeRoot: string): boolean {
  if (!scopeRoot) return false;
  const innerStart = skipTrivia(css, start, end);
  if (innerStart >= end) return false;
  if (scopeRoot.charCodeAt(scopeRoot.length - 1) === 92) {
    const selector = tokenize(css.slice(start, end));
    const first = selector.findIndex((part) => part.kind !== 'trivia');
    /* v8 ignore if -- innerStart >= end above already returns false for trivia-only slices */
    if (first === -1) return false;
    let last = selector.length - 1;
    while (last >= first && selector[last].kind === 'trivia') last -= 1;
    return (
      selector
        .slice(first, last + 1)
        .map((part) => part.text)
        .join('') === scopeRoot
    );
  }
  if (!css.startsWith(scopeRoot, innerStart)) return false;
  return skipTrivia(css, innerStart + scopeRoot.length, end) === end;
}

/** Only skip wrapping when every top-level rule is already in this exact scope. */
export function isScopedStyleText(css: string, scopeRoot: string): boolean {
  const len = css.length;
  let i = skipTrivia(css, 0, len);
  if (i >= len) return false;

  while (i < len) {
    if (css.charCodeAt(i) !== 64) return false;
    const kwStart = skipTrivia(css, i + 1, len);
    const kwEnd = readIdentEnd(css, kwStart, len);
    if (kwEnd === -1) return false;
    if (kwEnd - kwStart !== 5 || !css.startsWith('scope', kwStart)) {
      const rawKw = css.slice(kwStart, kwEnd);
      if (!rawKw.includes('\\') || decodeName(rawKw) !== 'scope') return false;
    }

    const parenStart = skipTrivia(css, kwEnd, len);
    if (parenStart >= len || css.charCodeAt(parenStart) !== 40) return false;
    const parenEnd = findBalancedEnd(css, parenStart, 40, 41);
    if (parenEnd === -1) return false;
    if (!matchesScopeRootSlice(css, parenStart + 1, parenEnd - 1, scopeRoot)) return false;

    const braceStart = skipTrivia(css, parenEnd, len);
    if (braceStart >= len || css.charCodeAt(braceStart) !== 123) return false;

    let depth = 1;
    i = braceStart + 1;
    while (i < len && depth > 0) {
      const code = css.charCodeAt(i);
      if (code === 92) {
        i = escapeEnd(css, i);
      } else if (code === 47 && i + 1 < len && css.charCodeAt(i + 1) === 42) {
        const close = css.indexOf('*/', i + 2);
        i = close === -1 ? len : close + 2;
      } else if (code === 34 || code === 39) {
        i = skipString(css, i, code);
      } else if (code === 40) {
        i = skipBalanced(css, i, 40, 41);
      } else if (code === 91) {
        i = skipBalanced(css, i, 91, 93);
      } else if (code === 123) {
        depth += 1;
        i += 1;
      } else if (code === 125) {
        depth -= 1;
        i += 1;
      } else {
        i += 1;
      }
    }
    if (depth !== 0) return false;
    i = skipTrivia(css, i, len);
  }

  return true;
}
