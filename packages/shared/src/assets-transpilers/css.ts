/** A lossless token stream for the CSS names/declarations that isolation rewrites. */
interface Token {
  kind: 'ident' | 'string' | 'function' | 'number' | 'trivia' | 'delimiter';
  text: string;
  value: string;
  substitution?: boolean;
}

export interface CssImportRule {
  start: number;
  end: number;
  raw: string;
  url: string;
  /** `undefined` if no layer; `''` for anonymous `layer`; non-empty string for `layer(name)`. */
  layer?: string;
  /** Inner condition of `supports(...)`, without outer `supports()`. */
  supports?: string;
  /** Trailing media query list, if any. */
  media?: string;
}

const cssWide = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const KEYFRAMES_RE = /^(?:-webkit-|-moz-|-o-)?keyframes$/i;
const ANIMATION_PROP_RE = /^(?:-webkit-|-moz-|-o-)?animation(?:-name)?$/;
// Exact escape pre-filter: catches animation/keyframes and CSS escapes that can decode to
// ASCII letters [a-zA-Z], '-', or line continuations (including full 6-digit hex escapes),
// while skipping Tailwind punctuation escapes (\:, \/, \[, \]) and iconfont PUA escapes (\e600).
const MAY_HAVE_ANIMATION_RE =
  /animation|keyframes|\\(?:[g-z-\r\n\f]|0{0,3}(?:2d|[46][1-9a-f]|[57][0-9a])(?![0-9a-f])|0{4}(?:2d|[46][1-9a-f]|[57][0-9a]))/i;
