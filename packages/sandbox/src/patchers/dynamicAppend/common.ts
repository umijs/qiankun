/* eslint-disable @typescript-eslint/unbound-method */
import type { AssetsTranspilerOpts, ScriptTranspilerOpts } from '@qiankunjs/shared';
/**
 * @author Kuitos
 * @since 2019-10-21
 */
import { prepareDeferredQueue, warn } from '@qiankunjs/shared';
import { isNativePassthroughNode } from '../../core/nativePassthrough';
import { qiankunHeadTagName } from '../../consts';
import type { SandboxConfig } from './types';

const SCRIPT_TAG_NAME = 'SCRIPT';
const LINK_TAG_NAME = 'LINK';
const STYLE_TAG_NAME = 'STYLE';

export const styleElementTargetSymbol = Symbol('target');
export const styleElementRefNodeNo = Symbol('refNodeNo');
const overwrittenSymbol = Symbol('qiankun-overwritten');

type DynamicDomMutationTarget = 'head' | 'body';

declare global {
  interface HTMLLinkElement {
    [styleElementTargetSymbol]: DynamicDomMutationTarget;
    [styleElementRefNodeNo]?: Exclude<number, -1>;
  }

  interface HTMLStyleElement {
    [styleElementTargetSymbol]: DynamicDomMutationTarget;
    [styleElementRefNodeNo]?: Exclude<number, -1>;
  }

  interface Function {
    [overwrittenSymbol]: boolean;
  }
}

export const getContainerHeadElement = (container: Element): HTMLHeadElement | null => {
  return container.querySelector(qiankunHeadTagName);
};

export const getContainerBodyElement = (container: Element): HTMLBodyElement => {
  return container as HTMLBodyElement;
};

export function isHijackingTag(tagName?: string) {
  return (
    tagName?.toUpperCase() === LINK_TAG_NAME ||
    tagName?.toUpperCase() === STYLE_TAG_NAME ||
    tagName?.toUpperCase() === SCRIPT_TAG_NAME
  );
}

const nativeStyleSheetGetter = (() => {
  let proto: object | null = HTMLStyleElement.prototype;
  while (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'sheet');
    if (desc?.get) return desc.get as (this: HTMLStyleElement) => CSSStyleSheet | null;
    proto = Reflect.getPrototypeOf(proto);
  }
  return undefined;
})();

const ownSheetGetters = new WeakMap<HTMLStyleElement, () => CSSStyleSheet | null>();
const forwardedSheets = new WeakSet<CSSStyleSheet>();

export type RecordedStyleSheet = {
  /** Most recently observed native `CSSStyleSheet` associated with the `<style>` element. */
  sheet: CSSStyleSheet | undefined;
  /** Cleared once the style leaves the ledger or its owning sandbox is disposed. */
  active: boolean;
};

export type RecordedStyleSheets = WeakMap<HTMLStyleElement, RecordedStyleSheet>;

function readNativeSheet(styleElement: HTMLStyleElement): CSSStyleSheet | null {
  return nativeStyleSheetGetter ? nativeStyleSheetGetter.call(styleElement) : styleElement.sheet;
}

export function trackRecordedStyleSheet(
  recordedStyleSheets: RecordedStyleSheets,
  styleElement: HTMLStyleElement,
  liveSheet: CSSStyleSheet | null = readNativeSheet(styleElement),
): void {
  let record = recordedStyleSheets.get(styleElement);
  if (!record || !record.active) {
    record = { sheet: liveSheet ?? undefined, active: true };
    recordedStyleSheets.set(styleElement, record);
  } else if (liveSheet) {
    record.sheet = liveSheet;
  }

  // Track later-generation sheets read by the app (e.g. after appending an empty text node
  // or resetting textContent) so early container clearing still retains the active sheet.
  if (
    nativeStyleSheetGetter &&
    !ownSheetGetters.has(styleElement) &&
    Object.isExtensible(styleElement) &&
    Reflect.getOwnPropertyDescriptor(styleElement, 'sheet') === undefined
  ) {
    const getter = function getSheet(this: HTMLStyleElement): CSSStyleSheet | null {
      const currentSheet = nativeStyleSheetGetter.call(this);
      if (currentSheet) {
        const currentRecord = recordedStyleSheets.get(this);
        if (currentRecord?.active) currentRecord.sheet = currentSheet;
      }
      return currentSheet;
    };
    try {
      Object.defineProperty(styleElement, 'sheet', {
        configurable: true,
        enumerable: true,
        get: getter,
      });
      ownSheetGetters.set(styleElement, getter);
    } catch {
      // Leave exotic or non-configurable style elements untouched.
    }
  }
}

