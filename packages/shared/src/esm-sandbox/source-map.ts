/**
 * @author Kuitos
 * @since 2026-07-04
 * Keep the pre-existing sourceMappingURL of a rewritten module meaningful (RFC §15):
 * - inline data: maps get their line mappings shifted by the injected header lines and their sources absolutized
 * - external map URLs are stripped in v1, a shifted-but-kept map would be more misleading than none
 */

type RawSourceMap = {
  version: number;
  sources?: Array<string | null>;
  sourceRoot?: string;
  mappings?: string;
  [key: string]: unknown;
};

export type TrailingSourceMappingUrl = {
  start: number;
  end: number;
  url: string;
};

export type PreparedInlineSourceMap = {
  render: (injectedLines: number) => string;
};

type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };
type Uint8ArrayConstructorWithBase64 = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array;
};

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();
const uint8ArrayCtor = Uint8Array as Uint8ArrayConstructorWithBase64;

const decodeBase64 = (input: string): string => {
  const fromBase64 = uint8ArrayCtor.fromBase64;
  /* v8 ignore else -- Uint8Array.fromBase64 is native in Chromium 149 */
  if (typeof fromBase64 === 'function') {
    return utf8Decoder.decode(fromBase64.call(Uint8Array, input));
  }
  /* v8 ignore start -- legacy browser / Node Buffer base64 fallback */
  if (typeof atob === 'function') {
    // atob returns a binary string; decode it as UTF-8 in one native pass (dev source maps can be large)
    const binary = atob(input);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return utf8Decoder.decode(bytes);
  }
  const nodeBuffer = (globalThis as { Buffer?: { from(i: string, e: string): { toString(e: string): string } } })
    .Buffer;
  return nodeBuffer!.from(input, 'base64').toString('utf-8');
  /* v8 ignore stop */
};

const encodeBase64 = (input: string): string => {
  const bytes = utf8Encoder.encode(input) as Uint8ArrayWithBase64;
  /* v8 ignore else -- Uint8Array.prototype.toBase64 is native in Chromium 149 */
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  /* v8 ignore start -- legacy browser / Node Buffer base64 fallback */
  if (typeof btoa === 'function') {
    let binary = '';
    // chunk to keep String.fromCharCode.apply within the argument-count limit
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
    }
    return btoa(binary);
  }
  const nodeBuffer = (globalThis as { Buffer?: { from(i: string, e: string): { toString(e: string): string } } })
    .Buffer;
  return nodeBuffer!.from(input, 'utf-8').toString('base64');
  /* v8 ignore stop */
};

const absolutizeSource = (source: string | null, sourceRoot: string | undefined, baseUrl: string): string | null => {
  if (!source) return source;
  const joined = `${sourceRoot ?? ''}${source}`;
  try {
    return new URL(joined, baseUrl).href;
  } catch {
    // sources with custom schemes like webpack:// are kept as is
    return joined;
  }
};

const inlineMapPattern = /^data:application\/json(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/;
const trailingSourceMappingUrlLinePattern = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\s`'"]+)[ \t]*$/;
const trailingPragmaOrBlankPattern = /^(?:[ \t]*|[ \t]*\/\/[#@][ \t]*sourceURL=[^\s`'"]+[ \t]*)$/;

const isLineTerminator = (ch: number): boolean => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;

/**
 * Locate a trailing `//# sourceMappingURL=...` comment line when only blank lines
 * or trailing `//# sourceURL=...` pragma lines follow it.
 */
export function findTrailingSourceMappingUrl(code: string): TrailingSourceMappingUrl | undefined {
  const markerIdx = code.lastIndexOf('sourceMappingURL=');
  if (markerIdx === -1) return undefined;

  let lineStart = markerIdx;
  while (lineStart > 0 && !isLineTerminator(code.charCodeAt(lineStart - 1))) {
    lineStart--;
  }

  let lineEnd = markerIdx + 'sourceMappingURL='.length;
  while (lineEnd < code.length && !isLineTerminator(code.charCodeAt(lineEnd))) {
    lineEnd++;
  }

  const match = trailingSourceMappingUrlLinePattern.exec(code.slice(lineStart, lineEnd));
  if (!match || match[1].includes('*/')) return undefined;

  let cursor = lineEnd;
  while (cursor < code.length) {
    const ch = code.charCodeAt(cursor);
    if (ch === 13 && cursor + 1 < code.length && code.charCodeAt(cursor + 1) === 10) {
      cursor += 2;
    } else if (isLineTerminator(ch)) {
      cursor += 1;
    } else {
      const nextLineStart = cursor;
      while (cursor < code.length && !isLineTerminator(code.charCodeAt(cursor))) {
        cursor++;
      }
      const trailingLine = code.slice(nextLineStart, cursor);
      if (!trailingPragmaOrBlankPattern.test(trailingLine) || trailingLine.includes('*/')) {
        return undefined;
      }
    }
  }

  return { start: lineStart, end: lineEnd, url: match[1] };
}

/**
 * Decode and absolutize an inline data: source map once so subsequent header rebuilds
 * only adjust the leading `;` line offset without repeating Base64/JSON decoding.
 */
export function prepareInlineSourceMap(dataUrl: string, moduleUrl: string): PreparedInlineSourceMap | undefined {
  const match = inlineMapPattern.exec(dataUrl);
  if (!match) return undefined;

  const [, base64Flag, payload] = match;
  try {
    const json = base64Flag ? decodeBase64(payload) : decodeURIComponent(payload);
    const map = JSON.parse(json) as RawSourceMap;
    const baseMappings = map.mappings ?? '';
    if (map.sources) {
      const { sourceRoot } = map;
      map.sources = map.sources.map((source) => absolutizeSource(source, sourceRoot, moduleUrl));
      delete map.sourceRoot;
    }

    let cachedLines = -1;
    let cachedComment = '';

    return {
      render: (injectedLines: number): string => {
        if (injectedLines === cachedLines) return cachedComment;
        // every leading `;` represents one generated line in the source map spec
        map.mappings = ';'.repeat(injectedLines) + baseMappings;
        cachedLines = injectedLines;
        cachedComment = `//# sourceMappingURL=data:application/json;base64,${encodeBase64(JSON.stringify(map))}`;
        return cachedComment;
      },
    };
  } catch {
    return undefined;
  }
}

/* v8 ignore start -- unit-test helper; runtime uses findTrailingSourceMappingUrl + prepareInlineSourceMap */
/**
 * Rewrite the trailing sourceMappingURL comment of the transpiled module code.
 */
export function remapSourceMappingUrl(code: string, moduleUrl: string, injectedLines: number): string {
  const trailing = findTrailingSourceMappingUrl(code);
  if (!trailing) return code;

  const replaceComment = (replacement: string): string =>
    code.slice(0, trailing.start) + replacement + code.slice(trailing.end);

  if (trailing.url.startsWith('data:')) {
    const prepared = prepareInlineSourceMap(trailing.url, moduleUrl);
    return prepared ? replaceComment(prepared.render(injectedLines)) : replaceComment('');
  }

  // external map: line offsets cannot be merged without fetching it, strip to avoid misleading mappings
  return replaceComment('');
}
/* v8 ignore stop */
