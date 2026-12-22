import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MicroApp, MicroAppLink } from '@qiankunjs/react';
import { start } from 'qiankun';
import {
  isMicroAppLinkActive,
  mountMicroApp,
  navigateMicroAppLink,
  unmountMicroApp,
  type MicroAppType,
} from '@qiankunjs/ui-shared';
import { SUB_APP_ENTRIES } from '../../../ports';

const params = new URLSearchParams(window.location.search);
const isGated = params.get('gated') === '1';
const mode = params.get('mode') ?? 'custom';

const APPS = {
  'binding-a': { name: 'sub-binding-a', entry: SUB_APP_ENTRIES['sub-binding-a'], appLabel: 'binding-a' },
  'binding-b': { name: 'sub-binding-b', entry: SUB_APP_ENTRIES['sub-binding-b'], appLabel: 'binding-b' },
  empty: { name: '', entry: '', appLabel: '' },
} as const;

function createGate() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let bMountDeferred: ReturnType<typeof createGate> | null = null;
let bMountEntered = false;
let bUnmountDeferred: ReturnType<typeof createGate> | null = null;
let bUnmountEntered = false;
let aUnmountError: Error | null = null;
let toggleUpdateLoading = false;
const events: string[] = [];

const bMountGateFn = (): Promise<void> => {
  if (!bMountDeferred) return Promise.resolve();
  bMountEntered = true;
  return bMountDeferred.promise;
};

const bUnmountGateFn = (): Promise<void> => {
  if (!bUnmountDeferred) return Promise.resolve();
  bUnmountEntered = true;
  return bUnmountDeferred.promise;
};

const aUnmountGateFn = (): Promise<void> => {
  if (!aUnmountError) return Promise.resolve();
  const err = aUnmountError;
  aUnmountError = null;
  return Promise.reject(err);
};

const onUpdateFn = (props: { setLoading?: (loading: boolean) => void }): void => {
  if (toggleUpdateLoading && props.setLoading) {
    props.setLoading(true);
    props.setLoading(false);
  }
};

const onEventFn = (event: string): void => {
  events.push(event);
};

declare global {
  interface Window {
    __HOST_GATES__?: {
      events: () => string[];
      clearEvents: () => void;
      armBMount: () => void;
      isBMountEntered: () => boolean;
      resolveBMount: () => void;
      armBUnmount: () => void;
      isBUnmountEntered: () => boolean;
      resolveBUnmount: () => void;
      armAUnmountError: (message: string) => void;
      enableUpdateSetLoading: () => void;
      startSingleSpa: () => void;
      checkLinkHelpers?: () => {
        emptyHref: boolean;
        invalidDest: boolean;
        invalidCurrent: boolean;
        defaultHrefActive: boolean;
      };
      checkInvalidAnchorNavigate?: () => boolean;
      checkUnmountedHelper?: (
        status: string,
        error: unknown,
        mountFailure?: unknown,
      ) => Promise<{ threw: boolean; message?: string }>;
      checkPrevUnmounting?: () => Promise<boolean>;
    };
  }
}

