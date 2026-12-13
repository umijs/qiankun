/**
 * @author Kuitos
 * @since 2019-04-11
 */

import { QiankunError } from '@qiankunjs/shared';
import {
  disposeStandardSandbox,
  patchStandardSandbox,
  pauseStandardSandbox,
  reattachDynamicStylesheets,
  resumeStandardSandbox,
} from './dynamicAppend';
import patchHistoryListener, {
  disposeHistoryListener,
  pauseHistoryListener,
  resumeHistoryListener,
} from './historyListener';
import { bootstrapInterval, disposeInterval, mountInterval, pauseInterval, resumeInterval } from './interval';
import { type IsolationPlugin } from './types';
import {
  bootstrapWindowListener,
  disposeWindowListener,
  mountWindowListener,
  pauseWindowListener,
  resumeWindowListener,
} from './windowListener';

const intervalPlugin: IsolationPlugin = {
  name: 'interval',
  bootstrap: ({ compartment }) => bootstrapInterval(compartment),
  mount: ({ compartment }) => mountInterval(compartment),
  pause: ({ compartment }) => pauseInterval(compartment),
  resume: ({ compartment }) => resumeInterval(compartment),
  dispose: ({ compartment }) => disposeInterval(compartment),
};

const windowListenerPlugin: IsolationPlugin = {
  name: 'windowListener',
  bootstrap: ({ compartment }) => bootstrapWindowListener(compartment),
  mount: ({ compartment }) => mountWindowListener(compartment),
  pause: ({ compartment }) => pauseWindowListener(compartment),
  resume: ({ compartment }) => resumeWindowListener(compartment),
  dispose: ({ compartment }) => disposeWindowListener(compartment),
};

const historyListenerPlugin: IsolationPlugin = {
  name: 'historyListener',
  mount: ({ compartment }) => patchHistoryListener(compartment),
  pause: ({ compartment }) => pauseHistoryListener(compartment),
  resume: ({ compartment }) => resumeHistoryListener(compartment),
  dispose: ({ compartment }) => disposeHistoryListener(compartment),
};

const dynamicAppendPlugin: IsolationPlugin = {
  name: 'dynamicAppend',
  dispose: ({ compartment }) => disposeStandardSandbox(compartment),
  bootstrap: (context) => patchStandardSandbox(context, 'bootstrap'),
  pause: (context) => pauseStandardSandbox(context),
  resume: (context) => resumeStandardSandbox(context),
  mount: async (context) => {
    const container = context.getContainer();
    if (!container) {
      throw new QiankunError(`${context.appName} requires a container for DOM isolation`, 'container-required');
    }
    const free = patchStandardSandbox(context, 'mount');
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
