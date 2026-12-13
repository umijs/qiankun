/* eslint-disable @typescript-eslint/unbound-method */
/**
 * @author Kuitos
 * @since 2020-10-13
 */

import { Deferred, QiankunError, transpileStyleContent, transpileStyleRule } from '@qiankunjs/shared';
import { nativeDocument, nativeGlobal, qiankunHeadTagName } from '../../consts';
import { rebindTarget2Fn } from '../../core/utils';
import { createEventListenerLedger, type EventListenerLedger } from '../eventListenerLedger';
import { type Free, type IsolationPluginContext } from '../types';
import {
  getContainerBodyElement,
  getContainerHeadElement,
  getCurrentStylesheet,
  getNewRemoveChild,
  getOverwrittenAppendChildOrInsertBefore,
  getStaticChildNode,
  isHijackingTag,
  rebuildCSSRules,
  recordStyledComponentsCSSRules,
  releaseReplayedStylesheet,
  type ReplayedStylesheets,
  setReplayedStylesheet,
  styleElementRefNodeNo,
  styleElementTargetSymbol,
} from './common';
import { type SandboxConfig } from './types';

type PluginCompartment = IsolationPluginContext['compartment'];
type Unpatch = () => void;
// The patched mount point insertBefore accepts the node an insertion is positioned against.
type AnchoredInsertBefore = (newChild: Element, refChild: Node | null, anchorNode: Node) => Element;

function getRequiredContainer(getContainer: IsolationPluginContext['getContainer'], appName: string): HTMLElement {
  const container = getContainer();
  if (!container) {
    throw new QiankunError(`${appName} requires a container for DOM isolation`, 'container-required');
  }
  return container;
}

declare global {
  interface Document {
    [p: string]: unknown;
  }
}

interface DOMPrototypePatchState {
  refCount: number;
  nativeMutationObserverObserve: typeof MutationObserver.prototype.observe;
  patchedMutationObserverObserve: typeof MutationObserver.prototype.observe;
  nativeCompareDocumentPosition: typeof Node.prototype.compareDocumentPosition;
  patchedCompareDocumentPosition: typeof Node.prototype.compareDocumentPosition;
}

interface InsertAdjacentElementPatchState {
  refCount: number;
  nativeInsertAdjacentElement: typeof Element.prototype.insertAdjacentElement;
  patchedInsertAdjacentElement: typeof Element.prototype.insertAdjacentElement;
}

interface CSSOMPatchState {
  refCount: number;
  nativeInsertRule: typeof CSSStyleSheet.prototype.insertRule;
  patchedInsertRule: typeof CSSStyleSheet.prototype.insertRule;
}

interface StyleTextDescriptor extends PropertyDescriptor {
  get: (this: HTMLStyleElement) => string;
  set: (this: HTMLStyleElement, value: string | null) => void;
}

interface StyleTextPatchState {
  refCount: number;
  descriptors: Array<{
    property: 'innerHTML' | 'textContent';
    original: PropertyDescriptor | undefined;
    patched: StyleTextDescriptor;
  }>;
}

interface DynamicAppendSharedState {
  sandboxConfigs: WeakMap<object, SandboxConfig>;
  elementConfigs: WeakMap<HTMLElement, SandboxConfig>;
  containerOwners: WeakMap<HTMLElement, PluginCompartment>;
  domPrototypePatch?: DOMPrototypePatchState;
  // Kept apart from domPrototypePatch: qiankun copies that predate this patch already share that
  // state, which would make a newer copy skip installing it (or leave it behind on release).
  insertAdjacentElementPatch?: InsertAdjacentElementPatchState;
  cssomPatch?: CSSOMPatchState;
  styleTextPatch?: StyleTextPatchState;
  // Absent from the state created by a qiankun copy that predates it, thus set up lazily.
  replayedStylesheets?: ReplayedStylesheets;
}

/**
 * Prototype patches must be coordinated by the browser realm rather than by a
 * package module. Symbol.for lets independently bundled qiankun copies share
 * the same ref counts and element ownership metadata.
 */
const sharedStateSymbol = Symbol.for('qiankun.dynamicAppend.sharedState');
const sharedState = (() => {
  const existingState = Reflect.get(nativeGlobal, sharedStateSymbol) as DynamicAppendSharedState | undefined;
  if (existingState) return existingState;

  const state: DynamicAppendSharedState = {
    sandboxConfigs: new WeakMap(),
    elementConfigs: new WeakMap(),
    containerOwners: new WeakMap(),
  };
  Object.defineProperty(nativeGlobal, sharedStateSymbol, {
    configurable: true,
    enumerable: false,
    value: state,
    writable: false,
  });
  return state;
})();

const { containerOwners, elementConfigs, sandboxConfigs } = sharedState;
const replayedStylesheets = (sharedState.replayedStylesheets ??= {
  clones: new WeakMap(),
  recordedElements: new WeakMap(),
});
// Scripts may retain a document proxy across remounts; its getter must use the active installation.
const activeHeadPatchers = new WeakMap<PluginCompartment, (headElement: HTMLHeadElement) => void>();
const documentListenerLedgers = new WeakMap<PluginCompartment, EventListenerLedger>();