export function syncRecordedStyleSheet(recordedStyleSheets: RecordedStyleSheets, styleElement: HTMLStyleElement): void {
  const record = recordedStyleSheets.get(styleElement);
  if (!record?.active) return;
  const liveSheet = readNativeSheet(styleElement);
  if (liveSheet) record.sheet = liveSheet;
}

export function releaseRecordedStyleSheet(recordedStyleSheets: RecordedStyleSheets, element: HTMLElement): void {
  if (!(element instanceof HTMLStyleElement)) return;
  const record = recordedStyleSheets.get(element);
  if (record) {
    record.active = false;
    record.sheet = undefined;
    recordedStyleSheets.delete(element);
  }
  const getter = ownSheetGetters.get(element);
  if (getter) {
    ownSheetGetters.delete(element);
    if (Object.getOwnPropertyDescriptor(element, 'sheet')?.get === getter) {
      Reflect.deleteProperty(element, 'sheet');
    }
  }
}

function forwardRetainedStyleSheet(
  retiredSheet: CSSStyleSheet,
  styleElement: HTMLStyleElement,
  record: RecordedStyleSheet,
): void {
  if (forwardedSheets.has(retiredSheet) || !Object.isExtensible(retiredSheet)) return;
  for (const key of ['insertRule', 'deleteRule', 'cssRules'] as const) {
    if (Object.getOwnPropertyDescriptor(retiredSheet, key)?.configurable === false) return;
  }
  forwardedSheets.add(retiredSheet);

  // Capture before shadowing `cssRules` on the instance (works in both real browsers and happy-dom).
  const fallbackCssRules = retiredSheet.cssRules;
  const getActiveSheet = (): CSSStyleSheet | undefined => {
    if (!record.active) return undefined;
    const active = readNativeSheet(styleElement) ?? record.sheet;
    return active && active !== retiredSheet ? active : undefined;
  };

  try {
    Object.defineProperties(retiredSheet, {
      insertRule: {
        configurable: true,
        enumerable: false,
        writable: true,
        value(this: CSSStyleSheet, ...args: Parameters<CSSStyleSheet['insertRule']>): number {
          const active = getActiveSheet();
          if (active) return active.insertRule(...args);
          return CSSStyleSheet.prototype.insertRule.call(this, ...args);
        },
      },
      deleteRule: {
        configurable: true,
        enumerable: false,
        writable: true,
        value(this: CSSStyleSheet, ...args: Parameters<CSSStyleSheet['deleteRule']>): void {
          const active = getActiveSheet();
          if (active) {
            active.deleteRule(...args);
            return;
          }
          CSSStyleSheet.prototype.deleteRule.call(this, ...args);
        },
      },
      cssRules: {
        configurable: true,
        enumerable: false,
        get(): CSSRuleList {
          const active = getActiveSheet();
          return active ? active.cssRules : fallbackCssRules;
        },
      },
    });
  } catch {
    // Do not abort mount if a host environment rejects instance overrides on a CSSStyleSheet.
  }
}

const defineNonEnumerableProperty = (target: unknown, key: string | symbol, value: unknown) => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: false,
    writable: true,
    value,
  });
};

