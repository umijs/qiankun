/**
 * @author Kuitos
 * @since 2019-04-11
 */

import { isFunction, noop } from 'lodash';
import { type IsolationPluginContext } from './types';

type PluginCompartment = IsolationPluginContext['compartment'];

interface HistoryPauseState {
  paused: boolean;
}

const historyPauseStates = new WeakMap<PluginCompartment, HistoryPauseState>();

declare global {
  interface Window {
    g_history?: {
      listen: (listener: typeof noop) => () => void;
    };
  }
}

export function pauseHistoryListener(compartment: PluginCompartment): void {
  const state = historyPauseStates.get(compartment);
  if (state) state.paused = true;
}

export function resumeHistoryListener(compartment: PluginCompartment): void {
  const state = historyPauseStates.get(compartment);
  if (state) state.paused = false;
}

export function disposeHistoryListener(compartment: PluginCompartment): void {
  historyPauseStates.delete(compartment);
}

export default function patch(compartment?: PluginCompartment) {
  // FIXME umi unmount feature request
  let rawHistoryListen = (_: unknown) => noop;
  const historyListeners: Array<typeof noop> = [];
  const historyUnListens: Array<typeof noop> = [];
  const pauseState: HistoryPauseState = { paused: false };
  if (compartment) historyPauseStates.set(compartment, pauseState);

  if (window.g_history && isFunction(window.g_history.listen)) {
    rawHistoryListen = window.g_history.listen.bind(window.g_history) as typeof rawHistoryListen;

    window.g_history.listen = (listener: typeof noop) => {
      historyListeners.push(listener);

      const wrappedListener: typeof noop = (...args: unknown[]) => {
        if (pauseState.paused) return;
        return (listener as (...cbArgs: unknown[]) => unknown)(...args);
      };

      const unListen = rawHistoryListen(wrappedListener);
      historyUnListens.push(unListen);

      return () => {
        unListen();
        const unListenIdx = historyUnListens.indexOf(unListen);
        if (unListenIdx >= 0) historyUnListens.splice(unListenIdx, 1);
        const listenerIdx = historyListeners.indexOf(listener);
        if (listenerIdx >= 0) historyListeners.splice(listenerIdx, 1);
      };
    };
  }

  return function free() {
    pauseState.paused = false;
    let rebuild = () => Promise.resolve();

    /*
     还存在余量 listener 表明未被卸载，存在两种情况
     1. 应用在 unmount 时未正确卸载 listener
     2. listener 是应用 mount 之前绑定的，
     第二种情况下应用在下次 mount 之前需重新绑定该 listener
     */
    if (historyListeners.length) {
      rebuild = async () => {
        // 必须使用 window.g_history.listen 的方式重新绑定 listener，从而能保证 rebuild 这部分也能被捕获到，否则在应用卸载后无法正确的移除这部分副作用
        historyListeners.forEach((listener) => window.g_history?.listen(listener));
      };
    }

    // 卸载余下的 listener
    historyUnListens.forEach((unListen) => unListen());

    // restore
    if (window.g_history && isFunction(window.g_history.listen)) {
      window.g_history.listen = rawHistoryListen;
    }

    return rebuild;
  };
}