interface StylesheetPauseState {
  sheetDisabledStates: WeakMap<CSSStyleSheet, boolean>;
  linkDisabledStates: WeakMap<HTMLLinkElement, boolean>;
  trackedElements: Set<HTMLStyleElement | HTMLLinkElement>;
  pendingLoadCleanups: Map<HTMLLinkElement, () => void>;
}

const stylesheetPauseStates = new WeakMap<PluginCompartment, StylesheetPauseState>();

function disableStylesheetElement(
  element: HTMLStyleElement | HTMLLinkElement,
  state: StylesheetPauseState,
  sandboxConfig: SandboxConfig,
): void {
  state.trackedElements.add(element);
  const { sheet } = element;
  if (sheet) {
    if (!state.sheetDisabledStates.has(sheet)) {
      state.sheetDisabledStates.set(sheet, sheet.disabled);
    }
    sheet.disabled = true;
    return;
  }
  if (element.tagName === 'LINK') {
    const link = element as HTMLLinkElement;
    if (!state.linkDisabledStates.has(link)) {
      state.linkDisabledStates.set(link, Boolean(link.disabled));
    }
    link.disabled = true;
    if (!state.pendingLoadCleanups.has(link)) {
      const originalDisabled = state.linkDisabledStates.get(link) ?? false;
      const onLoad = () => {
        cleanup();
        if (sandboxConfig.paused && link.sheet) {
          if (!state.sheetDisabledStates.has(link.sheet)) {
            state.sheetDisabledStates.set(link.sheet, originalDisabled);
          }
          link.sheet.disabled = true;
        }
      };
      const cleanup = () => {
        link.removeEventListener('load', onLoad);
        state.pendingLoadCleanups.delete(link);
      };
      state.pendingLoadCleanups.set(link, cleanup);
      link.addEventListener('load', onLoad, { once: true });
    }
  }
}

function clearStylesheetPauseState(compartment: PluginCompartment, sandboxConfig?: SandboxConfig): void {
  if (sandboxConfig) {
    sandboxConfig.paused = false;
    sandboxConfig.onPausedStylesheetAttached = undefined;
  }
  const state = stylesheetPauseStates.get(compartment);
  if (!state) return;
  state.pendingLoadCleanups.forEach((cleanup) => cleanup());
  state.pendingLoadCleanups.clear();
  // Restore synthetic `disabled` set on unloaded <link> nodes so warm remount's cloneNode(true)
  // never inherits a stale disabled attribute; static <style> sheets stay disabled until DOM wipe.
  state.trackedElements.forEach((element) => {
    if (element.tagName === 'LINK') {
      const link = element as HTMLLinkElement;
      if (state.linkDisabledStates.has(link)) {
        link.disabled = state.linkDisabledStates.get(link)!;
        state.linkDisabledStates.delete(link);
      }
    }
  });
  state.trackedElements.clear();
}

const getSandboxConfig = (element: HTMLElement) => elementConfigs.get(element);
// Only the mount points carry both an owning config and instance-level insertion methods (installed
// by patchDocumentHeadAndBodyMethods); stylesheet elements and nodes resolved by DOM position have a
// config but never an own insertBefore.
const isPatchedMountPoint = (element: HTMLElement) =>
  Reflect.getOwnPropertyDescriptor(element, 'insertBefore') !== undefined && !!getSandboxConfig(element);
const setSandboxConfig = (element: HTMLElement, config: SandboxConfig) => elementConfigs.set(element, config);

/**
 * Ownership follows the stylesheet's current DOM position, consistent with the insertion-point
 * attribution model: a style inserted through a patched mount point already carries its config,
 * while one injected deeper inside a container (e.g. a CSS-in-JS custom insertion target)
 * resolves to the nearest tagged ancestor — the mount points are always tagged. The resolution
 * is cached back onto the element, so insertRule-heavy CSS-in-JS paths walk at most once.
 */
const resolveStyleOwnerConfig = (ownerNode: HTMLElement): SandboxConfig | undefined => {
  const attachedConfig = elementConfigs.get(ownerNode);
  if (attachedConfig) return attachedConfig;

  let ancestor = ownerNode.parentElement;
  while (ancestor) {
    const ancestorConfig = elementConfigs.get(ancestor);
    if (ancestorConfig) {
      elementConfigs.set(ownerNode, ancestorConfig);
      return ancestorConfig;
    }
    ancestor = ancestor.parentElement;
  }
  return undefined;
};

// Deliberately captured from Node.prototype at module load: an instance lookup like
// document.head.appendChild could pick up a host page's instance-level patch and leak it into
// container operations with the wrong receiver. An app monkey-patching the appendChild *it*
// sees stays effective regardless — its wrapper shadows our patched instance method on the
// mount point and delegates to it, so the pipeline runs underneath the wrapper (pinned by the
// patched-append e2e). Only prototype patches installed after this module loads are bypassed.
const fnCall = Function.prototype.call;
const fnApply = Function.prototype.apply;

const nativeAppendChild = Node.prototype.appendChild;
const nativeInsertBefore = Node.prototype.insertBefore;
const nativeRemoveChild = Node.prototype.removeChild;
const rawDocumentAddEventListener = nativeDocument.addEventListener.bind(nativeDocument);
const rawDocumentRemoveEventListener = nativeDocument.removeEventListener.bind(nativeDocument);