export function recordStyledComponentsCSSRules(
  styleElements: Array<HTMLStyleElement | HTMLLinkElement>,
  recordedStyleSheets: RecordedStyleSheets,
): void {
  styleElements.forEach((styleElement) => {
    /*
     With a styled-components / emotion generated style element, preserve its native CSSStyleSheet
     reference for restore on next remount. Detaching the style element sets `style.sheet = null`
     but keeps `cssRules` intact on the detached CSSStyleSheet instance itself.
     see https://www.w3.org/TR/cssom-1/#associated-css-style-sheet
     */
    if (styleElement instanceof HTMLStyleElement) {
      const liveSheet = readNativeSheet(styleElement);
      if (liveSheet) {
        trackRecordedStyleSheet(recordedStyleSheets, styleElement, liveSheet);
      }
      // If `styleElement.sheet` is already null (e.g. the host cleared or detached the container
      // before unmount's free() ran), retain the previously tracked CSSStyleSheet reference.
    }
  });
}

/**
 * Nodes a remount does not stream into the fresh container again: every hijackable element that
 * went through the dynamic pipeline (stylesheets are replayed from the ledger, scripts never).
 */
function isDynamicNode(node: Node, getSandboxConfig: (element: HTMLElement) => SandboxConfig | undefined): boolean {
  return isHijackingTag((node as Element).tagName) && !!getSandboxConfig(node as HTMLElement);
}

/**
 * The position of a stylesheet within the static content of its parent, i.e. the number of
 * static nodes preceding it. Unlike a plain child index it does not depend on the other dynamic
 * nodes, which may be moved, removed or replayed in a different sequence before a remount.
 */
function getStaticNodeNo(element: Node, getSandboxConfig: (element: HTMLElement) => SandboxConfig | undefined): number {
  let staticNodeNo = 0;
  for (let sibling = element.previousSibling; sibling; sibling = sibling.previousSibling) {
    if (!isDynamicNode(sibling, getSandboxConfig)) staticNodeNo += 1;
  }
  return staticNodeNo;
}

/**
 * Find the static child node a replayed stylesheet must be inserted before, `null` meaning the end.
 */
export function getStaticChildNode(
  parent: Node,
  staticNodeNo: number,
  getSandboxConfig: (element: HTMLElement) => SandboxConfig | undefined,
): ChildNode | null {
  let remaining = staticNodeNo;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (!isDynamicNode(child, getSandboxConfig)) {
      if (remaining === 0) return child;
      remaining -= 1;
    }
  }
  return null;
}

/**
 * A remount replays a recorded `<link>` as a clone, as a link element loads only once. The ledger
 * keeps the recorded element while the DOM, and thus every later insertion or removal, meets the
 * clone. Both directions live in the realm-shared state, so that any qiankun copy resolves a clone
 * the same way, e.g. when it moves into a sandbox of another copy.
 */
export type ReplayedStylesheets = {
  /** recorded element → the clone standing in for it */
  clones: WeakMap<HTMLElement, HTMLElement>;
  /** clone → the recorded element it stands in for */
  recordedElements: WeakMap<HTMLElement, HTMLElement>;
};

/** The node a ledger entry is currently represented by in the DOM. */
export function getCurrentStylesheet(replayedStylesheets: ReplayedStylesheets, element: HTMLElement): HTMLElement {
  return replayedStylesheets.clones.get(element) ?? element;
}

/** Let a replayed clone stand in for the recorded element, in place of a clone replayed before. */
export function setReplayedStylesheet(
  replayedStylesheets: ReplayedStylesheets,
  element: HTMLElement,
  clone: HTMLElement,
): void {
  const previousClone = replayedStylesheets.clones.get(element);
  if (previousClone) replayedStylesheets.recordedElements.delete(previousClone);
  replayedStylesheets.clones.set(element, clone);
  replayedStylesheets.recordedElements.set(clone, element);
}

