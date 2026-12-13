/**
 * @author Kuitos
 * @since 2019-04-11
 */
import { nativeGlobal } from '../consts';
import { createEventListenerLedger, type EventListenerLedger } from './eventListenerLedger';
import { type Free, type IsolationPluginContext } from './types';

type PluginCompartment = IsolationPluginContext['compartment'];

const rawAddEventListener = nativeGlobal.addEventListener.bind(nativeGlobal);
const rawRemoveEventListener = nativeGlobal.removeEventListener.bind(nativeGlobal);

const windowListenerLedgers = new WeakMap<PluginCompartment, EventListenerLedger>();
const noopRebuild = () => Promise.resolve();
const desc = (value: unknown): PropertyDescriptor => ({ value, writable: true, enumerable: true, configurable: true });

function ensureWindowListenerLedger(compartment: PluginCompartment): EventListenerLedger {
  let ledger = windowListenerLedgers.get(compartment);
  if (ledger) return ledger;

  ledger = createEventListenerLedger({
    addEventListener: rawAddEventListener,
    removeEventListener: rawRemoveEventListener,
  });
  windowListenerLedgers.set(compartment, ledger);

  // Install stable forwarders through Compartment's unshadowable global path so both ESM
  // top-level destructuring and classic scripts bind to the forwarders, and Membrane reads
  // stay on the directGlobalKeys fast path.
  compartment.defineUnshadowableGlobals({
    addEventListener: desc(ledger.addEventListener),
    removeEventListener: desc(ledger.removeEventListener),
  });

  return ledger;
}

export function bootstrapWindowListener(compartment: PluginCompartment): Free {
  const ledger = ensureWindowListenerLedger(compartment);
  return () => {
    ledger.detachBootstrap();
    return async () => {
      ledger.reattachBootstrap();
    };
  };
}

export function mountWindowListener(compartment: PluginCompartment): Free {
  const freeMount = ensureWindowListenerLedger(compartment).enterMount();
  return () => {
    freeMount();
    return noopRebuild;
  };
}

export function pauseWindowListener(compartment: PluginCompartment): void {
  windowListenerLedgers.get(compartment)?.pause();
}

export function resumeWindowListener(compartment: PluginCompartment): void {
  windowListenerLedgers.get(compartment)?.resume();
}

export function disposeWindowListener(compartment: PluginCompartment): void {
  const ledger = windowListenerLedgers.get(compartment);
  if (!ledger) return;
  windowListenerLedgers.delete(compartment);
  ledger.dispose();
}