function createDocumentView(
  compartment: PluginCompartment,
  appName: string,
  getContainer: IsolationPluginContext['getContainer'],
  listenerLedger: EventListenerLedger,
): NonNullable<SandboxConfig['documentView']> {
  const getDocumentHeadElement = () => {
    const currentContainer = getRequiredContainer(getContainer, appName);
    const containerHeadElement = getContainerHeadElement(currentContainer);
    if (!containerHeadElement) {
      throw new QiankunError(
        `${appName} head element not existed while accessing document.head!`,
        'container-head-missing',
      );
    }
    // A streamed head and the adjacent inline script can enter live DOM in the same
    // insertion batch, before MutationObserver delivery. Never expose an unpatched head.
    if (containerOwners.get(currentContainer) === compartment) {
      activeHeadPatchers.get(compartment)?.(containerHeadElement);
    }
    return containerHeadElement;
  };
  const getDocumentBodyElement = () => {
    const currentContainer = getRequiredContainer(getContainer, appName);
    return getContainerBodyElement(currentContainer);
  };
  const modificationFns: {
    createElement?: typeof document.createElement;
    querySelector?: typeof document.querySelector;
    addEventListener?: typeof document.addEventListener;
    removeEventListener?: typeof document.removeEventListener;
  } = {};
  let createElementCache: { raw: typeof document.createElement; wrapper: typeof document.createElement } | undefined;
  let querySelectorCache: { raw: typeof document.querySelector; wrapper: typeof document.querySelector } | undefined;
  const wrapperToRaw = new WeakMap<object, CallableFunction>();

  const buildCreateElementWrapper = (
    target: Document,
    raw: typeof document.createElement,
  ): typeof document.createElement => {
    /* eslint-disable prefer-rest-params */
    return function createElement(): HTMLElement {
      const len = arguments.length;
      if (len === 0) return fnCall.call(raw, target) as HTMLElement;
      if (len === 1) return fnCall.call(raw, target, arguments[0]) as HTMLElement;
      if (len === 2) return fnCall.call(raw, target, arguments[0], arguments[1]) as HTMLElement;
      const args = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        args[i] = arguments[i];
      }
      return fnApply.call(raw, target, args) as HTMLElement;
    };
    /* eslint-enable prefer-rest-params */
  };

  const buildQuerySelectorWrapper = (
    target: Document,
    raw: typeof document.querySelector,
  ): typeof document.querySelector => {
    /* eslint-disable prefer-rest-params */
    return function querySelector(): Element | null {
      const len = arguments.length;
      if (len === 0) return fnCall.call(raw, target) as Element | null;
      const selector: unknown = arguments[0];
      if (selector === 'head') return getDocumentHeadElement();
      if (selector === 'body') return getDocumentBodyElement();
      if (len === 1) return fnCall.call(raw, target, selector) as Element | null;
      if (len === 2) return fnCall.call(raw, target, selector, arguments[1]) as Element | null;
      const args = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        args[i] = arguments[i];
      }
      return fnApply.call(raw, target, args) as Element | null;
    };
    /* eslint-enable prefer-rest-params */
  };

  return Proxy.revocable(document, {
    /**
     * Read and write must be paired, otherwise the write operation will leak to the global
     */
    set: (target, p, value: unknown) => {
      switch (p) {
        case 'createElement': {
          if (value == null) {
            modificationFns.createElement = undefined;
          } else if (typeof value === 'function') {
            const unwrapped = wrapperToRaw.get(value) as typeof document.createElement | undefined;
            if (unwrapped) {
              modificationFns.createElement = unwrapped === target.createElement ? undefined : unwrapped;
            } else {
              modificationFns.createElement = value as typeof document.createElement;
            }
          } else {
            modificationFns.createElement = value as typeof document.createElement;
          }
          break;
        }
        case 'querySelector': {
          if (value == null) {
            modificationFns.querySelector = undefined;
          } else if (typeof value === 'function') {
            const unwrapped = wrapperToRaw.get(value) as typeof document.querySelector | undefined;
            if (unwrapped) {
              modificationFns.querySelector = unwrapped === target.querySelector ? undefined : unwrapped;
            } else {
              modificationFns.querySelector = value as typeof document.querySelector;
            }
          } else {
            modificationFns.querySelector = value as typeof document.querySelector;
          }
          break;
        }
        case 'addEventListener': {
          if (value == null || value === listenerLedger.addEventListener) {
            modificationFns.addEventListener = undefined;
          } else {
            modificationFns.addEventListener = value as typeof document.addEventListener;
          }
          break;
        }
        case 'removeEventListener': {
          if (value == null || value === listenerLedger.removeEventListener) {
            modificationFns.removeEventListener = undefined;
          } else {
            modificationFns.removeEventListener = value as typeof document.removeEventListener;
          }
          break;
        }
        default:
          target[p as keyof Document] = value;
          break;
      }

      return true;
    },
    get: (target, p, receiver) => {
      switch (p) {
        case 'createElement': {
          // Ownership is decided at insertion time (insertion-point attribution), so creation
          // needs no bookkeeping anymore — only the app-level override recorded by the paired
          // setter must keep being honored.
          const current = modificationFns.createElement || target.createElement;
          if (createElementCache?.raw === current) {
            return createElementCache.wrapper;
          }
          const wrapper = buildCreateElementWrapper(target, current);
          if (typeof current === 'function') {
            wrapperToRaw.set(wrapper, current);
          }
          createElementCache = { raw: current, wrapper };
          return wrapper;
        }

        case 'querySelector': {
          const current = modificationFns.querySelector || target.querySelector;
          if (querySelectorCache?.raw === current) {
            return querySelectorCache.wrapper;
          }
          const wrapper = buildQuerySelectorWrapper(target, current);
          if (typeof current === 'function') {
            wrapperToRaw.set(wrapper, current);
          }
          querySelectorCache = { raw: current, wrapper };
          return wrapper;
        }

        case 'addEventListener': {
          return modificationFns.addEventListener ?? listenerLedger.addEventListener;
        }

        case 'removeEventListener': {
          return modificationFns.removeEventListener ?? listenerLedger.removeEventListener;
        }

        case 'head': {
          return getDocumentHeadElement();
        }

        case 'body': {
          return getDocumentBodyElement();
        }

        default:
          break;
      }

      const value = target[p as keyof Document];
      // must rebind the function to the target otherwise it will cause illegal invocation error
      return rebindTarget2Fn(target, value, receiver);
    },
  });
}

