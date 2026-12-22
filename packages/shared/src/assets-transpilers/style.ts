/**
 * @author Kuitos
 * @since 2026-03-15
 */

import { warn } from '../reporter';
import { isScopedStyleText, namespaceAnimations } from './css';

export type StyleTranspilerOpts = {
  appName: string;
  scopeRoot: string;
  fetch: typeof globalThis.fetch;
  /** Base URL of the stylesheet, used to resolve relative url() and @import paths */
  baseURL?: string;
  /** Terminal lifetime of the asset owner. */
  signal?: AbortSignal;
};

const FONT_FACE_RE = /@font-face\s*\{[^}]*(?:\{[^}]*\}[^}]*)*\}/g;
const NAMESPACE_RE = /@namespace\s+[^;]+;/g;
const IMPORT_RE = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*;?/g;
const IMPORT_TEST_RE = /@import\s+(?:url\(\s*["']?[^"')]+["']?\s*\)|["'][^"']+["'])/;

function extractAtRules(cssText: string, regex: RegExp, keyword: string): { extracted: string[]; remaining: string } {
  if (!cssText.includes(keyword)) {
    return { extracted: [], remaining: cssText };
  }
  const extracted: string[] = [];
  const remaining = cssText.replace(regex, (match) => {
    extracted.push(match);
    return '';
  });
  return { extracted, remaining };
}

const CSS_URL_RE = /url\(\s*["']?(?!(?:data|blob|https?):)([^"')]+)["']?\s*\)/g;

function resolveRelativeCSSUrls(cssText: string, baseURL: string): string {
  if (!cssText.includes('url(')) return cssText;
  return cssText.replace(CSS_URL_RE, (match, relativePath: string) => {
    try {
      const absoluteUrl = new URL(relativePath, baseURL).toString();
      return `url("${absoluteUrl}")`;
    } catch {
      return match;
    }
  });
}

function resolveImportUrl(url: string, baseURL?: string): string {
  if (!baseURL || url.startsWith('http://') || url.startsWith('https://') || url.startsWith('//')) {
    return url;
  }
  try {
    return new URL(url, baseURL).toString();
  } catch {
    return url;
  }
}

type PrefetchedImport = { ok: true; css: string } | { ok: false; error: unknown };

