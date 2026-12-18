/**
 * @author Kuitos
 * @since 2019-04-11
 */

import { isFunction, type noop } from 'lodash';

declare global {
  interface Window {
    g_history?: {
      listen: (listener: typeof noop) => () => void;
    };
  }
}

type HistoryListen = (listener: typeof noop) => () => void;
type HistoryListenerEntry = {
  listener: typeof noop;
  unListen: () => void;
};

type SharedHistoryState = {
  history: NonNullable<Window['g_history']>;
  rawListen: HistoryListen;
  wrappedListen: HistoryListen;
  activeTrackers: Array<Set<HistoryListenerEntry>>;
};

let sharedHistoryState: SharedHistoryState | undefined;

function acquireHistoryTracker(entries: Set<HistoryListenerEntry>): (() => void) | undefined {
  const history = window.g_history;
  if (!history || !isFunction(history.listen)) return undefined;

  if (!sharedHistoryState || sharedHistoryState.history !== history) {
    const rawListen = history.listen;
    const activeTrackers: Array<Set<HistoryListenerEntry>> = [];
    const wrappedListen: HistoryListen = (listener: typeof noop) => {
      const unListen = rawListen.call(history, listener);
      const currentTracker = activeTrackers.at(-1);
      if (!currentTracker) return unListen;

      const entry: HistoryListenerEntry = { listener, unListen };
      currentTracker.add(entry);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        currentTracker.delete(entry);
        unListen();
      };
    };

    history.listen = wrappedListen;
    sharedHistoryState = { history, rawListen, wrappedListen, activeTrackers };
  }

  const state = sharedHistoryState;
  state.activeTrackers.push(entries);

  return () => {
    const idx = state.activeTrackers.indexOf(entries);
    if (idx > -1) {
      state.activeTrackers.splice(idx, 1);
    }
    if (state.activeTrackers.length === 0) {
      if (state.history.listen === state.wrappedListen) {
        state.history.listen = state.rawListen;
      }
      if (sharedHistoryState === state) {
        sharedHistoryState = undefined;
      }
    }
  };
}

export default function patch() {
  // FIXME umi unmount feature request
  const entries = new Set<HistoryListenerEntry>();
  const releaseTracker = acquireHistoryTracker(entries);

  return function free() {
    // Detach any remaining listeners registered during this mount without compounding them across remounts.
    for (const entry of entries) {
      entry.unListen();
    }
    entries.clear();
    releaseTracker?.();

    return () => Promise.resolve();
  };
}