function patchDocument(
  compartment: PluginCompartment,
  appName: string,
  getContainer: IsolationPluginContext['getContainer'],
  sandboxConfig: SandboxConfig,
  listenerLedger: EventListenerLedger,
): Unpatch {
  const container = getRequiredContainer(getContainer, appName);
  // A bootstrap patch may still own the container on its first mount.
  if (containerOwners.get(container) === compartment) return () => {};

  const { ensureHeadPatched, unpatch } = patchDocumentHeadAndBodyMethods(container, compartment);
  activeHeadPatchers.set(compartment, ensureHeadPatched);
  // The view resolves its container lazily, so one view spans every warm mount. Keeping a
  // revoker for a newly-created view on each mount would otherwise retain every old view.
  sandboxConfig.documentView ??= createDocumentView(compartment, appName, getContainer, listenerLedger);

  compartment.defineUnshadowableGlobals({
    document: { value: sandboxConfig.documentView.proxy, writable: false, enumerable: true, configurable: true },
  });

  containerOwners.set(container, compartment);

  return () => {
    unpatch();
    if (activeHeadPatchers.get(compartment) === ensureHeadPatched) {
      activeHeadPatchers.delete(compartment);
    }
    if (containerOwners.get(container) === compartment) {
      containerOwners.delete(container);
    }
  };
}

function patchDocumentHeadAndBodyMethods(
  container: HTMLElement,
  compartment: PluginCompartment,
): { ensureHeadPatched: (headElement: HTMLHeadElement) => void; unpatch: Unpatch } {
  // tag the mount points with the owning app config, so fragment-wrapped children (parsed via
  // innerHTML rather than the sandboxed createElement) can inherit it during decomposition
  const tagMountPoint = (mountPoint: HTMLElement) => {
    const sandboxConfig = sandboxConfigs.get(compartment);
    if (sandboxConfig) setSandboxConfig(mountPoint, sandboxConfig);
  };
  // A follow-up app may have re-tagged a shared mount point, so only clear this app's own stamp —
  // otherwise a disposed sandbox could still be resolved as a style owner by DOM position.
  const untagMountPoint = (mountPoint: HTMLElement) => {
    if (elementConfigs.get(mountPoint) === sandboxConfigs.get(compartment)) {
      elementConfigs.delete(mountPoint);
    }
  };

  const patchedHeadMethods = {
    appendChild: getOverwrittenAppendChildOrInsertBefore(
      nativeAppendChild,
      getSandboxConfig,
      'head',
      setSandboxConfig,
      replayedStylesheets,
    ),
    insertBefore: getOverwrittenAppendChildOrInsertBefore(
      nativeInsertBefore,
      getSandboxConfig,
      'head',
      setSandboxConfig,
      replayedStylesheets,
    ),
    removeChild: getNewRemoveChild(nativeRemoveChild, getSandboxConfig, replayedStylesheets),
  };
  const patchedHeads = new Set<HTMLHeadElement>();
  let released = false;
  const ensureHeadPatched = (headElement: HTMLHeadElement) => {
    // Repeated getters and observer delivery must preserve wrappers installed by the app.
    if (released || patchedHeads.has(headElement)) return;
    tagMountPoint(headElement);
    Object.assign(headElement, patchedHeadMethods);
    patchedHeads.add(headElement);
  };
  const containerHeadElement = getContainerHeadElement(container);
  let observer: MutationObserver | undefined;
  if (!containerHeadElement) {
    // Keep eager patching for head references obtained without the sandbox document getter.
    observer = new MutationObserver(() => {
      const headElement = getContainerHeadElement(container);
      if (headElement) {
        if (containerOwners.get(container) === compartment) ensureHeadPatched(headElement);
        observer?.disconnect();
      }
    });
    observer.observe(container, { subtree: true, childList: true });
  } else {
    ensureHeadPatched(containerHeadElement);
  }

  const containerBodyElement = container;
  tagMountPoint(containerBodyElement);
  const patchedBodyMethods = {
    appendChild: getOverwrittenAppendChildOrInsertBefore(
      nativeAppendChild,
      getSandboxConfig,
      'body',
      setSandboxConfig,
      replayedStylesheets,
    ),
    insertBefore: getOverwrittenAppendChildOrInsertBefore(
      nativeInsertBefore,
      getSandboxConfig,
      'body',
      setSandboxConfig,
      replayedStylesheets,
    ),
    removeChild: getNewRemoveChild(nativeRemoveChild, getSandboxConfig, replayedStylesheets),
  };
  Object.assign(containerBodyElement, patchedBodyMethods);

  const unpatch = () => {
    released = true;
    observer?.disconnect();
    patchedHeads.forEach((headElement) => {
      if (headElement.appendChild === patchedHeadMethods.appendChild) {
        Reflect.deleteProperty(headElement, 'appendChild');
      }
      if (headElement.insertBefore === patchedHeadMethods.insertBefore) {
        Reflect.deleteProperty(headElement, 'insertBefore');
      }
      if (headElement.removeChild === patchedHeadMethods.removeChild) {
        Reflect.deleteProperty(headElement, 'removeChild');
      }
      untagMountPoint(headElement);
    });
    patchedHeads.clear();

    if (containerBodyElement.appendChild === patchedBodyMethods.appendChild) {
      Reflect.deleteProperty(containerBodyElement, 'appendChild');
    }
    if (containerBodyElement.insertBefore === patchedBodyMethods.insertBefore) {
      Reflect.deleteProperty(containerBodyElement, 'insertBefore');
    }
    if (containerBodyElement.removeChild === patchedBodyMethods.removeChild) {
      Reflect.deleteProperty(containerBodyElement, 'removeChild');
    }
    untagMountPoint(containerBodyElement);
  };

  return { ensureHeadPatched, unpatch };
}