window.__HOST_GATES__ = {
  events: () => [...events],
  clearEvents: () => {
    events.length = 0;
  },
  armBMount: () => {
    bMountEntered = false;
    bMountDeferred = createGate();
  },
  isBMountEntered: () => bMountEntered,
  resolveBMount: () => {
    const gate = bMountDeferred;
    bMountDeferred = null;
    bMountEntered = false;
    gate?.resolve();
  },
  armBUnmount: () => {
    bUnmountEntered = false;
    bUnmountDeferred = createGate();
  },
  isBUnmountEntered: () => bUnmountEntered,
  resolveBUnmount: () => {
    const gate = bUnmountDeferred;
    bUnmountDeferred = null;
    bUnmountEntered = false;
    gate?.resolve();
  },
  armAUnmountError: (message: string) => {
    aUnmountError = new Error(message);
  },
  enableUpdateSetLoading: () => {
    toggleUpdateLoading = true;
  },
  startSingleSpa: () => {
    start();
  },
  checkLinkHelpers: () => ({
    emptyHref: isMicroAppLinkActive('/react-host.html', ''),
    invalidDest: isMicroAppLinkActive('http://[invalid', window.location.href),
    invalidCurrent: isMicroAppLinkActive('/react-host.html', 'not-a-valid-url'),
    defaultHrefActive: isMicroAppLinkActive('/react-host.html'),
  }),
  checkInvalidAnchorNavigate: () => {
    const anchor = document.createElement('a');
    let prevented = false;
    navigateMicroAppLink(
      {
        button: 0,
        metaKey: false,
        altKey: false,
        ctrlKey: false,
        shiftKey: false,
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true;
        },
      },
      anchor,
    );
    return prevented;
  },
  checkUnmountedHelper: async (status: string, error: unknown, mountFailure?: unknown) => {
    const fakeApp = {
      getStatus: () => status,
      mountPromise: mountFailure !== undefined ? Promise.reject(mountFailure) : Promise.resolve(null),
      unmount: () => Promise.reject(error),
    };
    fakeApp.mountPromise.catch(() => undefined);
    try {
      await unmountMicroApp(fakeApp as unknown as Parameters<typeof unmountMicroApp>[0]);
      return { threw: false };
    } catch (e) {
      return { threw: true, message: e instanceof Error ? e.message : String(e) };
    }
  },
  checkPrevUnmounting: async () => {
    let waited = false;
    const prev = {
      _unmounting: true,
      unmountPromise: Promise.resolve(null).then(() => {
        waited = true;
        return null;
      }),
    } as unknown as MicroAppType;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = await mountMicroApp({
      prevMicroApp: prev,
      container,
      componentProps: { name: 'sub-binding-a-prev', entry: SUB_APP_ENTRIES['sub-binding-a'] },
    });
    await app?.mountPromise;
    await app?.unmount();
    container.remove();
    return waited;
  },
};

function ReactLinksHost() {
  const [showLinks, setShowLinks] = useState(true);
  const [clicked, setClicked] = useState(0);
  const [preventNext, setPreventNext] = useState(false);

  return (
    <main>
      <button type="button" data-testid="toggle-links" onClick={() => setShowLinks((v) => !v)}>
        Toggle Links
      </button>
      <button type="button" data-testid="toggle-prevent" onClick={() => setPreventNext((v) => !v)}>
        Toggle Prevent
      </button>
      <span data-testid="click-count">{clicked}</span>
      {showLinks && (
        <nav>
          <MicroAppLink
            to="/react-host.html?mode=links&tab=a"
            className="nav-item"
            activeClassName="is-active"
            data-testid="link-a"
            onClick={(event) => {
              setClicked((c) => c + 1);
              if (preventNext) event.preventDefault();
            }}
          >
            Tab A
          </MicroAppLink>
          <MicroAppLink
            to="/react-host.html?mode=links&tab=b"
            replace
            activeClassName="is-active"
            data-testid="link-b-replace"
          >
            Tab B Replace
          </MicroAppLink>
          <MicroAppLink to="/react-host.html?mode=links&tab=bare" data-testid="link-bare">
            Bare Link
          </MicroAppLink>
          <MicroAppLink to="/react-host.html?mode=links&tab=self" target="_self" data-testid="link-self">
            Self Link
          </MicroAppLink>
          <MicroAppLink
            to="/react-host.html?mode=links&tab=blank"
            target="_blank"
            data-testid="link-blank"
            onClick={(e) => e.preventDefault()}
          >
            Blank Link
          </MicroAppLink>
          <MicroAppLink to="/react-host.html?mode=links&tab=dl" download data-testid="link-download">
            Download Link
          </MicroAppLink>
          <MicroAppLink to="https://example.com/external" data-testid="link-cross-origin">
            Cross Origin
          </MicroAppLink>
          <MicroAppLink to="mailto:test@example.com" data-testid="link-mailto">
            Mailto
          </MicroAppLink>
        </nav>
      )}
    </main>
  );
}