/** Forget the clone standing in for a recorded element. */
export function releaseReplayedStylesheet(replayedStylesheets: ReplayedStylesheets, element: HTMLElement): void {
  const clone = replayedStylesheets.clones.get(element);
  if (clone) {
    replayedStylesheets.recordedElements.delete(clone);
    replayedStylesheets.clones.delete(element);
  }
}

/**
 * Drop the ledger entry of a stylesheet, which is the recorded element a replayed clone stands in
 * for. A clone that is inserted again stands for itself from then on.
 */
function settleDynamicStyleSheetElement(
  dynamicStyleSheetElements: SandboxConfig['dynamicStyleSheetElements'],
  stylesheetElement: HTMLElement,
  replayedStylesheets: ReplayedStylesheets,
): void {
  const recordedElement = replayedStylesheets.recordedElements.get(stylesheetElement) ?? stylesheetElement;
  const recordedIndex = dynamicStyleSheetElements.indexOf(recordedElement as HTMLLinkElement | HTMLStyleElement);
  if (recordedIndex !== -1) {
    dynamicStyleSheetElements.splice(recordedIndex, 1);
  }
  releaseReplayedStylesheet(replayedStylesheets, recordedElement);
}

/**
 * Record a stylesheet in the ledger at its document position, thus remounts replay the
 * stylesheets in the order they had at last, wherever they have been moved to in between.
 */