function patchDOMPrototypeFns(): Unpatch {
  let state = sharedState.domPrototypePatch;
  if (!state) {
    // patch MutationObserver.prototype.observe to avoid type error
    // https://github.com/umijs/qiankun/issues/2406
    const nativeMutationObserverObserve = MutationObserver.prototype.observe;
    const patchedMutationObserverObserve = function observe(
      this: MutationObserver,
      target: Node,
      options: MutationObserverInit,
    ) {
      const realTarget = target instanceof Document ? nativeDocument : target;
      return nativeMutationObserverObserve.call(this, realTarget, options);
    };

    // patch Node.prototype.compareDocumentPosition to avoid type error
    const nativeCompareDocumentPosition = Node.prototype.compareDocumentPosition;
    const patchedCompareDocumentPosition = function compareDocumentPosition(this: Node, node: Node) {
      const realNode = node instanceof Document ? nativeDocument : node;
      return nativeCompareDocumentPosition.call(this, realNode);
    };

    state = {
      refCount: 0,
      nativeMutationObserverObserve,
      patchedMutationObserverObserve,
      nativeCompareDocumentPosition,
      patchedCompareDocumentPosition,
    };
    sharedState.domPrototypePatch = state;
    MutationObserver.prototype.observe = patchedMutationObserverObserve;
    Node.prototype.compareDocumentPosition = patchedCompareDocumentPosition;
  }

  state.refCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.refCount -= 1;
    if (state.refCount > 0) return;

    // Do not clobber a host patch installed after qiankun's patch.
    if (MutationObserver.prototype.observe === state.patchedMutationObserverObserve) {
      MutationObserver.prototype.observe = state.nativeMutationObserverObserve;
    }
    if (Node.prototype.compareDocumentPosition === state.patchedCompareDocumentPosition) {
      Node.prototype.compareDocumentPosition = state.nativeCompareDocumentPosition;
    }
    if (sharedState.domPrototypePatch === state) {
      delete sharedState.domPrototypePatch;
    }
  };
}

function patchInsertAdjacentElement(): Unpatch {
  let state = sharedState.insertAdjacentElementPatch;
  if (!state) {
    /*
     * patch Element.prototype.insertAdjacentElement: it is an insertion into the parent of its
     * receiver (or into the receiver itself), thus it bypasses the instance-level appendChild /
     * insertBefore wrappers on the mount points — e.g. Vite inserts its dynamic styles right after
     * the previously inserted one. When the insertion point is a patched mount point, delegate to
     * the mount point's own insertBefore so the element is attributed, transpiled and recorded
     * exactly like any other dynamic insertion. Anything else stays native.
     * See https://github.com/umijs/qiankun/issues/3018
     */
    const nativeInsertAdjacentElement = Element.prototype.insertAdjacentElement;
    const patchedInsertAdjacentElement = function insertAdjacentElement(
      this: Element,
      where: InsertPosition,
      element: Element,
    ): Element | null {
      if (isHijackingTag(element.tagName)) {
        const position = String(where).toLowerCase();
        const mountPoint = position === 'afterbegin' || position === 'beforeend' ? this : this.parentNode;
        if (mountPoint instanceof HTMLElement && isPatchedMountPoint(mountPoint)) {
          switch (position) {
            case 'beforebegin':
              return mountPoint.insertBefore(element, this);
            case 'afterbegin':
              return mountPoint.insertBefore(element, mountPoint.firstChild);
            case 'beforeend':
              return mountPoint.insertBefore(element, null);
            case 'afterend':
              // the receiver anchors the insertion even when it is the last child, so that a
              // detached mount point keeps a stylesheet rather than redirecting it as a plain append
              return (mountPoint.insertBefore as AnchoredInsertBefore).call(
                mountPoint,
                element,
                this.nextSibling,
                this,
              );
            default:
              break;
          }
        }
      }
      return nativeInsertAdjacentElement.call(this, where, element);
    };

    state = { refCount: 0, nativeInsertAdjacentElement, patchedInsertAdjacentElement };
    sharedState.insertAdjacentElementPatch = state;
    Element.prototype.insertAdjacentElement = patchedInsertAdjacentElement;
  }

  state.refCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.refCount -= 1;
    if (state.refCount > 0) return;

    // Do not clobber a host patch installed after qiankun's patch.
    if (Element.prototype.insertAdjacentElement === state.patchedInsertAdjacentElement) {
      Element.prototype.insertAdjacentElement = state.nativeInsertAdjacentElement;
    }
    if (sharedState.insertAdjacentElementPatch === state) {
      delete sharedState.insertAdjacentElementPatch;
    }
  };
}

