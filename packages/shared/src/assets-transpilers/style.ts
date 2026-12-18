/**
 * @author Kuitos
 * @since 2026-03-15
 */

import { warn } from '../reporter';
import {
  type CssImportRule,
  formatScopePrelude,
  formatSupportsCondition,
  isGlobalOnlyCssRule,
  isScopedStyleText,
  namespaceAnimations,
  resolveCssUrls,
  scanCssImports,
  transformCssForScope,
} from './css';

export type StyleTranspilerOpts = {
  appName: string;
  scopeRoot: string;
  /** Optional lower boundary selector for donut scoping: `@scope (<scopeRoot>) to (<scopeLimit>)`. */
  scopeLimit?: string;
  fetch: typeof globalThis.fetch;
  /** Base URL of the stylesheet, used to resolve relative url() and @import paths */
  baseURL?: string;
  /** Terminal lifetime of the asset owner. */
  signal?: AbortSignal;
};

const MAX_IMPORT_DEPTH = 64;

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

function wrapImportedCss(css: string, imp: CssImportRule): string {
  let wrapped = css;
  if (imp.media) {
    wrapped = `@media ${imp.media} {\n${wrapped}\n}`;
  }
  if (imp.supports) {
    wrapped = `@supports ${formatSupportsCondition(imp.supports)} {\n${wrapped}\n}`;
  }
  if (imp.layer !== undefined) {
    wrapped = imp.layer ? `@layer ${imp.layer} {\n${wrapped}\n}` : `@layer {\n${wrapped}\n}`;
  }
  return wrapped;
}

async function inlineImports(
  cssText: string,
  fetchFn: typeof globalThis.fetch,
  baseURL?: string,
  importStack: Set<string> = new Set(),
  signal?: AbortSignal,
  fetchedCache: Map<string, Promise<PrefetchedImport>> = new Map(),
  depth = 0,
): Promise<string> {
  const imports = scanCssImports(cssText);
  if (imports.length === 0) return cssText;

  signal?.throwIfAborted();

  if (depth >= MAX_IMPORT_DEPTH) {
    warn(`Maximum @import nesting depth (${MAX_IMPORT_DEPTH}) exceeded, skipping deeper imports.`);
    return cssText;
  }

  const resolvedEntries = imports.map((imp) => ({
    imp,
    resolvedUrl: resolveImportUrl(imp.url, baseURL),
  }));

  // Prefetch independent sibling @import URLs concurrently while deduplicating network fetches
  // across the entire graph. Do not delete resolved entries so repeated non-cyclic imports
  // expand at every occurrence position without re-downloading.
  for (const { resolvedUrl } of resolvedEntries) {
    if (!importStack.has(resolvedUrl) && !fetchedCache.has(resolvedUrl)) {
      fetchedCache.set(resolvedUrl, fetchImportCss(resolvedUrl, fetchFn));
    }
  }

  const chunks: string[] = [];
  let lastIndex = 0;

  for (const { imp, resolvedUrl } of resolvedEntries) {
    signal?.throwIfAborted();
    chunks.push(cssText.slice(lastIndex, imp.start));
    lastIndex = imp.end;

    if (importStack.has(resolvedUrl)) {
      warn(`Circular @import detected for "${resolvedUrl}", skipping.`);
      continue;
    }

    const fetched = await (fetchedCache.get(resolvedUrl) ?? fetchImportCss(resolvedUrl, fetchFn));
    if (!fetched.ok) {
      signal?.throwIfAborted();
      warn(`Failed to fetch @import "${resolvedUrl}", leaving as-is. This may be due to CORS restrictions.`);
      chunks.push(imp.raw);
      continue;
    }

    signal?.throwIfAborted();
    importStack.add(resolvedUrl);
    let importedCSS: string;
    try {
      const resolvedUrls = resolveCssUrls(fetched.css, resolvedUrl);
      importedCSS = await inlineImports(
        resolvedUrls,
        fetchFn,
        resolvedUrl,
        importStack,
        signal,
        fetchedCache,
        depth + 1,
      );
    } finally {
      importStack.delete(resolvedUrl);
    }

    chunks.push(wrapImportedCss(importedCSS, imp));
  }

  chunks.push(cssText.slice(lastIndex));
  return chunks.join('');
}