function recordDynamicStyleSheetElement(
  dynamicStyleSheetElements: SandboxConfig['dynamicStyleSheetElements'],
  stylesheetElement: HTMLLinkElement | HTMLStyleElement,
  replayedStylesheets: ReplayedStylesheets,
): void {
  // moving an already recorded element updates its entry instead of recording it twice,
  // otherwise a single removal would leave a stale entry that remounts replay
  const recordedIndex = dynamicStyleSheetElements.indexOf(stylesheetElement);
  if (recordedIndex !== -1) {
    dynamicStyleSheetElements.splice(recordedIndex, 1);
  }

  // Appending is the common case, so look for the position from the end of the ledger: the element
  // goes before the earliest entry following it, down to the first one preceding it. Only entries
  // sharing its parent are compared, as the replay keeps the order within a parent: the position of
  // an entry living elsewhere (e.g. a cleared container, or the global document an insertion into a
  // detached container fell back to, even once the container is attached again) says nothing about
  // where it is replayed, so it is skipped rather than ending the search.
  const { parentNode } = stylesheetElement;
  let index = dynamicStyleSheetElements.length;
  for (let entryIndex = index - 1; entryIndex >= 0; entryIndex -= 1) {
    const entryNode = getCurrentStylesheet(replayedStylesheets, dynamicStyleSheetElements[entryIndex]);
    if (entryNode.parentNode === parentNode) {
      if (!(stylesheetElement.compareDocumentPosition(entryNode) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      index = entryIndex;
    }
  }
  dynamicStyleSheetElements.splice(index, 0, stylesheetElement);
}

export function getOverwrittenAppendChildOrInsertBefore(
  nativeFn: typeof HTMLElement.prototype.appendChild | typeof HTMLElement.prototype.insertBefore,
  getSandboxConfig: (element: HTMLElement) => SandboxConfig | undefined,
  target: DynamicDomMutationTarget,
  setSandboxConfig: (element: HTMLElement, config: SandboxConfig) => void,
  replayedStylesheets: ReplayedStylesheets,
  recordedStyleSheets?: RecordedStyleSheets,
) {
  /**
   * @param anchorNode the node the insertion is positioned against, which is the reference node
   * unless the caller positions it otherwise (e.g. `insertAdjacentElement('afterend')` right after
   * the last child of the mount point)
   */
  function appendChildInSandbox<T extends Node>(
    this: HTMLHeadElement | HTMLBodyElement,
    newChild: T,
    refChild: Node | null = null,
    anchorNode: Node | null = refChild,
  ): T {
    const appendChild = nativeFn;

    const element = newChild as unknown as HTMLElement;

    // jQuery-style insertions wrap nodes in a DocumentFragment, which would smuggle style/script
    // elements past the per-tag hijacking below — decompose such a fragment and route every child
    // through the same pipeline (a fragment empties on insertion natively, so per-child appends
    // keep the same end state and order). Nodes marked for native passthrough (the loader's
    // pipeline batches its processed nodes into fragments for insertion performance) must pass
    // through untouched, never through the pipeline again.
    if (element.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      const fragment = newChild as unknown as DocumentFragment;
      const shouldDecompose =
        !!getSandboxConfig(this) &&
        Array.from(fragment.children).some((child) => isHijackingTag(child.tagName) && !isNativePassthroughNode(child));
      if (shouldDecompose) {
        Array.from(fragment.childNodes).forEach((child) => {
          appendChildInSandbox.call(this, child, refChild, anchorNode);
        });
        return newChild;
      }
    }

    // insertion-point ownership: a hijackable element landing on a patched mount point belongs to
    // the app owning that mount point, no matter who created it — except nodes a qiankun pipeline
    // marked for native passthrough, which must pass through untouched.
    // See docs/rfcs/insertion-point-ownership.md.
    const sandboxConfig = isNativePassthroughNode(element) ? undefined : getSandboxConfig(this);

    if (!isHijackingTag(element.tagName) || !sandboxConfig) {
      return appendChild.call(this, element, refChild) as T;
    }

    // Register the element under its insertion owner so the patched removeChild and the CSSOM
    // patch can recognize it later — otherwise its ledger entry would replay on every remount.
    // Re-insertion re-attributes: an element moved across mount points follows its new owner.
    const previousConfig = getSandboxConfig(element);
    if (previousConfig && previousConfig !== sandboxConfig) {
      warn(
        `Element ${element.tagName.toLowerCase()} previously owned by ${previousConfig.appName} is re-attributed to ${sandboxConfig.appName} as it is inserted into the latter's container`,
      );
    }
    setSandboxConfig(element, sandboxConfig);

    if (element.tagName) {
      switch (element.tagName) {
        case LINK_TAG_NAME:
        case STYLE_TAG_NAME: {
          const stylesheetElement = element as HTMLLinkElement | HTMLStyleElement;

          /*
           * Only rel=stylesheet links belong to the dynamic-stylesheet ledger that remounts
           * replay. Hint links (preload/modulepreload/preconnect/icon/…) still run through the
           * transformer — their URLs must resolve against the app entry and preload requests must
           * stay matchable by the pipeline fetch — but recording them would re-issue the hints on
           * every remount, and a hint's own removal could never settle the entry.
           */
          if (
            element.tagName === LINK_TAG_NAME &&
            !(stylesheetElement as HTMLLinkElement).relList.contains('stylesheet')
          ) {
            const { compartment, nodeTransformer, fetch, styleIsolation } = sandboxConfig;
            const transpiledHintElement = nodeTransformer(stylesheetElement, { compartment, fetch, styleIsolation });
            return appendChild.call(this, transpiledHintElement, refChild) as T;
          }

          Object.defineProperty(stylesheetElement, styleElementTargetSymbol, {
            value: target,
            writable: true,
            configurable: true,
          });

          const referenceNode = this.contains(refChild) ? refChild : null;

          const { compartment, nodeTransformer, fetch, styleIsolation } = sandboxConfig;
          const transpiledStyleSheetElement = nodeTransformer(stylesheetElement, {
            compartment,
            fetch,
            styleIsolation,
          });

          if (transpiledStyleSheetElement !== stylesheetElement) {
            setSandboxConfig(transpiledStyleSheetElement as HTMLElement, sandboxConfig);
          }

          const stylesheetTargetDetached = !document.contains(this);
          if (stylesheetTargetDetached) {
            warn(
              `Trying to append stylesheet element ${
                ('href' in transpiledStyleSheetElement && transpiledStyleSheetElement.href) ||
                transpiledStyleSheetElement.dataset.href
              } to a detached container which may cause unexpected behaviors!`,
            );
          }
          // FIXME we have to set the target container to global document to trigger style rendering while the real container was detached
          // An insertion positioned against a node living in the detached container can only land there,
          // the global document would reject a reference node as it is not its child.
          const targetContainerDOM =
            stylesheetTargetDetached && anchorNode?.parentNode !== this ? document[target] : this;
          const result = appendChild.call(targetContainerDOM, transpiledStyleSheetElement, referenceNode);

          // record the position among the static nodes thus we can keep order while remounting
          if (referenceNode && transpiledStyleSheetElement.parentNode === this) {
            defineNonEnumerableProperty(
              transpiledStyleSheetElement,
              styleElementRefNodeNo,
              getStaticNodeNo(transpiledStyleSheetElement, getSandboxConfig),
            );
          } else {
            // a moved element must not keep the position it was recorded at before
            Reflect.deleteProperty(transpiledStyleSheetElement, styleElementRefNodeNo);
          }
          // settle the entry the inserted element was recorded under, so that its previous owner,
          // which may be another sandbox, no longer replays it at its former position
          if (previousConfig) {
            settleDynamicStyleSheetElement(
              previousConfig.dynamicStyleSheetElements,
              stylesheetElement,
              replayedStylesheets,
            );
            if (previousConfig !== sandboxConfig && recordedStyleSheets) {
              releaseRecordedStyleSheet(recordedStyleSheets, stylesheetElement);
            }
          }
          if (recordedStyleSheets && transpiledStyleSheetElement instanceof HTMLStyleElement) {
            trackRecordedStyleSheet(recordedStyleSheets, transpiledStyleSheetElement);
          }
          // record dynamic style elements after insert succeed
          recordDynamicStyleSheetElement(
            sandboxConfig.dynamicStyleSheetElements,
            transpiledStyleSheetElement,
            replayedStylesheets,
          );

          return result as T;
        }

        case SCRIPT_TAG_NAME: {
          const scriptElement = element as HTMLScriptElement;
          const { compartment, dynamicExternalSyncScriptDeferredList, nodeTransformer, fetch } = sandboxConfig;

          const isModuleScript = scriptElement.type.toLowerCase() === 'module';
          const externalSyncMode =
            !isModuleScript && scriptElement.hasAttribute('src') && !scriptElement.hasAttribute('async');

          let transformerOpts: AssetsTranspilerOpts = {
            compartment,
            fetch,
            dynamicScript: true,
          };

          let queueSyncScript: () => void;
          if (externalSyncMode) {
            const { deferred, prevDeferred, queue } = prepareDeferredQueue(dynamicExternalSyncScriptDeferredList);
            transformerOpts = {
              ...transformerOpts,
              scriptTranspiledDeferred: deferred,
              prevScriptTranspiledDeferred: prevDeferred,
            } as ScriptTranspilerOpts;
            queueSyncScript = queue;
          }

          const transpiledScriptElement = nodeTransformer(scriptElement, transformerOpts);

          /*
            The target container of script element might be removed from current document.
            For example, the main application clears the DOM first during route switching, and then trigger unmount,
            at this time, the micro app may still be processing the logic of the route switching, and try to add nodes to the detached container,
            in this scenario, we have to append the script to global document head to trigger script evaluation
           */
          const scriptTargetDetached = !document.contains(this);
          if (scriptTargetDetached) {
            warn(
              `Trying to append script element ${
                transpiledScriptElement.src || transpiledScriptElement.dataset.src
              } to a detached container which may cause unexpected behaviors!`,
            );
          }
          /*
           FIXME we have to set the target container to global document to trigger script evaluation while the real container was detached,
           as dynamic append script element to detached element will not trigger script evaluation automatically.
           Unlike a stylesheet, a script stays in the detached container only when its reference node lives there,
           an insertion merely anchored there (e.g. `afterend` of the last child) still goes to the global document
           */
          const targetContainerDOM = scriptTargetDetached && refChild?.parentNode !== this ? document[target] : this;
          const result = appendChild.call(targetContainerDOM, transpiledScriptElement, refChild) as T;

          // the script have no src attribute after transpile, indicating that the script needs to wait for the src to be filled
          if (externalSyncMode && !transpiledScriptElement.hasAttribute('src')) {
            queueSyncScript!();
          }

          return result;
        }

        default:
          break;
      }
    }

    return appendChild.call(this, element, refChild) as T;
  }

  appendChildInSandbox[overwrittenSymbol] = true;

  return appendChildInSandbox;
}

export function getNewRemoveChild(
  nativeFn: typeof HTMLElement.prototype.removeChild,
  containerConfigGetter: (element: HTMLElement) => SandboxConfig | undefined,
  replayedStylesheets: ReplayedStylesheets,
  recordedStyleSheets?: RecordedStyleSheets,
) {
  function removeChildInSandbox<T extends Node>(this: HTMLHeadElement | HTMLBodyElement, child: T): T {
    const removeChild = nativeFn;

    const childElement = child as unknown as HTMLElement;
    const { tagName } = childElement;
    const containerConfig = containerConfigGetter(childElement);

    if (!isHijackingTag(tagName) || !containerConfig) {
      return removeChild.call(this, childElement) as T;
    }

    try {
      // container might have been removed while app unmounting if the removeChild action was async
      if (this.contains(childElement)) {
        const removedChild = removeChild.call(this, childElement) as T;
        // settle the dynamic style sheet only once it is removed, a removal the DOM rejects
        // (e.g. of a descendant that is not a child of this mount point) leaves it in place
        if (tagName === STYLE_TAG_NAME || tagName === LINK_TAG_NAME) {
          settleDynamicStyleSheetElement(containerConfig.dynamicStyleSheetElements, childElement, replayedStylesheets);
          if (recordedStyleSheets) releaseRecordedStyleSheet(recordedStyleSheets, childElement);
        }
        return removedChild;
      }
    } catch (e) {
      console.warn(e);
    }

    return removeChild.call(this, childElement) as T;
  }

  removeChildInSandbox[overwrittenSymbol] = true;
  return removeChildInSandbox;
}

export function rebuildCSSRules(
  styleSheetElements: Array<HTMLStyleElement | HTMLLinkElement>,
  reAppendElement: (stylesheetElement: HTMLStyleElement | HTMLLinkElement) => Promise<boolean>,
  recordedStyleSheets: RecordedStyleSheets,
  insertRule: typeof CSSStyleSheet.prototype.insertRule = CSSStyleSheet.prototype.insertRule,
): Array<Promise<void>> {
  return styleSheetElements.map(async (styleSheetElement) => {
    // re-append the dynamic stylesheet to sub-app container (returns false when already retained in container)
    await reAppendElement(styleSheetElement);
    if (styleSheetElement instanceof HTMLStyleElement) {
      /*
      Restore CSSOM rules and forward retained CSSStyleSheet references whenever the style element's
      associated sheet has been replaced (after DOM re-insertion or after the host detached and
      reattached the whole container).
      see https://www.w3.org/TR/cssom-1/#associated-css-style-sheet
       */
      const liveSheet = readNativeSheet(styleSheetElement);
      if (!liveSheet) return;

      const record = recordedStyleSheets.get(styleSheetElement);
      if (record?.active && record.sheet && record.sheet !== liveSheet) {
        const prevSheet = record.sheet;
        if (!styleSheetElement.textContent) {
          const { cssRules } = prevSheet;
          for (let i = 0; i < cssRules.length; i += 1) {
            insertRule.call(liveSheet, cssRules[i].cssText, liveSheet.cssRules.length);
          }
        }
        record.sheet = liveSheet;
        forwardRetainedStyleSheet(prevSheet, styleSheetElement, record);
      } else {
        trackRecordedStyleSheet(recordedStyleSheets, styleSheetElement, liveSheet);
      }
    }
  });
}