function patchCSSOM(): Unpatch {
  let state = sharedState.cssomPatch;
  if (!state) {
    const nativeInsertRule = CSSStyleSheet.prototype.insertRule;
    const patchedInsertRule = function insertRule(this: CSSStyleSheet, rule: string, index?: number): number {
      const ownerNode = this.ownerNode as HTMLElement | null;
      if (ownerNode) {
        const config = resolveStyleOwnerConfig(ownerNode);
        if (config?.styleIsolation) {
          const scopedRule = transpileStyleRule(rule, config.styleIsolation);
          return nativeInsertRule.call(this, scopedRule, index);
        }
      }
      return nativeInsertRule.call(this, rule, index);
    };

    state = { refCount: 0, nativeInsertRule, patchedInsertRule };
    sharedState.cssomPatch = state;
    CSSStyleSheet.prototype.insertRule = patchedInsertRule;
  }

  state.refCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.refCount -= 1;
    if (state.refCount > 0) return;

    // Preserve patches installed by the host after qiankun initialized.
    if (CSSStyleSheet.prototype.insertRule === state.patchedInsertRule) {
      CSSStyleSheet.prototype.insertRule = state.nativeInsertRule;
    }
    if (sharedState.cssomPatch === state) {
      delete sharedState.cssomPatch;
    }
  };
}

function patchStyleText(): Unpatch {
  let state = sharedState.styleTextPatch;
  if (!state) {
    const descriptors: StyleTextPatchState['descriptors'] = [];
    for (const property of ['innerHTML', 'textContent'] as const) {
      const original = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, property);
      let prototype: object | null = HTMLStyleElement.prototype;
      let descriptor: PropertyDescriptor | undefined;
      while (prototype && !descriptor) {
        descriptor = Object.getOwnPropertyDescriptor(prototype, property);
        prototype = Reflect.getPrototypeOf(prototype);
      }
      const native = descriptor as StyleTextDescriptor;
      const patched: StyleTextDescriptor = {
        configurable: true,
        enumerable: native.enumerable,
        get: native.get,
        set(this: HTMLStyleElement, value: string | null) {
          // Static loader styles are transformed on detached hosts. Resolve the actual live
          // node by its container here, rather than installing accessors on those temporary hosts.
          const config = resolveStyleOwnerConfig(this);
          if (config?.updateStyleText) {
            config.updateStyleText(this, value === null ? '' : String(value));
          } else {
            native.set.call(this, value);
          }
          if (config?.paused) {
            config.onPausedStylesheetAttached?.(this);
          }
        },
      };
      Object.defineProperty(HTMLStyleElement.prototype, property, patched);
      descriptors.push({ property, original, patched });
    }
    state = { refCount: 0, descriptors };
    sharedState.styleTextPatch = state;
  }
  state.refCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.refCount -= 1;
    if (state.refCount > 0) return;
    for (const { property, original, patched } of state.descriptors) {
      if (Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, property)?.set !== patched.set) continue;
      if (original) Object.defineProperty(HTMLStyleElement.prototype, property, original);
      else Reflect.deleteProperty(HTMLStyleElement.prototype, property);
    }
    if (sharedState.styleTextPatch === state) delete sharedState.styleTextPatch;
  };
}

