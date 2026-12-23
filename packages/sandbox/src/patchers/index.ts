/**
 * @author Kuitos
 * @since 2019-04-11
 */

import { QiankunError } from '@qiankunjs/shared';
import { disposeStandardSandbox, patchStandardSandbox, reattachDynamicStylesheets } from './dynamicAppend';
import patchHistoryListener from './historyListener';
import { createTimerController, type TimerController } from './interval';
import type { IsolationPlugin } from './types';
import { createWindowListenerController, type WindowListenerController } from './windowListener';

const timerControllers = new WeakMap<object, TimerController>();
const windowListenerControllers = new WeakMap<object, WindowListenerController>();

function ensureTimerController(compartment: { globalThis: WindowProxy }): TimerController {
  let controller = timerControllers.get(compartment);
  if (!controller) {
    controller = createTimerController(compartment.globalThis);
    timerControllers.set(compartment, controller);
  }
  return controller;
}

function ensureWindowListenerController(compartment: { globalThis: WindowProxy }): WindowListenerController {
  let controller = windowListenerControllers.get(compartment);
  if (!controller) {
    controller = createWindowListenerController(compartment.globalThis);
    windowListenerControllers.set(compartment, controller);
  }
  return controller;
}

const intervalPlugin: IsolationPlugin = {
  name: 'interval',
  bootstrap: ({ compartment }) => {
    const controller = ensureTimerController(compartment);
    controller.activate();
    return () => {
      controller.flush();
      return () => {
        controller.activate();
        return Promise.resolve();
      };
    };
  },
  mount: ({ compartment }) => {
    const controller = ensureTimerController(compartment);
    controller.activate();
    return () => {
      controller.flush();
      return () => Promise.resolve();
    };
  },
  dispose: ({ compartment }) => {
    const controller = timerControllers.get(compartment);
    timerControllers.delete(compartment);
    controller?.dispose();
  },
};

const windowListenerPlugin: IsolationPlugin = {
  name: 'windowListener',
  bootstrap: ({ compartment }) => {
    const controller = ensureWindowListenerController(compartment);
    controller.activate();
    return () => {
      controller.flush();
      return () => {
        controller.activate();
        return Promise.resolve();
      };
    };
  },
  mount: ({ compartment }) => {
    const controller = ensureWindowListenerController(compartment);
    controller.activate();
    return () => {
      controller.flush();
      return () => Promise.resolve();
    };
  },
  dispose: ({ compartment }) => {
    const controller = windowListenerControllers.get(compartment);
    windowListenerControllers.delete(compartment);
    controller?.dispose();
  },
};

const historyListenerPlugin: IsolationPlugin = {
  name: 'historyListener',
  mount: () => patchHistoryListener(),
};

const dynamicAppendPlugin: IsolationPlugin = {
  name: 'dynamicAppend',
  dispose: ({ compartment }) => disposeStandardSandbox(compartment),
  bootstrap: (context) => patchStandardSandbox(context),
  mount: async (context) => {
    const container = context.getContainer();
    if (!container) {
      throw new QiankunError(`${context.appName} requires a container for DOM isolation`, 'container-required');
    }
    const free = patchStandardSandbox(context);
    try {
      await reattachDynamicStylesheets(context.compartment, container);
    } catch (error) {
      // The patch above is already live but its Free has not been handed to the
      // container yet — undo it here, otherwise a reattach failure would strand
      // the shared DOM-prototype/CSSOM patches for the rest of the page lifetime.
      free();
      throw error;
    }
    return free;
  },
};

const baseIsolationPlugins = [intervalPlugin, windowListenerPlugin, historyListenerPlugin] as const;

/**
 * Built-in plugins retain the historical patch order. User plugins are appended by the container.
 * DOM isolation appends dynamicAppend to the JavaScript-only base plugins.
 */
export const defaultIsolationPlugins: IsolationPlugin[] = [...baseIsolationPlugins, dynamicAppendPlugin];

export function getDefaultIsolationPlugins(includeDomIsolation: boolean): readonly IsolationPlugin[] {
  return includeDomIsolation ? defaultIsolationPlugins : baseIsolationPlugins;
}

export type { Free, IsolationPlugin, IsolationPluginConfig, IsolationPluginContext, Patch, Rebuild } from './types';
