/**
 * @author Kuitos
 * @since 2023-03-14
 */
import transpileLink from './link';
import transpileScript, { getAssetScope } from './script';
import transpileStyle, { setStyleText, transpileStyleTextNode } from './style';
import { type AssetsTranspilerOpts } from './types';

/**
 * transpile the assets to support micro frontend
 * @param node the original node
 * @param baseURI the baseURI of the node
 * @param opts
 * @returns original node after transpiled
 */
export function transpileAssets<T extends Node>(node: T, baseURI: string, opts: AssetsTranspilerOpts): T {
  const htmlElement = node as unknown as HTMLElement;
  const { tagName } = htmlElement;

  switch (tagName) {
    case 'SCRIPT': {
      return transpileScript(htmlElement as HTMLScriptElement, baseURI, opts) as unknown as T;
    }

    case 'LINK': {
      return transpileLink(htmlElement as HTMLLinkElement, baseURI, opts) as unknown as T;
    }

    case 'STYLE': {
      if (opts.styleIsolation) {
        return transpileStyle(htmlElement as HTMLStyleElement, baseURI, {
          ...opts.styleIsolation,
          fetch: opts.fetch,
          signal: getAssetScope(opts.compartment ?? opts.fetch).controller.signal,
        }) as unknown as T;
      }
      break;
    }

    default:
      break;
  }

  // TODO need to deal with the text scenario of script
  // const { nodeType } = node;
  // switch (nodeType) {
  //   case Node.TEXT_NODE: {
  //     if (node.parentNode?.nodeName === 'script') {
  //       break;
  //     }
  //     }
  //
  //   }
  // }
  return node;
}

export type * from './types';

/** Update an owned live style with the same isolation and terminal lifetime as inserted assets. */
export function transpileStyleContent(
  style: HTMLStyleElement,
  cssText: string,
  baseURI: string,
  opts: AssetsTranspilerOpts,
): void {
  if (opts.styleIsolation) {
    setStyleText(style, cssText, {
      ...opts.styleIsolation,
      baseURL: baseURI,
      fetch: opts.fetch,
      signal: getAssetScope(opts.compartment ?? opts.fetch).controller.signal,
    });
  }
}

/** Transpile a Text node in place before incremental insertion into an owned live `<style>`. */
export function transpileStyleNode(text: Text, baseURI: string, opts: AssetsTranspilerOpts): void {
  if (opts.styleIsolation) {
    transpileStyleTextNode(text, {
      ...opts.styleIsolation,
      baseURL: baseURI,
      fetch: opts.fetch,
      signal: getAssetScope(opts.compartment ?? opts.fetch).controller.signal,
    });
  }
}

export { isValidJavaScriptType } from './utils';
export { transpileStyleText, transpileStyleRule } from './style';
export { resolveCssUrls, rewriteRootSelectors, scanCssImports } from './css';
export type { StyleTranspilerOpts } from './style';
export { clearStylesheetCache, getStylesheetCacheStats } from './link';
export { attachChildAssetOwner, disposeCompartmentAssets } from './script';
export { isConsumedModuleScript } from './module';
