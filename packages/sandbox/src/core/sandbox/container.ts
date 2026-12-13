import { type StyleIsolationOpts } from '@qiankunjs/shared';
import { nativeDocument, qiankunHeadTagName } from '../../consts';

export const QIANKUN_SCOPE_ATTR = 'data-qk-scope';
export const QIANKUN_PORTAL_ATTR = 'data-qk-portal';

export interface SandboxContainerPreparation {
  styleIsolation: StyleIsolationOpts;
  cleanup: () => void;
}

interface HeadPreparationState {
  head: HTMLElement;
  owners: Set<symbol>;
}

interface AttributePreparationState {
  originalHadAttr: boolean;
  originalValue: string | null;
  owners: Array<{ value: string; token: symbol }>;
}

const headPreparationStates = new WeakMap<HTMLElement, HeadPreparationState>();
const attributePreparationStates = new Map<string, WeakMap<HTMLElement, AttributePreparationState>>();

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getAttributeStateMap(attrName: string): WeakMap<HTMLElement, AttributePreparationState> {
  let map = attributePreparationStates.get(attrName);
  if (!map) {
    map = new WeakMap();
    attributePreparationStates.set(attrName, map);
  }
  return map;
}

function prepareContainerAttribute(container: HTMLElement, attrName: string, value: string): () => void {
  const states = getAttributeStateMap(attrName);
  let state = states.get(container);
  if (!state) {
    state = {
      originalHadAttr: container.hasAttribute(attrName),
      originalValue: container.getAttribute(attrName),
      owners: [],
    };
    states.set(container, state);
  }
  const token = Symbol(`sandbox-container-${attrName}-owner`);
  state.owners.push({ value, token });
  container.setAttribute(attrName, value);

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    const currentState = states.get(container);
    if (currentState !== state) return;
    const ownerIndex = currentState.owners.findIndex((owner) => owner.token === token);
    if (ownerIndex < 0) return;
    const wasCurrentOwner = ownerIndex === currentState.owners.length - 1;
    currentState.owners.splice(ownerIndex, 1);
    if (!wasCurrentOwner || container.getAttribute(attrName) !== value) {
      if (!currentState.owners.length) states.delete(container);
      return;
    }

    const previousOwner = currentState.owners.at(-1);
    if (previousOwner) {
      container.setAttribute(attrName, previousOwner.value);
      return;
    }
    if (currentState.originalHadAttr && currentState.originalValue !== null) {
      container.setAttribute(attrName, currentState.originalValue);
    } else {
      container.removeAttribute(attrName);
    }
    states.delete(container);
  };
}

export function createStyleIsolationOpts(appName: string): StyleIsolationOpts {
  const escaped = escapeCssAttributeValue(appName);
  return {
    appName,
    scopeRoot: `[${QIANKUN_SCOPE_ATTR}="${escaped}"], [${QIANKUN_PORTAL_ATTR}="${escaped}"]`,
    scopeLimit: `[${QIANKUN_SCOPE_ATTR}]:not([${QIANKUN_SCOPE_ATTR}="${escaped}"])`,
  };
}

export function ensureSandboxContainerHead(container: HTMLElement): {
  head: HTMLElement;
  cleanup: () => void;
} {
  const existingHead = container.querySelector<HTMLElement>(qiankunHeadTagName);
  const existingState = headPreparationStates.get(container);
  if (existingHead && existingState?.head === existingHead) {
    const token = Symbol('sandbox-container-head-owner');
    existingState.owners.add(token);
    return {
      head: existingHead,
      cleanup: () => {
        const currentState = headPreparationStates.get(container);
        if (currentState !== existingState || !currentState.owners.delete(token) || currentState.owners.size > 0)
          return;
        if (currentState.head.parentNode === container) container.removeChild(currentState.head);
        headPreparationStates.delete(container);
      },
    };
  }
  if (existingHead) {
    return { head: existingHead, cleanup: () => {} };
  }

  const head = nativeDocument.createElement(qiankunHeadTagName);
  const token = Symbol('sandbox-container-head-owner');
  const state: HeadPreparationState = { head, owners: new Set([token]) };
  headPreparationStates.set(container, state);
  container.insertBefore(head, container.firstChild);

  let cleaned = false;
  return {
    head,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      const currentState = headPreparationStates.get(container);
      if (currentState !== state || !currentState.owners.delete(token) || currentState.owners.size > 0) return;
      if (head.parentNode === container) container.removeChild(head);
      headPreparationStates.delete(container);
    },
  };
}

export function prepareSandboxContainerName(container: HTMLElement, appName: string): () => void {
  const cleanupName = prepareContainerAttribute(container, 'data-name', appName);
  const cleanupScope = prepareContainerAttribute(container, QIANKUN_SCOPE_ATTR, appName);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    cleanupScope();
    cleanupName();
  };
}

/**
 * Establish the DOM contract used by the standard sandbox preset.
 *
 * Cleanup only reverts state created by this call: an existing head is kept and
 * a host update made after preparation is never overwritten.
 */
export function prepareSandboxContainer(container: HTMLElement, appName: string): SandboxContainerPreparation {
  const cleanupName = prepareSandboxContainerName(container, appName);
  const { cleanup: cleanupHead } = ensureSandboxContainerHead(container);
  let cleaned = false;

  return {
    styleIsolation: createStyleIsolationOpts(appName),
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      cleanupHead();
      cleanupName();
    },
  };
}
