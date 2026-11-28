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
const IMPORT_URL_RE = /@import\s+url\(\s*["']?([^"')]+)["']?\s*\)\s*;?/g;
const IMPORT_STRING_RE = /@import\s+["']([^"']+)["']\s*;?/g;

function extractAtRules(cssText: string, regex: RegExp): { extracted: string[]; remaining: string } {
  const extracted: string[] = [];
  const remaining = cssText.replace(regex, (match) => {
    extracted.push(match);
    return '';
  });
  return { extracted, remaining };
}

const CSS_URL_RE = /url\(\s*["']?(?!(?:data|blob|https?):)([^"')]+)["']?\s*\)/g;

function resolveRelativeCSSUrls(cssText: string, baseURL: string): string {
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

async function inlineImports(
  cssText: string,
  fetchFn: typeof globalThis.fetch,
  baseURL?: string,
  visited: Set<string> = new Set(),
  signal?: AbortSignal,
): Promise<string> {
  const imports: Array<{ fullMatch: string; url: string }> = [];

  const urlRe = new RegExp(IMPORT_URL_RE.source, 'g');
  for (let match = urlRe.exec(cssText); match !== null; match = urlRe.exec(cssText)) {
    imports.push({ fullMatch: match[0], url: match[1] });
  }

  const strRe = new RegExp(IMPORT_STRING_RE.source, 'g');
  for (let match = strRe.exec(cssText); match !== null; match = strRe.exec(cssText)) {
    if (!imports.some((i) => i.url === match[1])) {
      imports.push({ fullMatch: match[0], url: match[1] });
    }
  }

  let result = cssText;
  for (const { fullMatch, url } of imports) {
    signal?.throwIfAborted();
    const resolvedUrl = resolveImportUrl(url, baseURL);

    if (visited.has(resolvedUrl)) {
      warn(`Duplicate @import detected for "${resolvedUrl}", skipping.`);
      result = result.replace(fullMatch, '');
      continue;
    }

    try {
      visited.add(resolvedUrl);
      const res = await fetchFn(resolvedUrl);
      let importedCSS = await res.text();
      importedCSS = resolveRelativeCSSUrls(importedCSS, resolvedUrl);
      importedCSS = await inlineImports(importedCSS, fetchFn, resolvedUrl, visited, signal);
      result = result.replace(fullMatch, importedCSS);
    } catch {
      signal?.throwIfAborted();
      warn(`Failed to fetch @import "${resolvedUrl}", leaving as-is. This may be due to CORS restrictions.`);
    }
  }

  return result;
}

function hasStyleImports(cssText: string): boolean {
  const hasImports = IMPORT_URL_RE.test(cssText) || IMPORT_STRING_RE.test(cssText);
  IMPORT_URL_RE.lastIndex = 0;
  IMPORT_STRING_RE.lastIndex = 0;
  return hasImports;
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
  const { extracted: fontFaces, remaining: afterFontFace } = extractAtRules(resolved, FONT_FACE_RE);
  const { extracted: namespaces, remaining: afterNamespace } = extractAtRules(afterFontFace, NAMESPACE_RE);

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
  if (FONT_FACE_RE.test(trimmed)) {
    FONT_FACE_RE.lastIndex = 0;
    return trimmed;
  }

  // @namespace must remain global
  if (NAMESPACE_RE.test(trimmed)) {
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