function ReactHost() {
  const [visible, setVisible] = useState(true);
  const [activeKey, setActiveKey] = useState<keyof typeof APPS>('binding-a');
  const [label, setLabel] = useState('initial');
  const gateRef = useRef(isGated ? createGate() : null);
  const microAppRef = useRef<MicroAppType | undefined>(undefined);

  if (mode === 'links') {
    return <ReactLinksHost />;
  }

  const badSettings = {} as Record<string, unknown>;
  Object.defineProperty(badSettings, 'boom', {
    enumerable: true,
    get() {
      throw new Error('bad settings');
    },
  });

  const active = APPS[activeKey];

  const mountGate = isGated
    ? () => {
        if (!gateRef.current) gateRef.current = createGate();
        return gateRef.current.promise;
      }
    : undefined;

  return (
    <main>
      <div style={{ marginBottom: '12px' }}>
        <button type="button" data-testid="toggle-app" onClick={() => setVisible((v) => !v)}>
          {visible ? 'Unmount app' : 'Mount app'}
        </button>
        <button
          type="button"
          data-testid="update-label"
          onClick={() => setLabel((prev) => (prev === 'initial' ? 'updated' : 'initial'))}
        >
          Update label
        </button>
        <button type="button" data-testid="switch-b" onClick={() => setActiveKey('binding-b')}>
          Switch B
        </button>
        <button type="button" data-testid="switch-a" onClick={() => setActiveKey('binding-a')}>
          Switch A
        </button>
        <button type="button" data-testid="switch-empty" onClick={() => setActiveKey('empty')}>
          Switch Empty
        </button>
        <button type="button" data-testid="resolve-mount" onClick={() => gateRef.current?.resolve()}>
          Resolve mount
        </button>
        <button
          type="button"
          data-testid="reject-mount"
          onClick={() => gateRef.current?.reject(new Error('mount failed'))}
        >
          Reject mount
        </button>
      </div>

      {visible && mode === 'defaults' && (
        <MicroApp
          ref={microAppRef}
          name={active.name}
          entry={active.entry}
          wrapperClassName="custom-wrapper"
          autoSetLoading
          autoCaptureError
          appLabel={active.appLabel}
          label={label}
          mountGate={mountGate}
          unmountGate={aUnmountGateFn}
          onUpdate={onUpdateFn}
          onEvent={onEventFn}
        />
      )}

      {visible && mode === 'bad-settings' && (
        <MicroApp
          name={active.name}
          entry={active.entry}
          settings={badSettings}
          autoCaptureError
          wrapperClassName="custom-wrapper"
        />
      )}

      {visible && mode === 'load-error' && (
        <MicroApp
          name="sub-missing"
          entry={SUB_APP_ENTRIES['sub-missing']}
          autoCaptureError
          wrapperClassName="custom-wrapper"
        />
      )}

      {visible && mode === 'bare' && (
        <MicroApp
          name={active.name}
          entry={active.entry}
          appLabel={active.appLabel}
          label={label}
          mountGate={mountGate}
          unmountGate={aUnmountGateFn}
          onEvent={onEventFn}
        />
      )}

      {visible && mode === 'missing' && <MicroApp name="" entry="" />}

      {visible && mode === 'custom' && (
        <MicroApp
          name={active.name}
          entry={active.entry}
          className="host-app-container"
          appLabel={active.appLabel}
          label={label}
          mountGate={mountGate}
          unmountGate={aUnmountGateFn}
          bMountGate={bMountGateFn}
          bUnmountGate={bUnmountGateFn}
          onUpdate={onUpdateFn}
          onEvent={onEventFn}
          loader={(isLoading) =>
            isLoading ? (
              <div
                data-testid="host-loader"
                style={{
                  position: 'absolute',
                  inset: 0,
                  background: 'rgba(255, 255, 255, 0.9)',
                }}
              >
                Loading micro-app...
              </div>
            ) : null
          }
          errorBoundary={(error) => (
            <div
              data-testid="host-error"
              style={{
                position: 'absolute',
                inset: 0,
                background: 'rgba(255, 230, 230, 0.95)',
              }}
            >
              Error: {error.message}
            </div>
          )}
        />
      )}
    </main>
  );
}

const root = createRoot(document.getElementById('react-root')!);
root.render(<ReactHost />);
