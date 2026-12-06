/** A lossless token stream for the CSS names/declarations that isolation rewrites. */
interface Token {
  kind: 'ident' | 'string' | 'function' | 'number' | 'trivia' | 'delimiter';
  text: string;
  value: string;
  substitution?: boolean;
}

const nameStart = /[a-zA-Z_\-\u0080-\uFFFF\\]/;
const nameChar = /[\w\-\u0080-\uFFFF\\]/;
const cssWhitespace = /[\t\n\f\r ]/;
const numberToken = /[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?/y;
const hexEscape = /[\da-fA-F]{1,6}(?:\r\n|[\t\n\f\r ])?/y;
const cssWide = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

function escapeEnd(css: string, start: number): number {
  hexEscape.lastIndex = start + 1;
  const hex = hexEscape.exec(css);
  return hex ? start + 1 + hex[0].length : Math.min(start + 2, css.length);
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
  let index = 0;
  while (index < css.length) {
    const start = index;
    const char = css[index];
    let kind: Token['kind'] = 'delimiter';
    if (cssWhitespace.test(char)) {
      while (index < css.length && cssWhitespace.test(css[index])) index += 1;
      kind = 'trivia';
    } else if (css.startsWith('/*', index)) {
      const end = css.indexOf('*/', index + 2);
      index = end === -1 ? css.length : end + 2;
      kind = 'trivia';
    } else if (char === '"' || char === "'") {
      index += 1;
      while (index < css.length && css[index] !== char) {
        index = css[index] === '\\' ? escapeEnd(css, index) : index + 1;
      }
      if (index < css.length) index += 1;
      kind = 'string';
    } else {
      numberToken.lastIndex = index;
      const number = numberToken.exec(css);
      if (number) {
        index += number[0].length;
        while (index < css.length && (nameChar.test(css[index]) || css[index] === '%')) {
          index = css[index] === '\\' ? escapeEnd(css, index) : index + 1;
        }
        kind = 'number';
      } else if (nameStart.test(char)) {
        while (index < css.length && nameChar.test(css[index])) {
          index = css[index] === '\\' ? escapeEnd(css, index) : index + 1;
        }
        kind = 'ident';
      } else {
        index += 1;
      }
    }
    const text = css.slice(start, index);
    tokens.push({ kind, text, value: decodeName(kind === 'string' ? text.slice(1, -1) : text) });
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
    let depth = 1;
    let substitution = isFunction && ['var', 'env'].includes(token.value.toLowerCase());
    let end = i + (isFunction ? 2 : 1);
    for (; end < tokens.length && depth > 0; end += 1) {
      if (
        tokens[end].kind === 'ident' &&
        ['var', 'env'].includes(tokens[end].value.toLowerCase()) &&
        tokens[end + 1]?.text === '('
      )
        substitution = true;
      if (tokens[end].kind !== 'delimiter') continue;
      if (tokens[end].text === opening) depth += 1;
      if (tokens[end].text === (opening === '(' ? ')' : ']')) depth -= 1;
    }
    grouped.push({
      kind: 'function',
      text: tokens
        .slice(i, end)
        .map((t) => t.text)
        .join(''),
      value: isFunction ? token.value.toLowerCase() : opening,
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
  // Most sheets contain no animations. Escapes require tokenization because they can spell a
  // property or at-rule name, but ordinary unrelated CSS does not need a token allocation pass.
  if (!/animation|keyframes|\\/i.test(css)) return css;
  const tokens = tokenize(css);
  let start = 0;
  const customBlocks: boolean[] = [];
  for (let end = 0; end < tokens.length; end += 1) {
    const delimiter = tokens[end].text;
    if (tokens[end].kind !== 'delimiter' || !['{', '}', ';'].includes(delimiter)) continue;
    const segment = tokens.slice(start, end);
    const significant = segment.filter((token) => token.kind !== 'trivia');
    const isCustom =
      significant[0]?.kind === 'ident' && significant[0].value.startsWith('--') && significant[1]?.text === ':';
    const insideCustom = customBlocks.at(-1) ?? false;
    if (!insideCustom && !isCustom) {
      if (
        delimiter === '{' &&
        significant[0]?.text === '@' &&
        significant[1]?.kind === 'ident' &&
        /^(?:-webkit-|-moz-|-o-)?keyframes$/i.test(significant[1].value)
      ) {
        const name = significant[2];
        if (
          significant.length === 3 &&
          (name.kind === 'string' ||
            (name.kind === 'ident' && !cssWide.has(name.value.toLowerCase()) && name.value.toLowerCase() !== 'none'))
        )
          namespaceName(name, appName);
      } else if (delimiter !== '{' && significant[0]?.kind === 'ident' && significant[1]?.text === ':') {
        const property = significant[0].value.toLowerCase();
        if (/^(?:-webkit-|-moz-|-o-)?animation(?:-name)?$/.test(property)) {
          const colon = segment.indexOf(significant[1]);
          rewriteAnimation(segment.slice(colon + 1), !property.endsWith('-name'), appName);
        }
      }
    }
    if (delimiter === '{') customBlocks.push(insideCustom || isCustom);
    if (delimiter === '}') customBlocks.pop();
    start = end + 1;
  }
  return tokens.map((token) => token.text).join('');
}

function matchesScopeRoot(token: Token | undefined, scopeRoot: string): boolean {
  if (token?.value !== '(' || !token.text.endsWith(')')) return false;
  const selector = tokenize(token.text.slice(1, -1));
  // Only boundary trivia is insignificant: selector combinators and quoted spaces must survive.
  const first = selector.findIndex((part) => part.kind !== 'trivia');
  let last = selector.length - 1;
  while (last >= first && selector[last]?.kind === 'trivia') last -= 1;
  return (
    first !== -1 &&
    selector
      .slice(first, last + 1)
      .map((part) => part.text)
      .join('') === scopeRoot
  );
}

/** Only skip wrapping when every top-level rule is already in this exact scope. */
export function isScopedStyleText(css: string, scopeRoot: string): boolean {
  if (!css.includes('@scope')) return false;
  const tokens = tokenize(css).filter((token) => token.kind !== 'trivia');
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (depth === 0) {
      if (
        token.text !== '@' ||
        tokens[i + 1]?.value !== 'scope' ||
        !matchesScopeRoot(tokens[i + 2], scopeRoot) ||
        tokens[i + 3]?.text !== '{'
      )
        return false;
      depth = 1;
      i += 3;
    } else if (token.kind === 'delimiter') {
      if (token.text === '{') depth += 1;
      if (token.text === '}') depth -= 1;
    }
  }
  return tokens.length > 0 && depth === 0;
}