async function fetchImportCss(resolvedUrl: string, fetchFn: typeof globalThis.fetch): Promise<PrefetchedImport> {
  try {
    const res = await fetchFn(resolvedUrl);
    return { ok: true, css: await res.text() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

async function inlineImports(
  cssText: string,
  fetchFn: typeof globalThis.fetch,
  baseURL?: string,
  visited: Set<string> = new Set(),
  signal?: AbortSignal,
  prefetched: Map<string, Promise<PrefetchedImport>> = new Map(),
): Promise<string> {
  if (!cssText.includes('@import')) return cssText;

  const imports: Array<{ fullMatch: string; resolvedUrl: string }> = [];
  const importRe = new RegExp(IMPORT_RE.source, 'g');
  for (let match = importRe.exec(cssText); match !== null; match = importRe.exec(cssText)) {
    const url = match[1] || match[2];
    imports.push({ fullMatch: match[0], resolvedUrl: resolveImportUrl(url, baseURL) });
  }

  if (imports.length === 0) return cssText;

  signal?.throwIfAborted();

  // Prefetch independent sibling @import URLs concurrently while still consuming in document order.
  for (const { resolvedUrl } of imports) {
    if (!visited.has(resolvedUrl) && !prefetched.has(resolvedUrl)) {
      prefetched.set(resolvedUrl, fetchImportCss(resolvedUrl, fetchFn));
    }
  }

  let result = cssText;
  for (const { fullMatch, resolvedUrl } of imports) {
    signal?.throwIfAborted();

    if (visited.has(resolvedUrl)) {
      warn(`Duplicate @import detected for "${resolvedUrl}", skipping.`);
      result = result.replace(fullMatch, '');
      continue;
    }

    visited.add(resolvedUrl);
    /* v8 ignore next -- prefetch loop above always populates prefetched for unvisited resolvedUrl */
    const fetched = await (prefetched.get(resolvedUrl) ?? fetchImportCss(resolvedUrl, fetchFn));
    prefetched.delete(resolvedUrl);

    if (!fetched.ok) {
      signal?.throwIfAborted();
      warn(`Failed to fetch @import "${resolvedUrl}", leaving as-is. This may be due to CORS restrictions.`);
      continue;
    }

    signal?.throwIfAborted();
    let importedCSS = resolveRelativeCSSUrls(fetched.css, resolvedUrl);
    importedCSS = await inlineImports(importedCSS, fetchFn, resolvedUrl, visited, signal, prefetched);
    result = result.replace(fullMatch, () => importedCSS);
  }

  return result;
}

function hasStyleImports(cssText: string): boolean {
  if (!cssText.includes('@import')) return false;
  return IMPORT_TEST_RE.test(cssText);
}

export function transpileStyleText(cssText: string, opts: StyleTranspilerOpts): string | Promise<string> {
  const trimmed = cssText.trim();
  if (!trimmed) return '';
  return hasStyleImports(trimmed) ? transpileStyleTextAsync(trimmed, opts) : transpileStyleTextSync(trimmed, opts);
}

async function transpileStyleTextAsync(cssText: string, opts: StyleTranspilerOpts): Promise<string> {
  const visited = new Set<string>();
  if (opts.baseURL) visited.add(opts.baseURL);
  const inlined = await inlineImports(cssText, opts.fetch, opts.baseURL, visited, opts.signal);
  return transpileStyleTextSync(inlined, opts);
}

function transpileStyleTextSync(cssText: string, opts: StyleTranspilerOpts): string {
  const { appName, scopeRoot } = opts;

  const resolved = opts.baseURL ? resolveRelativeCSSUrls(cssText, opts.baseURL) : cssText;
  const { extracted: fontFaces, remaining: afterFontFace } = extractAtRules(resolved, FONT_FACE_RE, '@font-face');
  const { extracted: namespaces, remaining: afterNamespace } = extractAtRules(
    afterFontFace,
    NAMESPACE_RE,
    '@namespace',
  );

  let scopedContent = namespaceAnimations(afterNamespace, appName);
  scopedContent = scopedContent.trim();

  const hoisted = [...namespaces, ...fontFaces].join('\n');

  if (!scopedContent) {
    return hoisted.trim();
  }

  const scoped = isScopedStyleText(scopedContent, scopeRoot)
    ? scopedContent
    : `@scope (${scopeRoot}) {\n${scopedContent}\n}`;

  return hoisted ? `${hoisted}\n${scoped}` : scoped;
}

/**
 * Transpile a single CSS rule text for CSSOM-level interception (e.g. CSSStyleSheet.insertRule).
 * This is synchronous since individual rules never contain @import.
 * Rules that must remain global (@font-face, @namespace) are returned as-is.
 * All other rules are wrapped with @scope for isolation.
 */
export function transpileStyleRule(ruleText: string, opts: Pick<StyleTranspilerOpts, 'appName' | 'scopeRoot'>): string {
  const trimmed = ruleText.trim();
  if (!trimmed) return '';

  // Already scoped — skip to avoid double-wrapping during rebuild
  if (isScopedStyleText(trimmed, opts.scopeRoot)) {
    return namespaceAnimations(trimmed, opts.appName);
  }

  // @font-face must remain global — scoping it breaks font loading
  if (trimmed.includes('@font-face') && FONT_FACE_RE.test(trimmed)) {
    FONT_FACE_RE.lastIndex = 0;
    return trimmed;
  }

  // @namespace must remain global
  if (trimmed.includes('@namespace') && NAMESPACE_RE.test(trimmed)) {
    NAMESPACE_RE.lastIndex = 0;
    return trimmed;
  }

  const prefixed = namespaceAnimations(trimmed, opts.appName);
  return `@scope (${opts.scopeRoot}) { ${prefixed} }`;
}

interface PendingStyleUpdate {
  controller: AbortController;
}

// The Text node is also the update's version token: writable-dom may move it from a detached
// transform host into the live style. Sharing the token on the node works across bundled copies.
const pendingUpdateSymbol = Symbol.for('qiankun.style.pendingUpdate');
type StyleText = Text & { [pendingUpdateSymbol]?: PendingStyleUpdate };

/** Synchronously replace a style's source; internal writes never call patched text setters. */
export function setStyleText(style: HTMLStyleElement, cssText: string, opts: StyleTranspilerOpts): void {
  for (const child of Array.from(style.childNodes)) {
    const pending = (child as StyleText)[pendingUpdateSymbol];
    pending?.controller.abort();
  }

  const trimmed = cssText.trim();
  if (!hasStyleImports(trimmed)) {
    const result = trimmed ? transpileStyleTextSync(trimmed, opts) : '';
    if (result) style.replaceChildren(style.ownerDocument.createTextNode(result));
    else style.replaceChildren();
    return;
  }

  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  const fetch: typeof globalThis.fetch = (input, init) => {
    signal.throwIfAborted();
    return opts.fetch(input, { ...init, signal });
  };
  const result = transpileStyleTextAsync(trimmed, { ...opts, fetch, signal });
  // Preserve a Text node while imports are pending: the loader transfers it to the live host.
  const text: StyleText = style.ownerDocument.createTextNode('');
  style.replaceChildren(text);
  const update = { controller };
  text[pendingUpdateSymbol] = update;
  void result
    .then((transformed) => {
      if (!signal.aborted && text.parentNode && text[pendingUpdateSymbol] === update) text.data = transformed;
    })
    .catch(() => {
      if (!signal.aborted) warn('Failed to transform updated style content.');
    })
    .finally(() => {
      /* v8 ignore else -- each setStyleText call allocates a fresh Text node */
      if (text[pendingUpdateSymbol] === update) delete text[pendingUpdateSymbol];
    });
}

export default function transpileStyle(
  style: HTMLStyleElement,
  baseURI: string,
  opts: StyleTranspilerOpts,
): HTMLStyleElement {
  const cssText = style.textContent;
  // Empty styles may already own CSSOM rules or an in-flight import Text token. Insertion must
  // preserve those; an explicit setter still goes through setStyleText even for an empty value.
  if (cssText) setStyleText(style, cssText, opts.baseURL ? opts : { ...opts, baseURL: baseURI });
  return style;
}