function hasStyleImports(cssText: string): boolean {
  return scanCssImports(cssText).length > 0;
}

export function transpileStyleText(cssText: string, opts: StyleTranspilerOpts): string | Promise<string> {
  const trimmed = cssText.trim();
  if (!trimmed) return '';
  return hasStyleImports(trimmed) ? transpileStyleTextAsync(trimmed, opts) : transpileStyleTextSync(trimmed, opts);
}

async function transpileStyleTextAsync(cssText: string, opts: StyleTranspilerOpts): Promise<string> {
  const importStack = new Set<string>();
  if (opts.baseURL) importStack.add(opts.baseURL);
  const inlined = await inlineImports(cssText, opts.fetch, opts.baseURL, importStack, opts.signal);
  return transpileStyleTextSync(inlined, opts);
}

function transpileStyleTextSync(cssText: string, opts: StyleTranspilerOpts): string {
  const { appName, scopeRoot, scopeLimit, baseURL } = opts;

  const { hoisted, body } = transformCssForScope(cssText, {
    appName,
    baseURL,
    hoistTopLevel: true,
  });

  const scopedContent = body.trim();
  if (!scopedContent) {
    return hoisted.trim();
  }

  const scoped = isScopedStyleText(scopedContent, scopeRoot, scopeLimit)
    ? scopedContent
    : `${formatScopePrelude(scopeRoot, scopeLimit)} {\n${scopedContent}\n}`;

  return hoisted ? `${hoisted}\n${scoped}` : scoped;
}

/**
 * Transpile a single CSS rule text for CSSOM-level interception (e.g. CSSStyleSheet.insertRule).
 * This is synchronous since individual rules never contain @import.
 * Rules that must remain global (@font-face, @namespace, @property, statement @layer) are returned as-is.
 * All other rules are wrapped with @scope for isolation.
 */
export function transpileStyleRule(
  ruleText: string,
  opts: Pick<StyleTranspilerOpts, 'appName' | 'scopeRoot' | 'scopeLimit'>,
): string {
  const trimmed = ruleText.trim();
  if (!trimmed) return '';

  // Already scoped — skip to avoid double-wrapping during rebuild
  if (isScopedStyleText(trimmed, opts.scopeRoot, opts.scopeLimit)) {
    return namespaceAnimations(trimmed, opts.appName);
  }

  // @font-face, @namespace, @property, and statement @layer must remain global
  if (isGlobalOnlyCssRule(trimmed)) {
    return trimmed;
  }

  const { body } = transformCssForScope(trimmed, {
    appName: opts.appName,
    hoistTopLevel: false,
  });

  return `${formatScopePrelude(opts.scopeRoot, opts.scopeLimit)} { ${body} }`;
}

interface PendingStyleUpdate {
  controller: AbortController;
}

// The Text node is also the update's version token: writable-dom may move it from a detached
// transform host into the live style. Sharing symbols on the node works across bundled copies.
const pendingUpdateSymbol = Symbol.for('qiankun.style.pendingUpdate');
const transpiledStyleTextSymbol = Symbol.for('qiankun.style.transpiledText');
type StyleText = Text & {
  [pendingUpdateSymbol]?: PendingStyleUpdate;
  [transpiledStyleTextSymbol]?: boolean;
};

function createTranspiledTextNode(doc: Document, data: string): StyleText {
  const text: StyleText = doc.createTextNode(data);
  text[transpiledStyleTextSymbol] = true;
  return text;
}