export function patchStandardSandbox(
  context: IsolationPluginContext,
  phase: 'bootstrap' | 'mount' = 'bootstrap',
): Free {
  const { appName, compartment, getContainer, config } = context;
  const { nodeTransformer, fetch, styleIsolation, getAssetBaseURI = () => nativeDocument.baseURI } = config;
  let sandboxConfig = sandboxConfigs.get(compartment);
  if (!sandboxConfig) {
    sandboxConfig = {
      appName,
      compartment,
      fetch,
      nodeTransformer,
      styleIsolation,
      // The realm-wide setter can belong to another bundled qiankun copy. Keep the writer on
      // the owner so it uses the same shared asset scope that this controller will dispose.
      updateStyleText: styleIsolation
        ? (style, cssText) =>
            transpileStyleContent(style, cssText, getAssetBaseURI(), { compartment, fetch, styleIsolation })
        : undefined,
      dynamicStyleSheetElements: [],
      dynamicExternalSyncScriptDeferredList: [],
    };
    sandboxConfigs.set(compartment, sandboxConfig);
  }
  let listenerLedger = documentListenerLedgers.get(compartment);
  if (!listenerLedger) {
    listenerLedger = createEventListenerLedger({
      addEventListener: rawDocumentAddEventListener,
      removeEventListener: rawDocumentRemoveEventListener,
    });
    documentListenerLedgers.set(compartment, listenerLedger);
  }
  // all dynamic style sheets are stored in proxy container
  const { dynamicStyleSheetElements } = sandboxConfig;

  const unpatchDocument = patchDocument(compartment, appName, getContainer, sandboxConfig, listenerLedger);
  const unpatchDOMPrototype = patchDOMPrototypeFns();
  const unpatchInsertAdjacentElement = patchInsertAdjacentElement();
  const unpatchCSSOM = styleIsolation ? patchCSSOM() : undefined;
  const unpatchStyleText = styleIsolation ? patchStyleText() : undefined;
  const freeMountListeners = phase === 'mount' ? listenerLedger.enterMount() : undefined;

  let released = false;
  return function free() {
    clearStylesheetPauseState(compartment, sandboxConfig);
    if (freeMountListeners) {
      freeMountListeners();
    } else {
      listenerLedger.detachBootstrap();
    }

    if (!released) {
      released = true;
      // release the overwritten document
      unpatchDocument();

      unpatchCSSOM?.();
      unpatchStyleText?.();
      unpatchInsertAdjacentElement();
      unpatchDOMPrototype();
    }

    recordStyledComponentsCSSRules(dynamicStyleSheetElements);

    // As now the sub app content all wrapped with a special id container,
    // the dynamic style sheet could be removed automatically while unmounting
    return async (container?: HTMLElement) => {
      if (!container) {
        throw new QiankunError(
          `${appName} requires a container while rebuilding DOM side effects`,
          'container-required',
        );
      }
      await attachRecordedStylesheets(appName, dynamicStyleSheetElements, container);
      if (phase === 'bootstrap') {
        listenerLedger.reattachBootstrap();
      }
    };
  };
}

const disposedNodeTransformer: SandboxConfig['nodeTransformer'] = () => {
  throw new QiankunError('The owning sandbox has been disposed', 'compartment-disposed');
};
const disposedFetch: SandboxConfig['fetch'] = () =>
  Promise.reject(new QiankunError('The owning sandbox has been disposed', 'compartment-disposed'));

export function pauseStandardSandbox(context: IsolationPluginContext): void {
  const { compartment, getContainer } = context;
  documentListenerLedgers.get(compartment)?.pause();
  const sandboxConfig = sandboxConfigs.get(compartment);
  if (!sandboxConfig || sandboxConfig.paused) return;

  sandboxConfig.paused = true;
  let state = stylesheetPauseStates.get(compartment);
  if (!state) {
    state = {
      sheetDisabledStates: new WeakMap(),
      linkDisabledStates: new WeakMap(),
      trackedElements: new Set(),
      pendingLoadCleanups: new Map(),
    };
    stylesheetPauseStates.set(compartment, state);
  }
  sandboxConfig.onPausedStylesheetAttached = (element) => {
    if (sandboxConfig.paused) disableStylesheetElement(element, state, sandboxConfig);
  };

  const container = getContainer();
  if (container) {
    container
      .querySelectorAll<HTMLStyleElement | HTMLLinkElement>('style, link[rel="stylesheet"]')
      .forEach((element) => disableStylesheetElement(element, state, sandboxConfig));
  }
  sandboxConfig.dynamicStyleSheetElements.forEach((element) => {
    const current = getCurrentStylesheet(replayedStylesheets, element) as HTMLStyleElement | HTMLLinkElement;
    disableStylesheetElement(current, state, sandboxConfig);
  });
}

export function resumeStandardSandbox(context: IsolationPluginContext): void {
  const { compartment } = context;
  const sandboxConfig = sandboxConfigs.get(compartment);
  if (sandboxConfig?.paused) {
    sandboxConfig.paused = false;
    sandboxConfig.onPausedStylesheetAttached = undefined;
    const state = stylesheetPauseStates.get(compartment);
    if (state) {
      state.pendingLoadCleanups.forEach((cleanup) => cleanup());
      state.pendingLoadCleanups.clear();
      state.trackedElements.forEach((element) => {
        const { sheet } = element;
        if (element.tagName === 'LINK' && state.linkDisabledStates.has(element as HTMLLinkElement)) {
          const link = element as HTMLLinkElement;
          const originalDisabled = state.linkDisabledStates.get(link)!;
          link.disabled = originalDisabled;
          state.linkDisabledStates.delete(link);
          if (sheet) {
            sheet.disabled = state.sheetDisabledStates.has(sheet)
              ? state.sheetDisabledStates.get(sheet)!
              : originalDisabled;
            state.sheetDisabledStates.delete(sheet);
          }
        } else if (sheet && state.sheetDisabledStates.has(sheet)) {
          sheet.disabled = state.sheetDisabledStates.get(sheet)!;
          state.sheetDisabledStates.delete(sheet);
        }
      });
      state.trackedElements.clear();
    }
  }
  documentListenerLedgers.get(compartment)?.resume();
}

