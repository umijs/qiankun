import { type StyleIsolationOpts } from '@qiankunjs/shared';
import { nativeDocument, qiankunHeadTagName } from '../../consts';

export interface SandboxContainerPreparation {
  styleIsolation: StyleIsolationOpts;
  cleanup: () => void;
}

interface HeadPreparationState {
  head: HTMLElement;
  owners: Set<symbol>;
}

interface NamePreparationState {
  originalHadName: boolean;
  originalName: string | null;
  owners: Array<{ appName: string; token: symbol }>;
}

const headPreparationStates = new WeakMap<HTMLElement, HeadPreparationState>();
const namePreparationStates = new WeakMap<HTMLElement, NamePreparationState>();

export function createStyleIsolationOpts(appName: string): StyleIsolationOpts {
  return { appName, scopeRoot: `[data-name="${appName}"]` };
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
    const containerRef = new WeakRef(container);
    let cleaned = false;
    return {
      head: existingHead,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        const currentContainer = containerRef.deref();
        if (!currentContainer) return;
        const currentState = headPreparationStates.get(currentContainer);
        if (!currentState || !currentState.owners.delete(token) || currentState.owners.size > 0) return;
        if (currentState.head.parentNode === currentContainer) currentContainer.removeChild(currentState.head);
        headPreparationStates.delete(currentContainer);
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

  const containerRef = new WeakRef(container);
  let cleaned = false;
  return {
    head,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      const currentContainer = containerRef.deref();
      if (!currentContainer) return;
      const currentState = headPreparationStates.get(currentContainer);
      if (!currentState || !currentState.owners.delete(token) || currentState.owners.size > 0) return;
      if (currentState.head.parentNode === currentContainer) currentContainer.removeChild(currentState.head);
      headPreparationStates.delete(currentContainer);
    },
  };
}

export function prepareSandboxContainerName(container: HTMLElement, appName: string): () => void {
  let state = namePreparationStates.get(container);
  if (!state) {
    state = {
      originalHadName: container.hasAttribute('data-name'),
      originalName: container.getAttribute('data-name'),
      owners: [],
    };
    namePreparationStates.set(container, state);
  }
  const token = Symbol('sandbox-container-name-owner');
  state.owners.push({ appName, token });
  container.dataset.name = appName;

  const containerRef = new WeakRef(container);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    const currentContainer = containerRef.deref();
    if (!currentContainer) return;
    const currentState = namePreparationStates.get(currentContainer);
    if (!currentState) return;
    const ownerIndex = currentState.owners.findIndex((owner) => owner.token === token);
    if (ownerIndex < 0) return;
    const wasCurrentOwner = ownerIndex === currentState.owners.length - 1;
    currentState.owners.splice(ownerIndex, 1);
    if (!wasCurrentOwner || currentContainer.dataset.name !== appName) {
      if (!currentState.owners.length) namePreparationStates.delete(currentContainer);
      return;
    }

    const previousOwner = currentState.owners.at(-1);
    if (previousOwner) {
      currentContainer.dataset.name = previousOwner.appName;
      return;
    }
    if (currentState.originalHadName && currentState.originalName !== null) {
      currentContainer.setAttribute('data-name', currentState.originalName);
    } else {
      currentContainer.removeAttribute('data-name');
    }
    namePreparationStates.delete(currentContainer);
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
