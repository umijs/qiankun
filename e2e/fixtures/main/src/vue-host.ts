import { createApp, defineComponent, h, onMounted, ref, Suspense } from 'vue';
import { MicroApp, MicroAppLink } from '@qiankunjs/vue';
import { start } from 'qiankun';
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
};

const PendingAsyncSibling = defineComponent({
  async setup() {
    await new Promise<void>(() => undefined);
    return () => h('span', 'never');
  },
});

const VueLinksHost = defineComponent({
  setup() {
    const showLinks = ref(true);
    const showSuspenseLink = ref(true);
    const clicked = ref(0);
    return () =>
      h('main', [
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'toggle-links',
            onClick: () => {
              showLinks.value = !showLinks.value;
            },
          },
          'Toggle Links',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'toggle-suspense-link',
            onClick: () => {
              showSuspenseLink.value = !showSuspenseLink.value;
            },
          },
          'Toggle Suspense Link',
        ),
        h('span', { 'data-testid': 'click-count' }, String(clicked.value)),
        showSuspenseLink.value
          ? h(Suspense, null, {
              default: () =>
                h('div', [
                  h(MicroAppLink, { to: '/vue-host.html?mode=links&tab=suspense' }, { default: () => 'Pending Link' }),
                  h(PendingAsyncSibling),
                ]),
              fallback: () => h('div', { 'data-testid': 'suspense-fallback' }, 'suspense-loading'),
            })
          : null,
        showLinks.value
          ? h('nav', [
              h(
                MicroAppLink,
                {
                  to: '/vue-host.html?mode=links&tab=a',
                  className: 'nav-item',
                  activeClassName: 'is-active',
                  'data-testid': 'link-a',
                  onClick: () => {
                    clicked.value += 1;
                  },
                },
                { default: () => 'Tab A' },
              ),
              h(
                MicroAppLink,
                {
                  to: '/vue-host.html?mode=links&tab=b',
                  replace: true,
                  activeClassName: 'is-active',
                  'data-testid': 'link-b-replace',
                },
                { default: () => 'Tab B Replace' },
              ),
              h(MicroAppLink, {
                to: '/vue-host.html?mode=links&tab=empty',
                'data-testid': 'link-empty-slot',
              }),
            ])
          : null,
      ]);
  },
});

const VueHost = defineComponent({
  setup() {
    const visible = ref(true);
    const bareAutoCapture = ref(true);
    const activeKey = ref<keyof typeof APPS>('binding-a');
    if (mode === 'immediate-unmount') {
      onMounted(() => {
        void Promise.resolve().then(() => {
          activeKey.value = 'binding-b';
        });
      });
    }
    const label = ref('initial');
    let gate = isGated ? createGate() : null;

    const mountGate = isGated
      ? () => {
          if (!gate) gate = createGate();
          return gate.promise;
        }
      : undefined;

    return () => {
      if (mode === 'links') {
        return h(VueLinksHost);
      }

      const active = APPS[activeKey.value];
      const baseAppProps = {
        appLabel: active.appLabel,
        label: label.value,
        mountGate,
        unmountGate: aUnmountGateFn,
        bMountGate: bMountGateFn,
        bUnmountGate: bUnmountGateFn,
        onUpdate: onUpdateFn,
        onEvent: onEventFn,
      };

      const renderMicroApp = () => {
        if (!visible.value) return null;
        if (mode === 'bad-settings') {
          const badSettings = {} as Record<string, unknown>;
          Object.defineProperty(badSettings, 'boom', {
            enumerable: true,
            get() {
              throw new Error('vue bad settings');
            },
          });
          return h(MicroApp, {
            name: active.name,
            entry: active.entry,
            settings: badSettings,
            wrapperClassName: 'custom-wrapper',
            autoCaptureError: true,
          });
        }
        if (mode === 'defaults') {
          return h(MicroApp, {
            name: active.name,
            entry: active.entry,
            wrapperClassName: 'custom-wrapper',
            autoSetLoading: true,
            autoCaptureError: true,
            appProps: baseAppProps,
          });
        }
        if (mode === 'bare') {
          return h(MicroApp, {
            name: active.name,
            entry: active.entry,
            appProps: baseAppProps,
          });
        }
        if (mode === 'bare-error') {
          return h('div', [
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'disable-auto-capture',
                onClick: () => {
                  bareAutoCapture.value = false;
                },
              },
              'Disable auto capture',
            ),
            h(MicroApp, {
              name: 'vue-bare-error',
              entry: `${SUB_APP_ENTRIES['sub-classic']}/nonexistent-vue-bare-error.html`,
              autoSetLoading: true,
              autoCaptureError: bareAutoCapture.value,
              appProps: baseAppProps,
            }),
          ]);
        }
        if (mode === 'missing') {
          return h(MicroApp, { name: '', entry: '' });
        }
        if (mode === 'kebab') {
          return h(
            MicroApp,
            {
              name: active.name,
              entry: active.entry,
              appProps: baseAppProps,
            },
            {
              'error-boundary': ({ error }: { error: Error | undefined }) =>
                error ? h('div', { 'data-testid': 'host-kebab-error' }, `Kebab: ${error.message}`) : null,
            },
          );
        }
        return h(
          MicroApp,
          {
            name: active.name,
            entry: active.entry,
            className: 'host-app-container',
            appProps: baseAppProps,
          },
          {
            loader: ({ loading }: { loading: boolean }) =>
              loading
                ? h(
                    'div',
                    {
                      'data-testid': 'host-loader',
                      style: {
                        position: 'absolute',
                        inset: 0,
                        background: 'rgba(255, 255, 255, 0.9)',
                      },
                    },
                    'Loading micro-app...',
                  )
                : null,
            errorBoundary: ({ error }: { error: Error | undefined }) =>
              error
                ? h(
                    'div',
                    {
                      'data-testid': 'host-error',
                      style: {
                        position: 'absolute',
                        inset: 0,
                        background: 'rgba(255, 230, 230, 0.95)',
                      },
                    },
                    `Error: ${error.message}`,
                  )
                : null,
          },
        );
      };

      return h('main', [
        h('div', { style: { marginBottom: '12px' } }, [
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'toggle-app',
              onClick: () => {
                visible.value = !visible.value;
              },
            },
            visible.value ? 'Unmount app' : 'Mount app',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'update-label',
              onClick: () => {
                label.value = label.value === 'initial' ? 'vue-updated' : 'initial';
              },
            },
            'Update label',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'switch-b',
              onClick: () => {
                activeKey.value = 'binding-b';
              },
            },
            'Switch B',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'switch-a',
              onClick: () => {
                activeKey.value = 'binding-a';
              },
            },
            'Switch A',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'switch-empty',
              onClick: () => {
                activeKey.value = 'empty';
              },
            },
            'Switch Empty',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'resolve-mount',
              onClick: () => gate?.resolve(),
            },
            'Resolve mount',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'reject-mount',
              onClick: () => gate?.reject(new Error('mount failed')),
            },
            'Reject mount',
          ),
        ]),
        renderMicroApp(),
      ]);
    };
  },
});

createApp(VueHost).mount('#vue-root');