function hasOnlyCompletedTranspiledTextChildren(style: HTMLStyleElement): boolean {
  const { childNodes } = style;
  if (childNodes.length === 0) return false;
  for (let i = 0; i < childNodes.length; i += 1) {
    const child = childNodes[i] as StyleText;
    if (child.nodeType !== Node.TEXT_NODE || !child[transpiledStyleTextSymbol] || child[pendingUpdateSymbol]) {
      return false;
    }
  }
  return true;
}

function startAsyncTextUpdate(text: StyleText, trimmed: string, opts: StyleTranspilerOpts): void {
  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  const fetch: typeof globalThis.fetch = (input, init) => {
    signal.throwIfAborted();
    return opts.fetch(input, { ...init, signal });
  };
  const result = transpileStyleTextAsync(trimmed, { ...opts, fetch, signal });
  text.data = '';
  const update = { controller };
  text[pendingUpdateSymbol] = update;
  text[transpiledStyleTextSymbol] = true;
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

/**
 * Transpile a `Text` node in place before inserting it into a live owned `<style>` element
 * (e.g. styled-components / emotion dev-mode incremental `appendChild(createTextNode(...))`).
 * Preserves `Text` node identity and skips nodes already produced by the style pipeline.
 */
export function transpileStyleTextNode(text: Text, opts: StyleTranspilerOpts): void {
  const styleText = text as StyleText;
  if (styleText[transpiledStyleTextSymbol] || styleText[pendingUpdateSymbol]) return;

  const trimmed = text.data.trim();
  if (!trimmed) {
    styleText[transpiledStyleTextSymbol] = true;
    return;
  }

  if (!hasStyleImports(trimmed)) {
    text.data = transpileStyleTextSync(trimmed, opts);
    styleText[transpiledStyleTextSymbol] = true;
    return;
  }

  startAsyncTextUpdate(styleText, trimmed, opts);
}

/** Synchronously replace a style's source; internal writes never call patched text setters. */
export function setStyleText(style: HTMLStyleElement, cssText: string, opts: StyleTranspilerOpts): void {
  // Incremental `style.textContent += newRule` fast-path: preserve existing already-scoped Text nodes
  // and only transpile the newly appended suffix, avoiding nested same-@scope breakage and O(N^2) re-scans.
  if (hasOnlyCompletedTranspiledTextChildren(style)) {
    let current = '';
    for (let i = 0; i < style.childNodes.length; i += 1) {
      current += (style.childNodes[i] as Text).data;
    }
    if (current && cssText.length > current.length && cssText.startsWith(current)) {
      const delta = cssText.slice(current.length).trim();
      if (!delta) return;
      if (!hasStyleImports(delta)) {
        const transformedDelta = transpileStyleTextSync(delta, opts);
        if (!transformedDelta) return;
        // `@charset` and `@namespace` must precede regular rules at the top of the stylesheet.
        if (!/^@(?:charset|namespace)\b/i.test(transformedDelta)) {
          const nextNode = createTranspiledTextNode(style.ownerDocument, `\n${transformedDelta}`);
          style.appendChild(nextNode);
          return;
        }
      } else {
        const nextNode: StyleText = createTranspiledTextNode(style.ownerDocument, '');
        startAsyncTextUpdate(nextNode, delta, opts);
        style.appendChild(nextNode);
        return;
      }
    }
  }

  for (const child of Array.from(style.childNodes)) {
    const pending = (child as StyleText)[pendingUpdateSymbol];
    pending?.controller.abort();
  }

  const trimmed = cssText.trim();
  if (!hasStyleImports(trimmed)) {
    const result = trimmed ? transpileStyleTextSync(trimmed, opts) : '';
    if (result) style.replaceChildren(createTranspiledTextNode(style.ownerDocument, result));
    else style.replaceChildren();
    return;
  }

  // Preserve a Text node while imports are pending: the loader transfers it to the live host.
  const text: StyleText = createTranspiledTextNode(style.ownerDocument, '');
  style.replaceChildren(text);
  startAsyncTextUpdate(text, trimmed, opts);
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