/** Drop terminal DOM state without invalidating the views and ledgers needed by warm remounts. */
export function disposeStandardSandbox(compartment: PluginCompartment): void {
  activeHeadPatchers.delete(compartment);
  const listenerLedger = documentListenerLedgers.get(compartment);
  if (listenerLedger) {
    documentListenerLedgers.delete(compartment);
    listenerLedger.dispose();
  }
  const config = sandboxConfigs.get(compartment);
  clearStylesheetPauseState(compartment, config);
  stylesheetPauseStates.delete(compartment);
  if (!config) return;
  sandboxConfigs.delete(compartment);
  config.documentView?.revoke();
  config.documentView = undefined;
  config.dynamicStyleSheetElements.forEach((element) => releaseReplayedStylesheet(replayedStylesheets, element));
  config.dynamicStyleSheetElements.length = 0;
  config.dynamicExternalSyncScriptDeferredList.length = 0;
  // Retained DOM elements may still reference this config through weak ownership metadata.
  // Leave only inert state there, never the transformer's container/configuration closures.
  config.nodeTransformer = disposedNodeTransformer;
  config.fetch = disposedFetch;
  config.styleIsolation = undefined;
  config.updateStyleText = undefined;
}

async function attachRecordedStylesheets(
  appName: string,
  dynamicStyleSheetElements: SandboxConfig['dynamicStyleSheetElements'],
  container: HTMLElement,
): Promise<void> {
  // the node still representing a recorded stylesheet in the container, if any
  const getRetainedNode = (element: HTMLStyleElement | HTMLLinkElement): Element | null => {
    const currentNode = getCurrentStylesheet(replayedStylesheets, element);
    if (container.contains(currentNode)) return currentNode;
    if ('rel' in element && element.rel === 'stylesheet' && element.href)
      return container.querySelector(`link[rel=stylesheet][href="${element.href}"]`);
    return null;
  };

  // The ledger is kept in document order, so every replayed stylesheet must follow the previous
  // one replayed into (or retained in) the same parent, wherever its position among the static
  // nodes points to.
  const lastReplayedElements = new Map<Node, Node>();
  await Promise.all(
    rebuildCSSRules(dynamicStyleSheetElements, async (stylesheetElement) => {
      const retainedNode = getRetainedNode(stylesheetElement);
      // a retained stylesheet stays where it is, but the ones replayed after it must follow it
      if (retainedNode?.parentNode) lastReplayedElements.set(retainedNode.parentNode, retainedNode);
      if (!retainedNode) {
        const mountDom =
          stylesheetElement[styleElementTargetSymbol] === 'head'
            ? (() => {
                const containerHeadElement = getContainerHeadElement(container);
                if (!containerHeadElement) {
                  throw new QiankunError(
                    `${appName} container ${qiankunHeadTagName} element not ready while rebuilding!`,
                    'container-head-missing',
                  );
                }
                return containerHeadElement;
              })()
            : container;

        let styleElement = stylesheetElement;

        const deferred = new Deferred<boolean>();
        if ('rel' in styleElement && styleElement.rel === 'stylesheet' && styleElement.href) {
          // micro app rendering should wait unit the rebuilding link element is loaded, otherwise it may cause style blink
          // As one external link element will just trigger loaded event once, although we append it multiple times, we need to clone it before every appending
          styleElement = styleElement.cloneNode(true) as HTMLLinkElement;
          // the clone stands in for the recorded element: it must not pass for a static node, and
          // removing or moving it settles the recorded entry
          const ownerConfig = getSandboxConfig(stylesheetElement);
          if (ownerConfig) setSandboxConfig(styleElement, ownerConfig);
          setReplayedStylesheet(replayedStylesheets, stylesheetElement, styleElement);
          styleElement.onload = () => deferred.resolve(true);
          styleElement.onerror = () => deferred.resolve(false);
        } else {
          deferred.resolve(true);
        }

        const refNo = stylesheetElement[styleElementRefNodeNo];
        // the static content may have changed since, in that case the element goes to the end of mountDom
        let refNode = typeof refNo === 'number' ? getStaticChildNode(mountDom, refNo, getSandboxConfig) : null;
        const lastReplayedElement = lastReplayedElements.get(mountDom);
        if (
          refNode &&
          lastReplayedElement &&
          lastReplayedElement.compareDocumentPosition(refNode) & Node.DOCUMENT_POSITION_PRECEDING
        ) {
          refNode = lastReplayedElement.nextSibling;
        }
        nativeInsertBefore.call(mountDom, styleElement, refNode);
        lastReplayedElements.set(mountDom, styleElement);

        return deferred.promise;
      }

      return false;
    }),
  );
}

/**
 * Re-attach recorded dynamic stylesheets that are no longer connected to the container.
 *
 * Covers the first-mount-after-wipe race: when app X starts loading while app Y still occupies the
 * shared container, Y's unmount clears the DOM X streamed during its loading phase — including the
 * stylesheets X's scripts injected dynamically (e.g. Vite dev CSS-as-JS modules). X itself has never
 * been unmounted, so no rebuild was captured for it; without this pass those styles are lost while
 * the (cached, never re-executed) modules believe they are still attached. Idempotent for the regular
 * remount path: already-attached elements are skipped.
 */
export function reattachDynamicStylesheets(compartment: PluginCompartment, container: HTMLElement): Promise<void> {
  const sandboxConfig = sandboxConfigs.get(compartment);
  if (!sandboxConfig) return Promise.resolve();
  return attachRecordedStylesheets(sandboxConfig.appName, sandboxConfig.dynamicStyleSheetElements, container);
}
