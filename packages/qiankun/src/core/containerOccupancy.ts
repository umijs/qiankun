/**
 * Container occupancy gate (docs/rfcs/container-occupancy-gate.md).
 *
 * Serializes the DOM writes of micro apps sharing one container element. An app's occupancy is
 * two independent critical sections rather than one long hold — the load-phase streaming render
 * and the mount→unmount period — each acquired and released by loadApp at its own boundaries.
 *
 * The registry is keyed by container element reference: a host re-render that produces a fresh
 * element never contends with holds on the old one. The holding token is the hold object's
 * identity (not the app name), so same-name multi-instance apps stay unambiguous. Waiters are
 * granted FIFO.
 */

import { warn } from '@qiankunjs/shared';

export interface ContainerHold {
  /**
   * True while this hold is the container's current occupancy. Backed by the same flag the
   * release flips, so "am I still the holder" and "release is a no-op" can never disagree.
   */
  readonly held: boolean;
  /** Idempotent: failure fallbacks and the regular release point may both fire for one hold. */
  release(): void;
}

interface ContainerWaiter {
  appName: string;
  grant: (hold: ContainerHold) => void;
}

interface ContainerHolding {
  held: boolean;
  /** Current holder's app name, kept only for the dev waiting diagnosis. */
  holderName: string | undefined;
  queue: Set<ContainerWaiter>;
}

const holdings = new WeakMap<HTMLElement, ContainerHolding>();

/**
 * Waiting longer than this on a held container almost always means the previous app was never
 * unmounted. Correctness comes first, so there is no forced timeout — only a dev diagnosis.
 */
const WAITING_DIAGNOSIS_DELAY = 3_000;

function toAbortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

export function acquireContainer(
  container: HTMLElement,
  appName: string,
  signal?: AbortSignal,
): Promise<ContainerHold> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
  let holding = holdings.get(container);
  if (!holding) {
    holding = { held: false, holderName: undefined, queue: new Set() };
    holdings.set(container, holding);
  }

  if (!holding.held) {
    holding.held = true;
    holding.holderName = appName;
    return Promise.resolve(createHold(holding));
  }

  return new Promise<ContainerHold>((resolve, reject) => {
    let waitingDiagnosisTimer: ReturnType<typeof setTimeout> | undefined;
    /* v8 ignore start -- dev-only slow-wait diagnostic timer */
    if (process.env.NODE_ENV === 'development') {
      const holderName = holding.holderName;
      waitingDiagnosisTimer = setTimeout(() => {
        warn(
          `app ${appName} is waiting for container held by ${holderName ?? 'another app'} — did you forget to unmount it?`,
        );
      }, WAITING_DIAGNOSIS_DELAY);
    }
    /* v8 ignore stop */

    const cancel = () => {
      holding.queue.delete(waiter);
      /* v8 ignore if -- dev-only timer cleanup */
      if (waitingDiagnosisTimer !== undefined) clearTimeout(waitingDiagnosisTimer);
      // non-null: cancel is only attached when signal is provided
      reject(toAbortError(signal!.reason));
    };
    const waiter: ContainerWaiter = {
      appName,
      grant: (hold) => {
        signal?.removeEventListener('abort', cancel);
        /* v8 ignore if -- dev-only timer cleanup */
        if (waitingDiagnosisTimer !== undefined) clearTimeout(waitingDiagnosisTimer);
        resolve(hold);
      },
    };
    holding.queue.add(waiter);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** Whether the container currently has a holder — a peek for pre-warm decisions, not a reservation. */
export function isContainerHeld(container: HTMLElement): boolean {
  return holdings.get(container)?.held ?? false;
}

function createHold(holding: ContainerHolding): ContainerHold {
  let released = false;
  return {
    get held() {
      return !released;
    },
    release() {
      if (released) return;
      released = true;

      const next = holding.queue.values().next().value;
      if (next) {
        holding.queue.delete(next);
        holding.holderName = next.appName;
        next.grant(createHold(holding));
      } else {
        holding.held = false;
        holding.holderName = undefined;
      }
    },
  };
}
