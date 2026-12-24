// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { prepareEsmLexer } from '../lexer';
import { rewriteModule } from '../rewrite';
import { findTrailingSourceMappingUrl, prepareInlineSourceMap } from '../source-map';

type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };
type Uint8ArrayCtorWithBase64 = Uint8ArrayConstructor & { fromBase64?: (input: string) => Uint8Array };

const encodeUtf8Base64 = (value: string): string => Buffer.from(value, 'utf-8').toString('base64');

const decodeInlineMap = (
  remappedCode: string,
): { sources?: Array<string | null>; mappings?: string; sourcesContent?: string[] } => {
  const match = /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(remappedCode);
  expect(match).not.toBeNull();
  return JSON.parse(Buffer.from(match![1], 'base64').toString('utf-8')) as {
    sources?: Array<string | null>;
    mappings?: string;
    sourcesContent?: string[];
  };
};

describe('source-map', () => {
  const originalFromBase64 = (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64;
  const originalToBase64 = (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64;

  beforeAll(async () => {
    await prepareEsmLexer();
  });

  afterEach(() => {
    if (originalFromBase64 === undefined) {
      delete (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64;
    } else {
      (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64 = originalFromBase64;
    }

    if (originalToBase64 === undefined) {
      delete (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64;
    } else {
      (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64 = originalToBase64;
    }
    vi.restoreAllMocks();
  });

  it('uses native Uint8Array.fromBase64 / toBase64 when remapping inline maps through rewriteModule', () => {
    const fromBase64 = vi.fn((input: string) => new Uint8Array(Buffer.from(input, 'base64')));
    const toBase64 = vi.fn(function (this: Uint8Array) {
      return Buffer.from(this).toString('base64');
    });
    (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64 = fromBase64;
    (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64 = toBase64;

    const map = { version: 3, sources: ['./app.ts'], mappings: 'AAAA', sourcesContent: ['const 标题 = "🚀";'] };
    const code = `export const a = window.foo;\n//# sourceMappingURL=data:application/json;base64,${encodeUtf8Base64(JSON.stringify(map))}`;

    const remapped = rewriteModule({
      source: code,
      url: 'https://app.test/src/index.js',
      instanceKey: 'app1',
      globalsBaseSet: new Set(['window']),
      resolveSpecifier: (s) => s,
    }).code;
    expect(fromBase64).toHaveBeenCalledTimes(1);
    expect(toBase64).toHaveBeenCalledTimes(1);

    const parsed = decodeInlineMap(remapped);
    expect(parsed.mappings?.endsWith(';AAAA')).toBe(true);
    expect(parsed.sources).toEqual(['https://app.test/src/app.ts']);
    expect(parsed.sourcesContent).toEqual(['const 标题 = "🚀";']);
  });

  it('handles large (>32KB) UTF-8 inline source maps via the atob/btoa fallback path in rewriteModule', () => {
    delete (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64;
    delete (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64;

    const largeContent = `// 中文注释 🚀\n${'const x = 1;\n'.repeat(4000)}`;
    const map = { version: 3, sources: ['../entry.ts'], mappings: 'AAAA;AACA', sourcesContent: [largeContent] };
    const code = `export const a = window.bar;\n//# sourceMappingURL=data:application/json;base64,${encodeUtf8Base64(JSON.stringify(map))}`;

    const remapped = rewriteModule({
      source: code,
      url: 'https://app.test/sub/index.js',
      instanceKey: 'app1',
      globalsBaseSet: new Set(['window']),
      resolveSpecifier: (s) => s,
    }).code;
    const parsed = decodeInlineMap(remapped);
    expect(parsed.mappings?.endsWith(';AAAA;AACA')).toBe(true);
    expect(parsed.sources).toEqual(['https://app.test/entry.ts']);
    expect(parsed.sourcesContent).toEqual([largeContent]);
  });

  it('locates trailing sourceMappingURL even with trailing blank lines or sourceURL pragma, and ignores non-trailing ones', () => {
    const withTrailing = `console.log(1);\n//# sourceMappingURL=app.js.map\n//# sourceURL=https://app.test/a.js\n  \n`;
    const found = findTrailingSourceMappingUrl(withTrailing);
    expect(found).toBeDefined();
    expect(found!.url).toBe('app.js.map');
    expect(withTrailing.slice(0, found!.start)).toBe('console.log(1);\n');

    const insideTemplate = 'const s = `\n//# sourceMappingURL=fake.map\n`;\nconsole.log(window);';
    expect(findTrailingSourceMappingUrl(insideTemplate)).toBeUndefined();
    expect(
      rewriteModule({
        source: insideTemplate,
        url: 'https://app.test/a.js',
        instanceKey: 'app1',
        globalsBaseSet: new Set(['window']),
        resolveSpecifier: (s) => s,
      }).code,
    ).toContain('//# sourceMappingURL=fake.map');

    const closingTemplateOnSameLine = 'export const tpl = `hello\n//# sourceMappingURL=foo.js.map`;';
    expect(findTrailingSourceMappingUrl(closingTemplateOnSameLine)).toBeUndefined();

    const closingBlockCommentOnSameLine = 'export const a = 1;\n/*\n//# sourceMappingURL=foo.js.map*/';
    expect(findTrailingSourceMappingUrl(closingBlockCommentOnSameLine)).toBeUndefined();

    const closingBlockCommentInTrailingSourceUrl =
      'export const a = 1;\n/*\n//# sourceMappingURL=foo.js.map\n//# sourceURL=bar.js*/';
    expect(findTrailingSourceMappingUrl(closingBlockCommentInTrailingSourceUrl)).toBeUndefined();
  });

  it('decodes an inline source map once and updates line offsets cheaply across rebuilds', () => {
    const fromBase64 = vi.fn((input: string) => new Uint8Array(Buffer.from(input, 'base64')));
    const toBase64 = vi.fn(function (this: Uint8Array) {
      return Buffer.from(this).toString('base64');
    });
    (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64 = fromBase64;
    (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64 = toBase64;

    const map = { version: 3, sources: ['./a.ts'], mappings: 'AAAA' };
    const dataUrl = `data:application/json;base64,${encodeUtf8Base64(JSON.stringify(map))}`;
    const prepared = prepareInlineSourceMap(dataUrl, 'https://app.test/a.js')!;

    expect(fromBase64).toHaveBeenCalledTimes(1);

    const first = prepared.render(2);
    const sameAgain = prepared.render(2);
    expect(sameAgain).toBe(first);
    expect(toBase64).toHaveBeenCalledTimes(1);
    expect(decodeInlineMap(first).mappings).toBe(';;AAAA');

    const zeroLines = prepared.render(0);
    expect(toBase64).toHaveBeenCalledTimes(2);
    expect(decodeInlineMap(zeroLines).mappings).toBe('AAAA');
    expect(fromBase64).toHaveBeenCalledTimes(1);
  });
});
