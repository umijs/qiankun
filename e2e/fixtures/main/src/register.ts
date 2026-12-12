import { registerMicroApps, start, unloadApplication } from 'qiankun';
import { SUB_APP_ENTRIES } from '../../../ports';

const container = document.getElementById('register-root')!;

// hash-based activeRule keeps the static server free of SPA fallback concerns
registerMicroApps([
  {
    name: 'sub-classic',
    entry: SUB_APP_ENTRIES['sub-classic'],
    container,
    activeRule: (location) => !!location.hash?.startsWith('#/classic'),
  },
  {
    name: 'sub-esm',
    entry: SUB_APP_ENTRIES['sub-esm'],
    container,
    activeRule: (location) => !!location.hash?.startsWith('#/esm'),
  },
  {
    name: 'sub-classic-multiscript',
    entry: SUB_APP_ENTRIES['sub-classic-multiscript'],
    container,
    activeRule: (location) => !!location.hash?.startsWith('#/multiscript'),
  },
  {
    name: 'sub-bootstrap-fail',
    entry: `${SUB_APP_ENTRIES['sub-misbehaving']}?fail=bootstrap`,
    container,
    activeRule: (location) => !!location.hash?.startsWith('#/bootstrap-fail'),
  },
]);

start();

declare global {
  interface Window {
    __ROUTE_E2E__: {
      unload: typeof unloadApplication;
      liveCompartments: () => number;
      containerHasPatchedAppend: () => boolean;
      dynamicAppendRefCount: () => number;
    };
  }
}

window.__ROUTE_E2E__ = {
  unload: unloadApplication,
  liveCompartments: () => Object.keys(window).filter((key) => key.startsWith('__compartment_globalThis__')).length,
  containerHasPatchedAppend: () => Object.prototype.hasOwnProperty.call(container, 'appendChild'),
  dynamicAppendRefCount: () => {
    const state = Reflect.get(window, Symbol.for('qiankun.dynamicAppend.sharedState')) as
      { domPrototypePatch?: { refCount: number } } | undefined;
    return state?.domPrototypePatch?.refCount ?? 0;
  },
};