const MAY_HAVE_IMPORT_RE = /@(?:import|\\)/i;
const MAY_HAVE_URL_RE = /url\(/i;
const MAY_HAVE_HOISTABLE_AT_RULE_RE = /@(?:charset|namespace|layer|font-face|property|\\)/i;
const MAY_HAVE_ROOT_SELECTOR_RE = /:root|\b(?:html|body)\b/i;
const EXEMPT_URL_RE = /^(?:[a-zA-Z][a-zA-Z\d+.-]*:|\/\/|#)/;
const OPAQUE_AT_RULES = new Set([
  'page',
  'counter-style',
  'font-feature-values',
  'font-palette-values',
  'position-try',
  'view-transition',
]);
const LEGACY_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);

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

/** Skip a balanced `(...)`, `[...]`, or `{...}` group, matching only its own delimiter kind. */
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

/** Find matching `}` for a `{` block while skipping nested `(...)`, `[...]`, strings, and comments. */
function findBlockEnd(css: string, braceStart: number): number {
  const len = css.length;
  let depth = 1;
  let i = braceStart + 1;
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
  return depth === 0 ? i : -1;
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
  return i > end ? end : i;
}

/** Read an ident name even when immediately followed by `(`. */
function readNameEnd(css: string, start: number, end: number): number {
  if (start >= end) return -1;
  if (!isNameStart(css.charCodeAt(start))) return -1;
  if (matchNumberEnd(css, start) !== -1) return -1;
  let i = start;
  while (i < end && isNameChar(css.charCodeAt(i))) {
    i = css.charCodeAt(i) === 92 ? escapeEnd(css, i) : i + 1;
  }
  return i > end ? end : i;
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

function readDecodedAtKeyword(css: string, atPos: number, end: number): { keyword: string; kwEnd: number } | null {
  const kwStart = skipTrivia(css, atPos + 1, end);
  const kwEnd = readIdentEnd(css, kwStart, end);
  if (kwEnd === -1) return null;
  const raw = css.slice(kwStart, kwEnd);
  const decoded = raw.includes('\\') ? decodeName(raw) : raw;
  return { keyword: decoded.toLowerCase(), kwEnd };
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
      if (cur.kind === 'ident' && tokens[end + 1]?.text === '(') {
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

function tryRewriteKeyframeHeader(css: string, kwEnd: number, segEnd: number, appName: string): string | null {
  const restSlice = css.slice(kwEnd, segEnd);
  const restTokens = tokenize(restSlice);
  const sig = restTokens.filter((token) => token.kind !== 'trivia');
  if (sig.length !== 1) return null;
  const name = sig[0];
  if (
    name.kind === 'string' ||
    (name.kind === 'ident' && !cssWide.has(name.value.toLowerCase()) && name.value.toLowerCase() !== 'none')
  ) {
    const before = name.text;
    namespaceName(name, appName);
    if (name.text !== before) {
      return restTokens.map((t) => t.text).join('');
    }
  }
  return null;
}

function tryRewriteAnimationDeclaration(
  css: string,
  pos: number,
  segEnd: number,
  appName: string,
): { valueStart: number; rewritten: string } | null {
  const firstCode = css.charCodeAt(pos);
  if (firstCode !== 97 && firstCode !== 65 && firstCode !== 45 && firstCode !== 92) return null;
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
  if (!maybeAnimation) return null;
  const identEnd = readIdentEnd(css, pos, segEnd);
  if (identEnd === -1 || identEnd - pos < 9) return null;
  const colonPos = skipTrivia(css, identEnd, segEnd);
  if (colonPos >= segEnd || css.charCodeAt(colonPos) !== 58) return null;
  const rawProp = css.slice(pos, identEnd);
  const property = (rawProp.includes('\\') ? decodeName(rawProp) : rawProp).toLowerCase();
  if (!ANIMATION_PROP_RE.test(property)) return null;
  const valueStart = colonPos + 1;
  const valueSlice = css.slice(valueStart, segEnd);
  const valueTokens = tokenize(valueSlice);
  rewriteAnimation(valueTokens, !property.endsWith('-name'), appName);
  const rewritten = valueTokens.map((t) => t.text).join('');
  return rewritten !== valueSlice ? { valueStart, rewritten } : null;
}

function isCustomPropertyHeader(css: string, pos: number, segEnd: number): boolean {
  const firstCode = css.charCodeAt(pos);
  if (firstCode !== 45 && firstCode !== 92) return false;
  const identEnd = readIdentEnd(css, pos, segEnd);
  if (identEnd === -1) return false;
  const colonPos = skipTrivia(css, identEnd, segEnd);
  if (colonPos >= segEnd || css.charCodeAt(colonPos) !== 58) return false;
  if (firstCode === 45 && pos + 1 < identEnd && css.charCodeAt(pos + 1) === 45) return true;
  const rawIdent = css.slice(pos, identEnd);
  return rawIdent.includes('\\') && decodeName(rawIdent).startsWith('--');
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
                const rewritten = tryRewriteKeyframeHeader(css, kwEnd, segEnd, appName);
                if (rewritten !== null) {
                  chunks ??= [];
                  chunks.push(css.slice(lastFlush, kwEnd), rewritten);
                  lastFlush = segEnd;
                }
              }
            }
          } else if (isCustomPropertyHeader(css, pos, segEnd)) {
            isCustom = true;
          }
        } else {
          const anim = tryRewriteAnimationDeclaration(css, pos, segEnd, appName);
          if (anim) {
            chunks ??= [];
            chunks.push(css.slice(lastFlush, anim.valueStart), anim.rewritten);
            lastFlush = segEnd;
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

function isUrlFunctionAt(css: string, index: number, len: number): boolean {
  if (index + 3 >= len) return false;
  const c0 = css.charCodeAt(index);
  if (c0 !== 117 && c0 !== 85) return false;
  if (index > 0 && isNameChar(css.charCodeAt(index - 1))) return false;
  const c1 = css.charCodeAt(index + 1);
  const c2 = css.charCodeAt(index + 2);
  return (c1 === 114 || c1 === 82) && (c2 === 108 || c2 === 76) && css.charCodeAt(index + 3) === 40;
}

function extractUrlArgument(css: string, innerStart: number, innerEnd: number): string | null {
  const start = skipTrivia(css, innerStart, innerEnd);
  if (start >= innerEnd) return null;
  const first = css.charCodeAt(start);
  if (first === 34 || first === 39) {
    const strEnd = skipString(css, start, first);
    if (strEnd > innerEnd) return null;
    // Skip url() with URL modifiers (e.g. url("a.png" cross-origin)) — only rewrite plain string url()
    if (skipTrivia(css, strEnd, innerEnd) !== innerEnd) return null;
    const raw = css.slice(start + 1, strEnd - 1);
    return raw.includes('\\') ? decodeName(raw) : raw;
  }
  let end = innerEnd;
  while (end > start && isCssWhitespace(css.charCodeAt(end - 1))) end -= 1;
  if (end <= start) return null;
  const raw = css.slice(start, end);
  return raw.includes('\\') ? decodeName(raw) : raw;
}

function tryResolveUrlCall(css: string, urlStart: number, parenEnd: number, baseURL: string): string | null {
  const rawUrl = extractUrlArgument(css, urlStart + 4, parenEnd - 1);
  if (!rawUrl || EXEMPT_URL_RE.test(rawUrl)) return null;
  try {
    const absoluteUrl = new URL(rawUrl, baseURL).toString();
    return `url("${absoluteUrl}")`;
  } catch {
    return null;
  }
}

/** Advance from right after `@keyword` to the end of an at-statement (`;` inclusive, or before `{` / EOF). */
function skipAtStatementEnd(css: string, start: number, len: number): number {
  let i = start;
  while (i < len) {
    const c = css.charCodeAt(i);
    if (c === 92) {
      i = escapeEnd(css, i);
    } else if (c === 47 && i + 1 < len && css.charCodeAt(i + 1) === 42) {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
    } else if (c === 34 || c === 39) {
      i = skipString(css, i, c);
    } else if (c === 40) {
      i = skipBalanced(css, i, 40, 41);
    } else if (c === 91) {
      i = skipBalanced(css, i, 91, 93);
    } else if (c === 59) {
      return i + 1;
    } else if (c === 123) {
      return i;
    } else {
      i += 1;
    }
  }
  return len;
}

/**
 * Resolve relative CSS `url(...)` values against `baseURL` while skipping comments, strings,
 * attribute brackets, `@namespace` statements (whose URIs are literal namespace identifiers),
 * SVG internal fragments (`#...`), protocol-relative (`//`), and scheme URLs.
 */
export function resolveCssUrls(css: string, baseURL: string): string {
  if (!baseURL || !MAY_HAVE_URL_RE.test(css)) return css;

  const len = css.length;
  let chunks: string[] | undefined;
  let lastFlush = 0;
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
    if (code === 91) {
      i = skipBalanced(css, i, 91, 93);
      continue;
    }
    if (code === 64) {
      const kwInfo = readDecodedAtKeyword(css, i, len);
      if (kwInfo?.keyword === 'namespace') {
        i = skipAtStatementEnd(css, kwInfo.kwEnd, len);
        continue;
      }
      i += 1;
      continue;
    }
    if ((code === 117 || code === 85) && isUrlFunctionAt(css, i, len)) {
      const parenEnd = findBalancedEnd(css, i + 3, 40, 41);
      if (parenEnd !== -1) {
        const replacement = tryResolveUrlCall(css, i, parenEnd, baseURL);
        if (replacement !== null) {
          chunks ??= [];
          chunks.push(css.slice(lastFlush, i), replacement);
          lastFlush = parenEnd;
        }
        i = parenEnd;
        continue;
      }
    }
    i += 1;
  }

  if (!chunks) return css;
  chunks.push(css.slice(lastFlush));
  return chunks.join('');
}

function parseImportConditions(
  css: string,
  start: number,
  end: number,
): { layer?: string; supports?: string; media?: string } {
  let pos = skipTrivia(css, start, end);
  let layer: string | undefined;
  let supports: string | undefined;

  if (pos < end) {
    const nameEnd = readNameEnd(css, pos, end);
    if (nameEnd !== -1) {
      const rawName = css.slice(pos, nameEnd);
      const name = (rawName.includes('\\') ? decodeName(rawName) : rawName).toLowerCase();
      if (name === 'layer') {
        if (nameEnd < end && css.charCodeAt(nameEnd) === 40) {
          const parenEnd = findBalancedEnd(css, nameEnd, 40, 41);
          if (parenEnd !== -1 && parenEnd <= end) {
            layer = css.slice(nameEnd + 1, parenEnd - 1).trim();
            pos = skipTrivia(css, parenEnd, end);
          }
        } else {
          layer = '';
          pos = skipTrivia(css, nameEnd, end);
        }
      }
    }
  }

  if (pos < end) {
    const nameEnd = readNameEnd(css, pos, end);
    if (nameEnd !== -1 && nameEnd < end && css.charCodeAt(nameEnd) === 40) {
      const rawName = css.slice(pos, nameEnd);
      const name = (rawName.includes('\\') ? decodeName(rawName) : rawName).toLowerCase();
      if (name === 'supports') {
        const parenEnd = findBalancedEnd(css, nameEnd, 40, 41);
        if (parenEnd !== -1 && parenEnd <= end) {
          supports = css.slice(nameEnd + 1, parenEnd - 1).trim();
          pos = skipTrivia(css, parenEnd, end);
        }
      }
    }
  }

  let media: string | undefined;
  if (pos < end) {
    const remaining = css.slice(pos, end).trim();
    if (remaining) media = remaining;
  }

  return { layer, supports, media };
}

/**
 * Scan top-level `@import` rules lexically, skipping comments, strings, and nested blocks.
 * Captures `url`, `layer`/`layer(...)`, `supports(...)`, and `<media>` conditions with exact spans.
 */
export function scanCssImports(css: string): CssImportRule[] {
  if (!css.includes('@') || !MAY_HAVE_IMPORT_RE.test(css)) return [];

  const imports: CssImportRule[] = [];
  const len = css.length;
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
    if (code === 123) {
      const blockEnd = findBlockEnd(css, i);
      i = blockEnd === -1 ? len : blockEnd;
      continue;
    }
    if (code !== 64) {
      i += 1;
      continue;
    }

    const atStart = i;
    const kwInfo = readDecodedAtKeyword(css, atStart, len);
    if (!kwInfo || kwInfo.keyword !== 'import') {
      i += 1;
      continue;
    }

    const urlPos = skipTrivia(css, kwInfo.kwEnd, len);
    if (urlPos >= len) break;

    let url: string | null = null;
    let afterUrl = -1;
    const urlFirst = css.charCodeAt(urlPos);
    if (urlFirst === 34 || urlFirst === 39) {
      const strEnd = skipString(css, urlPos, urlFirst);
      const raw = css.slice(urlPos + 1, strEnd - 1);
      url = raw.includes('\\') ? decodeName(raw) : raw;
      afterUrl = strEnd;
    } else if ((urlFirst === 117 || urlFirst === 85) && isUrlFunctionAt(css, urlPos, len)) {
      const parenEnd = findBalancedEnd(css, urlPos + 3, 40, 41);
      if (parenEnd !== -1) {
        url = extractUrlArgument(css, urlPos + 4, parenEnd - 1);
        afterUrl = parenEnd;
      }
    }

    if (url === null || afterUrl === -1) {
      i = kwInfo.kwEnd;
      continue;
    }

    // Advance to terminating `;` (or EOF), stopping before `{` if malformed.
    let cursor = afterUrl;
    let condEnd = len;
    let ruleEnd = len;
    while (cursor < len) {
      const c = css.charCodeAt(cursor);
      if (c === 92) {
        cursor = escapeEnd(css, cursor);
      } else if (c === 47 && cursor + 1 < len && css.charCodeAt(cursor + 1) === 42) {
        const close = css.indexOf('*/', cursor + 2);
        cursor = close === -1 ? len : close + 2;
      } else if (c === 34 || c === 39) {
        cursor = skipString(css, cursor, c);
      } else if (c === 40) {
        cursor = skipBalanced(css, cursor, 40, 41);
      } else if (c === 91) {
        cursor = skipBalanced(css, cursor, 91, 93);
      } else if (c === 59) {
        condEnd = cursor;
        ruleEnd = cursor + 1;
        break;
      } else if (c === 123) {
        condEnd = cursor;
        ruleEnd = cursor;
        break;
      } else {
        cursor += 1;
      }
    }

    const { layer, supports, media } = parseImportConditions(css, afterUrl, condEnd);
    imports.push({
      start: atStart,
      end: ruleEnd,
      raw: css.slice(atStart, ruleEnd),
      url,
      layer,
      supports,
      media,
    });
    i = ruleEnd;
  }

  return imports;
}

/** Format an `@import ... supports(...)` condition for an `@supports <condition> { ... }` rule. */
export function formatSupportsCondition(condition: string): string {
  const trimmed = condition.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('(')) return trimmed;
  if (/^not(?:\s|\(|\/\*)/i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z-]+\s*\(/.test(trimmed)) return trimmed;
  return `(${trimmed})`;
}

// ---------------------------------------------------------------------------
// Root & ancestor selector rewriting (:root / html / body)
// ---------------------------------------------------------------------------

interface ParsedCompound {
  raw: string;
  rawWithoutPseudo: string;
  rootKind: 'html' | 'root' | 'body' | 'root-fn' | null;
  qualifiers: string;
  pseudoElement: string;
  fnKind?: 'is' | 'where';
  fnInner?: string;
  fnAllBranchesRoot?: boolean;
}

function splitTopLevelCommas(selectorList: string): string[] {
  const parts: string[] = [];
  const len = selectorList.length;
  let start = 0;
  let i = 0;
  while (i < len) {
    const code = selectorList.charCodeAt(i);
    if (code === 92) {
      i = escapeEnd(selectorList, i);
    } else if (code === 47 && i + 1 < len && selectorList.charCodeAt(i + 1) === 42) {
      const close = selectorList.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
    } else if (code === 34 || code === 39) {
      i = skipString(selectorList, i, code);
    } else if (code === 40) {
      i = skipBalanced(selectorList, i, 40, 41);
    } else if (code === 91) {
      i = skipBalanced(selectorList, i, 91, 93);
    } else if (code === 44) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  parts.push(selectorList.slice(start));
  return parts;
}

function containsScopePseudo(selector: string): boolean {
  if (!selector.includes(':')) return false;
  const len = selector.length;
  let i = 0;
  while (i < len) {
    const code = selector.charCodeAt(i);
    if (code === 92) {
      i = escapeEnd(selector, i);
    } else if (code === 47 && i + 1 < len && selector.charCodeAt(i + 1) === 42) {
      const close = selector.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
    } else if (code === 34 || code === 39) {
      i = skipString(selector, i, code);
    } else if (code === 91) {
      i = skipBalanced(selector, i, 91, 93);
    } else if (code === 58) {
      if (i + 1 < len && selector.charCodeAt(i + 1) === 58) {
        i += 2;
        continue;
      }
      const nameEnd = readIdentEnd(selector, i + 1, len);
      if (nameEnd !== -1) {
        const raw = selector.slice(i + 1, nameEnd);
        const name = (raw.includes('\\') ? decodeName(raw) : raw).toLowerCase();
        if (name === 'scope') return true;
        i = nameEnd;
        continue;
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  return false;
}

function parseCompound(raw: string): ParsedCompound {
  const len = raw.length;
  let i = 0;
  let rootKind: ParsedCompound['rootKind'] = null;
  let qualifiers = '';
  let pseudoElement = '';
  let rawWithoutPseudo = '';
  let fnKind: 'is' | 'where' | undefined;
  let fnInner: string | undefined;
  let fnAllBranchesRoot: boolean | undefined;

  // Optional type selector at start of compound (including optional namespace prefix `*|html`).
  if (i < len) {
    const first = raw.charCodeAt(i);
    if (first === 42 && i + 1 < len && raw.charCodeAt(i + 1) === 124) {
      // `*|type`
      const typeEnd = readNameEnd(raw, i + 2, len);
      if (typeEnd !== -1) {
        const part = raw.slice(i, typeEnd);
        const tName = raw.slice(i + 2, typeEnd).toLowerCase();
        if (tName === 'html' || tName === 'body') {
          rootKind = tName;
        } else {
          qualifiers += part;
        }
        rawWithoutPseudo += part;
        i = typeEnd;
      } else {
        const part = raw.slice(i, i + 2);
        qualifiers += part;
        rawWithoutPseudo += part;
        i += 2;
      }
    } else if (first === 42 || first === 38) {
      qualifiers += raw[i];
      rawWithoutPseudo += raw[i];
      i += 1;
    } else if (isNameStart(first)) {
      const typeEnd = readNameEnd(raw, i, len);
      if (typeEnd !== -1) {
        if (typeEnd < len && raw.charCodeAt(typeEnd) === 124 && raw.charCodeAt(typeEnd + 1) !== 124) {
          // `ns|type`
          const afterPipe = readNameEnd(raw, typeEnd + 1, len);
          const end = afterPipe === -1 ? typeEnd + 1 : afterPipe;
          const part = raw.slice(i, end);
          qualifiers += part;
          rawWithoutPseudo += part;
          i = end;
        } else {
          const tName = raw.slice(i, typeEnd);
          const lower = (tName.includes('\\') ? decodeName(tName) : tName).toLowerCase();
          if (lower === 'html' || lower === 'body') {
            rootKind = lower;
          } else {
            qualifiers += tName;
          }
          rawWithoutPseudo += tName;
          i = typeEnd;
        }
      }
    }
  }

  let onlySingleFn = i === 0;
  let fnCount = 0;

  while (i < len) {
    const start = i;
    const code = raw.charCodeAt(i);
    if (code === 46 || code === 35) {
      // `.class` or `#id`
      onlySingleFn = false;
      const end = readNameEnd(raw, i + 1, len);
      i = end === -1 ? i + 1 : end;
      const part = raw.slice(start, i);
      if (pseudoElement) {
        pseudoElement += part;
      } else {
        qualifiers += part;
        rawWithoutPseudo += part;
      }
    } else if (code === 91) {
      // `[attr]`
      onlySingleFn = false;
      i = skipBalanced(raw, i, 91, 93);
      const part = raw.slice(start, i);
      if (pseudoElement) {
        pseudoElement += part;
      } else {
        qualifiers += part;
        rawWithoutPseudo += part;
      }
    } else if (code === 58) {
      const isDoubleColon = i + 1 < len && raw.charCodeAt(i + 1) === 58;
      const nameStart = isDoubleColon ? i + 2 : i + 1;
      const nameEnd = readNameEnd(raw, nameStart, len);
      if (nameEnd === -1) {
        onlySingleFn = false;
        if (pseudoElement) {
          pseudoElement += raw[i];
        } else {
          qualifiers += raw[i];
          rawWithoutPseudo += raw[i];
        }
        i += 1;
        continue;
      }
      const rawName = raw.slice(nameStart, nameEnd);
      const lower = (rawName.includes('\\') ? decodeName(rawName) : rawName).toLowerCase();
      const hasParen = nameEnd < len && raw.charCodeAt(nameEnd) === 40;
      const partEnd = hasParen ? skipBalanced(raw, nameEnd, 40, 41) : nameEnd;
      const part = raw.slice(start, partEnd);

      if (pseudoElement || isDoubleColon || (!hasParen && LEGACY_PSEUDO_ELEMENTS.has(lower))) {
        onlySingleFn = false;
        pseudoElement += part;
      } else if (!hasParen && lower === 'root') {
        onlySingleFn = false;
        if (rootKind === null) rootKind = 'root';
        rawWithoutPseudo += part;
      } else if (hasParen && (lower === 'is' || lower === 'where') && onlySingleFn && fnCount === 0) {
        fnCount += 1;
        fnKind = lower;
        fnInner = raw.slice(nameEnd + 1, partEnd - 1);
        qualifiers += part;
        rawWithoutPseudo += part;
      } else {
        onlySingleFn = false;
        qualifiers += part;
        rawWithoutPseudo += part;
      }
      i = partEnd;
    } else if (code === 47 && i + 1 < len && raw.charCodeAt(i + 1) === 42) {
      const close = raw.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
    } else {
      onlySingleFn = false;
      if (pseudoElement) {
        pseudoElement += raw[i];
      } else {
        qualifiers += raw[i];
        rawWithoutPseudo += raw[i];
      }
      i += 1;
    }
  }

  if (onlySingleFn && fnCount === 1 && fnKind && fnInner !== undefined && MAY_HAVE_ROOT_SELECTOR_RE.test(fnInner)) {
    const branches = splitTopLevelCommas(fnInner);
    let anyRoot = false;
    let allRoot = true;
    for (const branch of branches) {
      const parsed = parseComplexSelector(branch);
      const isBranchRoot = parsed !== null && parsed.compounds.length > 0 && parsed.compounds[0].rootKind !== null;
      if (isBranchRoot) anyRoot = true;
      else allRoot = false;
    }
    if (anyRoot) {
      rootKind = 'root-fn';
      fnAllBranchesRoot = allRoot;
    }
  }

  return { raw, rawWithoutPseudo, rootKind, qualifiers, pseudoElement, fnKind, fnInner, fnAllBranchesRoot };
}

interface ParsedComplexSelector {
  leadingTrivia: string;
  trailingTrivia: string;
  compounds: ParsedCompound[];
  combinators: string[];
  compoundOffsets: Array<{ start: number; end: number }>;
}

function parseComplexSelector(sel: string): ParsedComplexSelector | null {
  const len = sel.length;
  const start = skipTrivia(sel, 0, len);
  if (start >= len) return null;

  let end = len;
  while (end > start && isCssWhitespace(sel.charCodeAt(end - 1))) end -= 1;
  // Also preserve trailing comments as trailingTrivia if any
  const leadingTrivia = sel.slice(0, start);
  const compounds: ParsedCompound[] = [];
  const combinators: string[] = [];
  const compoundOffsets: Array<{ start: number; end: number }> = [];

  let i = start;
  while (i < end) {
    const compStart = i;
    while (i < end) {
      const code = sel.charCodeAt(i);
      if (code === 92) {
        i = escapeEnd(sel, i);
      } else if (code === 47 && i + 1 < end && sel.charCodeAt(i + 1) === 42) {
        const close = sel.indexOf('*/', i + 2);
        const afterComment = close === -1 || close + 2 > end ? end : close + 2;
        // A comment between two compounds acts like trivia; check if it's followed by combinator/end.
        i = afterComment;
      } else if (code === 34 || code === 39) {
        i = skipString(sel, i, code);
      } else if (code === 40) {
        i = skipBalanced(sel, i, 40, 41);
      } else if (code === 91) {
        i = skipBalanced(sel, i, 91, 93);
      } else if (isCssWhitespace(code) || code === 62 || code === 43 || code === 126) {
        break;
      } else if (code === 124 && i + 1 < end && sel.charCodeAt(i + 1) === 124) {
        break;
      } else {
        i += 1;
      }
    }

    if (i === compStart) return null;
    compounds.push(parseCompound(sel.slice(compStart, i)));
    compoundOffsets.push({ start: compStart, end: i });

    const afterComp = skipTrivia(sel, i, end);
    if (afterComp >= end) {
      break;
    }

    const combCode = sel.charCodeAt(afterComp);
    if (combCode === 62 || combCode === 43 || combCode === 126) {
      combinators.push(sel[afterComp]);
      i = skipTrivia(sel, afterComp + 1, end);
    } else if (combCode === 124 && afterComp + 1 < end && sel.charCodeAt(afterComp + 1) === 124) {
      combinators.push('||');
      i = skipTrivia(sel, afterComp + 2, end);
    } else {
      combinators.push(' ');
      i = afterComp;
    }
  }

  const lastEnd = compoundOffsets.at(-1)?.end ?? end;
  const trailingTrivia = sel.slice(lastEnd);
  return { leadingTrivia, trailingTrivia, compounds, combinators, compoundOffsets };
}

function rewriteComplexSelector(sel: string): string {
  if (!MAY_HAVE_ROOT_SELECTOR_RE.test(sel) || containsScopePseudo(sel)) return sel;

  const parsed = parseComplexSelector(sel);
  if (!parsed || parsed.compounds.length === 0) return sel;

  const { leadingTrivia, trailingTrivia, compounds, combinators, compoundOffsets } = parsed;
  const c0 = compounds[0];
  if (c0.rootKind === null) return sel;

  // Detect leading root chain: either single root (`html`/`:root`/`body`/`:is(...)`) or `html/root [>| ] body`.
  let lastRootIdx = 0;
  if (
    (c0.rootKind === 'html' || c0.rootKind === 'root') &&
    compounds.length >= 2 &&
    (combinators[0] === ' ' || combinators[0] === '>') &&
    compounds[1].rootKind === 'body'
  ) {
    lastRootIdx = 1;
  }

  const hasFollowing = lastRootIdx < compounds.length - 1;
  const followingComb = hasFollowing ? combinators[lastRootIdx] : null;
  if (hasFollowing && followingComb !== ' ' && followingComb !== '>') {
    return sel;
  }

  const tail = hasFollowing
    ? sel.slice(compoundOffsets[lastRootIdx + 1].start, compoundOffsets[compounds.length - 1].end)
    : '';
  const combJoin = followingComb === '>' ? ' > ' : ' ';

  // Functional pseudo-class root (`:where(:root, :host)`, `:is(html.dark, html[data-theme="dark"]) .card`)
  if (c0.rootKind === 'root-fn' && c0.fnKind && c0.fnInner !== undefined) {
    if (!hasFollowing) {
      const rewrittenInner = rewriteRootSelectors(c0.fnInner);
      if (rewrittenInner === c0.fnInner) return sel;
      return `${leadingTrivia}:${c0.fnKind}(${rewrittenInner})${c0.pseudoElement}${trailingTrivia}`;
    }
    if (c0.fnAllBranchesRoot) {
      return `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${combJoin}${tail}${trailingTrivia}`;
    }
    return sel;
  }

  // Two-part root chain: `html [>] body` / `:root [>] body`
  if (lastRootIdx === 1) {
    const c1 = compounds[1];
    const midJoin = combinators[0] === '>' ? ' > ' : ' ';
    if (!c0.qualifiers && !c1.qualifiers) {
      const base = `:scope${c1.pseudoElement}`;
      return hasFollowing
        ? `${leadingTrivia}:scope${combJoin}${tail}${trailingTrivia}`
        : `${leadingTrivia}${base}${trailingTrivia}`;
    }
    if (!c1.qualifiers) {
      return hasFollowing
        ? `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${combJoin}${tail}${trailingTrivia}`
        : `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${c1.pseudoElement}${trailingTrivia}`;
    }
    const ancestorPrefix = `${c0.rawWithoutPseudo}${midJoin}${c1.rawWithoutPseudo}`;
    const localPrefix = c0.qualifiers
      ? `${c0.rawWithoutPseudo} :where(:scope)${c1.qualifiers}`
      : `:scope${c1.qualifiers}`;
    return hasFollowing
      ? `${leadingTrivia}${ancestorPrefix} :where(:scope)${combJoin}${tail}, ${localPrefix}${combJoin}${tail}${trailingTrivia}`
      : `${leadingTrivia}${ancestorPrefix} :where(:scope)${c1.pseudoElement}, ${localPrefix}${c1.pseudoElement}${trailingTrivia}`;
  }

  // Single root compound (`:root`, `html`, `body`, optionally qualified)
  if (!c0.qualifiers) {
    if (!hasFollowing) {
      return `${leadingTrivia}:scope${c0.pseudoElement}${trailingTrivia}`;
    }
    if (followingComb === '>' || c0.rootKind === 'body') {
      return `${leadingTrivia}:scope${combJoin}${tail}${trailingTrivia}`;
    }
    return `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope) ${tail}${trailingTrivia}`;
  }

  if (c0.rootKind === 'body') {
    return hasFollowing
      ? `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${combJoin}${tail}, :scope${c0.qualifiers}${combJoin}${tail}${trailingTrivia}`
      : `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${c0.pseudoElement}, :scope${c0.qualifiers}${c0.pseudoElement}${trailingTrivia}`;
  }

  // Qualified `html` or `:root` (e.g. `html.dark`, `html[data-theme="dark"]`, `:root.dark`)
  return hasFollowing
    ? `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${combJoin}${tail}${trailingTrivia}`
    : `${leadingTrivia}${c0.rawWithoutPseudo} :where(:scope)${c0.pseudoElement}${trailingTrivia}`;
}

/**
 * Rewrite `:root` / `html` / `body` selectors for CSS Cascading Level 6 `@scope`:
 * - Standalone roots (`:root`, `html`, `body`) map to `:scope`.
 * - Ancestor state selectors (`html.dark .card`, `:root.dark`, `html[data-theme="dark"] .btn`)
 *   map to external-ancestor matching (`html.dark :where(:scope) .card`, `:root.dark :where(:scope)`),
 *   preserving selector specificity and matching both the app container and portals.
 */
export function rewriteRootSelectors(selectorList: string): string {
  if (!MAY_HAVE_ROOT_SELECTOR_RE.test(selectorList)) return selectorList;
  const parts = splitTopLevelCommas(selectorList);
  let changed = false;
  for (let i = 0; i < parts.length; i += 1) {
    const rewritten = rewriteComplexSelector(parts[i]);
    if (rewritten !== parts[i]) {
      parts[i] = rewritten;
      changed = true;
    }
  }
  return changed ? parts.join(',') : selectorList;
}

// ---------------------------------------------------------------------------
// Single-pass stylesheet & rule transformation
// ---------------------------------------------------------------------------

export interface TransformCssOptions {
  appName: string;
  baseURL?: string;
  hoistTopLevel: boolean;
}

export interface TransformCssResult {
  hoisted: string;
  body: string;
}

type BlockKind = 'rules' | 'style' | 'opaque';

/**
 * Single-pass lexical CSS transformer for runtime `@scope` isolation:
 * - Hoists top-level `@charset`, `@namespace`, statement `@layer ...;`, `@font-face`, and `@property`
 *   outside `@scope` while preserving comments/strings and resolving URLs inside hoisted blocks.
 * - Resolves relative `url(...)` against `baseURL` (exempting `#fragment`, `//`, and scheme URLs).
 * - Rewrites `:root` / `html` / `body` and ancestor state selectors for `@scope`.
 * - Namespaces `@keyframes` and `animation`/`animation-name` declarations.
 *
 * Short-circuits with zero allocations when none of the active pre-filters match.
 */
export function transformCssForScope(css: string, opts: TransformCssOptions): TransformCssResult {
  const { appName, baseURL, hoistTopLevel } = opts;
  const needUrl = Boolean(baseURL) && MAY_HAVE_URL_RE.test(css);
  const needHoist = hoistTopLevel && css.includes('@') && MAY_HAVE_HOISTABLE_AT_RULE_RE.test(css);
  const needRoot = MAY_HAVE_ROOT_SELECTOR_RE.test(css);
  const needAnim = MAY_HAVE_ANIMATION_RE.test(css);

  if (!needUrl && !needHoist && !needRoot && !needAnim) {
    return { hoisted: '', body: css };
  }

  const len = css.length;
  const blockStack: BlockKind[] = [];
  let charsets: string[] | undefined;
  let namespaces: string[] | undefined;
  let layerStatements: string[] | undefined;
  let fontFaces: string[] | undefined;
  let properties: string[] | undefined;

  let chunks: string[] | undefined;
  let lastFlush = 0;
  let segStart = 0;
  let seenRuleBlock = false;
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
    if (code === 91) {
      i = skipBalanced(css, i, 91, 93);
      continue;
    }
    // Handle top-level `@charset` and `@namespace` immediately upon seeing `@`, before scanning
    // their body — `@namespace` URIs are literal namespace identifiers and must never be resolved
    // against `baseURL` (which would also advance `lastFlush` ahead of the statement start).
    if (code === 64 && blockStack.length === 0 && skipTrivia(css, segStart, i) === i) {
      const kwInfo = readDecodedAtKeyword(css, i, len);
      if (kwInfo && (kwInfo.keyword === 'charset' || kwInfo.keyword === 'namespace')) {
        const stmtEnd = skipAtStatementEnd(css, kwInfo.kwEnd, len);
        if (needHoist && stmtEnd > i && css.charCodeAt(stmtEnd - 1) === 59) {
          const stmt = css.slice(i, stmtEnd);
          if (kwInfo.keyword === 'charset') (charsets ??= []).push(stmt);
          else (namespaces ??= []).push(stmt);
          chunks ??= [];
          chunks.push(css.slice(lastFlush, i));
          lastFlush = stmtEnd;
        }
        segStart = stmtEnd;
        i = stmtEnd;
        continue;
      }
    }
    if (needUrl && (code === 117 || code === 85) && isUrlFunctionAt(css, i, len)) {
      const parenEnd = findBalancedEnd(css, i + 3, 40, 41);
      if (parenEnd !== -1) {
        const replacement = tryResolveUrlCall(css, i, parenEnd, baseURL!);
        if (replacement !== null) {
          chunks ??= [];
          chunks.push(css.slice(lastFlush, i), replacement);
          lastFlush = parenEnd;
        }
        i = parenEnd;
        continue;
      }
    }
    if (code === 40) {
      const parenEnd = findBalancedEnd(css, i, 40, 41);
      if (parenEnd === -1) {
        i = len;
        continue;
      }
      // Handle nested `url(...)` inside value functions like `image-set(url("./a.png") 1x)`.
      if (needUrl) {
        const inner = css.slice(i + 1, parenEnd - 1);
        if (MAY_HAVE_URL_RE.test(inner)) {
          const resolvedInner = resolveCssUrls(inner, baseURL!);
          if (resolvedInner !== inner) {
            chunks ??= [];
            chunks.push(css.slice(lastFlush, i + 1), resolvedInner);
            lastFlush = parenEnd - 1;
          }
        }
      }
      i = parenEnd;
      continue;
    }
    if (code !== 123 && code !== 125 && code !== 59) {
      i += 1;
      continue;
    }

    const segEnd = i;
    const currentKind: BlockKind = blockStack.at(-1) ?? 'rules';

    if (currentKind === 'opaque') {
      if (code === 123) blockStack.push('opaque');
      else if (code === 125) blockStack.pop();
      segStart = i + 1;
      i += 1;
      continue;
    }

    const pos = skipTrivia(css, segStart, segEnd);

    if (code === 123) {
      // Opening `{`: either an at-rule block, a custom-property block, or a style rule selector list.
      let nextKind: BlockKind = 'style';
      if (pos < segEnd) {
        const firstCode = css.charCodeAt(pos);
        if (firstCode === 64) {
          const kwInfo = readDecodedAtKeyword(css, pos, segEnd);
          if (kwInfo) {
            const { keyword, kwEnd } = kwInfo;
            if (needHoist && blockStack.length === 0 && (keyword === 'font-face' || keyword === 'property')) {
              const blockEnd = findBlockEnd(css, i);
              if (blockEnd !== -1) {
                let hoistedBlock = css.slice(pos, blockEnd);
                if (needUrl) hoistedBlock = resolveCssUrls(hoistedBlock, baseURL!);
                if (keyword === 'font-face') (fontFaces ??= []).push(hoistedBlock);
                else (properties ??= []).push(hoistedBlock);
                chunks ??= [];
                chunks.push(css.slice(lastFlush, pos));
                lastFlush = blockEnd;
                segStart = blockEnd;
                i = blockEnd;
                continue;
              }
            }
            if (KEYFRAMES_RE.test(keyword)) {
              if (needAnim) {
                const rewritten = tryRewriteKeyframeHeader(css, kwEnd, segEnd, appName);
                if (rewritten !== null) {
                  chunks ??= [];
                  chunks.push(css.slice(lastFlush, kwEnd), rewritten);
                  lastFlush = segEnd;
                }
              }
              nextKind = 'opaque';
            } else if (keyword === 'font-face' || keyword === 'property' || OPAQUE_AT_RULES.has(keyword)) {
              nextKind = 'opaque';
            } else {
              nextKind = 'rules';
            }
          } else {
            nextKind = 'rules';
          }
        } else if (isCustomPropertyHeader(css, pos, segEnd)) {
          nextKind = 'opaque';
        } else if (needRoot && lastFlush <= pos) {
          const selectorSlice = css.slice(pos, segEnd);
          const rewritten = rewriteRootSelectors(selectorSlice);
          if (rewritten !== selectorSlice) {
            chunks ??= [];
            chunks.push(css.slice(lastFlush, pos), rewritten);
            lastFlush = segEnd;
          }
        }
      }
      if (blockStack.length === 0) seenRuleBlock = true;
      blockStack.push(nextKind);
      segStart = i + 1;
      i += 1;
      continue;
    }

    // `;` or `}`
    // Only hoist top-level statement `@layer ...;` while no rule block that can declare a layer has
    // been encountered yet — hoisting a later `@layer utilities;` ahead of an earlier `@layer base {}`
    // would invert cascade priority.
    if (
      code === 59 &&
      needHoist &&
      !seenRuleBlock &&
      blockStack.length === 0 &&
      pos < segEnd &&
      css.charCodeAt(pos) === 64
    ) {
      const kwInfo = readDecodedAtKeyword(css, pos, segEnd);
      if (kwInfo?.keyword === 'layer') {
        const stmtEnd = i + 1;
        const stmt = css.slice(pos, stmtEnd);
        (layerStatements ??= []).push(stmt);
        chunks ??= [];
        chunks.push(css.slice(lastFlush, pos));
        lastFlush = stmtEnd;
        segStart = stmtEnd;
        i = stmtEnd;
        continue;
      }
    }

    if (needAnim && pos < segEnd && lastFlush <= pos) {
      const anim = tryRewriteAnimationDeclaration(css, pos, segEnd, appName);
      if (anim) {
        chunks ??= [];
        chunks.push(css.slice(lastFlush, anim.valueStart), anim.rewritten);
        lastFlush = segEnd;
      }
    }

    if (code === 125) blockStack.pop();
    segStart = i + 1;
    i += 1;
  }

  let body = css;
  if (chunks) {
    chunks.push(css.slice(lastFlush));
    body = chunks.join('');
  }

  const hoistedParts: string[] = [];
  if (charsets) hoistedParts.push(...charsets);
  if (namespaces) hoistedParts.push(...namespaces);
  if (layerStatements) hoistedParts.push(...layerStatements);
  if (fontFaces) hoistedParts.push(...fontFaces);
  if (properties) hoistedParts.push(...properties);

  return { hoisted: hoistedParts.join('\n'), body };
}

/**
 * Determine whether a single CSS rule (for `CSSStyleSheet.insertRule`) must remain at top level
 * outside `@scope` (`@font-face`, `@namespace`, `@property`, or statement `@layer a, b;`).
 */
export function isGlobalOnlyCssRule(ruleText: string): boolean {
  const len = ruleText.length;
  const pos = skipTrivia(ruleText, 0, len);
  if (pos >= len || ruleText.charCodeAt(pos) !== 64) return false;
  const kwInfo = readDecodedAtKeyword(ruleText, pos, len);
  if (!kwInfo) return false;
  const { keyword, kwEnd } = kwInfo;
  if (keyword === 'font-face' || keyword === 'namespace' || keyword === 'property' || keyword === 'charset') {
    return true;
  }
  if (keyword === 'layer') {
    // Statement `@layer a, b;` has no `{` block; block `@layer base { ... }` must be scoped.
    let i = kwEnd;
    while (i < len) {
      const code = ruleText.charCodeAt(i);
      if (code === 92) {
        i = escapeEnd(ruleText, i);
      } else if (code === 47 && i + 1 < len && ruleText.charCodeAt(i + 1) === 42) {
        const close = ruleText.indexOf('*/', i + 2);
        i = close === -1 ? len : close + 2;
      } else if (code === 34 || code === 39) {
        i = skipString(ruleText, i, code);
      } else if (code === 123) {
        return false;
      } else if (code === 59) {
        return true;
      } else {
        i += 1;
      }
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Scope boundary detection (supports both `@scope (root)` and donut `@scope (root) to (limit)`)
// ---------------------------------------------------------------------------

function matchesScopeRootSlice(css: string, start: number, end: number, scopeSelector: string): boolean {
  if (!scopeSelector) return false;
  const innerStart = skipTrivia(css, start, end);
  if (innerStart >= end) return false;
  if (scopeSelector.charCodeAt(scopeSelector.length - 1) === 92) {
    const selector = tokenize(css.slice(start, end));
    const first = selector.findIndex((part) => part.kind !== 'trivia');
    if (first === -1) return false;
    let last = selector.length - 1;
    while (last >= first && selector[last].kind === 'trivia') last -= 1;
    return (
      selector
        .slice(first, last + 1)
        .map((part) => part.text)
        .join('') === scopeSelector
    );
  }
  if (!css.startsWith(scopeSelector, innerStart)) return false;
  return skipTrivia(css, innerStart + scopeSelector.length, end) === end;
}

/** Only skip wrapping when every top-level rule is already in this exact scope (and limit, if any). */
export function isScopedStyleText(css: string, scopeRoot: string, scopeLimit?: string): boolean {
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
      const decodedKw = rawKw.includes('\\') ? decodeName(rawKw) : rawKw;
      if (decodedKw.toLowerCase() !== 'scope') return false;
    }

    const parenStart = skipTrivia(css, kwEnd, len);
    if (parenStart >= len || css.charCodeAt(parenStart) !== 40) return false;
    const parenEnd = findBalancedEnd(css, parenStart, 40, 41);
    if (parenEnd === -1) return false;
    if (!matchesScopeRootSlice(css, parenStart + 1, parenEnd - 1, scopeRoot)) return false;

    let afterHeader = skipTrivia(css, parenEnd, len);
    if (scopeLimit) {
      const toEnd = readIdentEnd(css, afterHeader, len);
      if (toEnd === -1) return false;
      const rawTo = css.slice(afterHeader, toEnd);
      const toWord = (rawTo.includes('\\') ? decodeName(rawTo) : rawTo).toLowerCase();
      if (toWord !== 'to') return false;
      const limitParenStart = skipTrivia(css, toEnd, len);
      if (limitParenStart >= len || css.charCodeAt(limitParenStart) !== 40) return false;
      const limitParenEnd = findBalancedEnd(css, limitParenStart, 40, 41);
      if (limitParenEnd === -1) return false;
      if (!matchesScopeRootSlice(css, limitParenStart + 1, limitParenEnd - 1, scopeLimit)) return false;
      afterHeader = skipTrivia(css, limitParenEnd, len);
    }

    if (afterHeader >= len || css.charCodeAt(afterHeader) !== 123) return false;

    const blockEnd = findBlockEnd(css, afterHeader);
    if (blockEnd === -1) return false;
    i = skipTrivia(css, blockEnd, len);
  }

  return true;
}

export function formatScopePrelude(scopeRoot: string, scopeLimit?: string): string {
  return scopeLimit ? `@scope (${scopeRoot}) to (${scopeLimit})` : `@scope (${scopeRoot})`;
}
