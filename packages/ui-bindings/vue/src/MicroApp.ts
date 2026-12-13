import type { PropType } from 'vue-demi';
import {
  computed,
  defineComponent,
  h,
  onMounted,
  ref,
  onBeforeUnmount,
  shallowRef,
  toRefs,
  watch,
  isVue2,
} from 'vue-demi';
import type { AppConfiguration, LifeCycles } from 'qiankun';
import type { KeepAlivePool, MicroAppType } from '@qiankunjs/ui-shared';
import {
  defaultKeepAlivePool,
  evictMicroApp,
  mountMicroApp,
  omitSharedProps,
  pauseMicroApp,
  resumeMicroApp,
  unmountMicroApp,
  updateMicroApp,
} from '@qiankunjs/ui-shared';

import MicroAppLoader from './MicroAppLoader';
import ErrorBoundary from './ErrorBoundary';

export const MicroApp = defineComponent({
  name: 'MicroApp',
  props: {
    name: {
      type: String,
      required: true,
    },
    entry: {
      type: String,
      required: true,
    },
    settings: {
      type: Object as PropType<AppConfiguration>,
      default: () => ({
        sandbox: true,
      }),
    },
    lifeCycles: {
      type: Object as PropType<LifeCycles<Record<string, unknown>>>,
    },
    autoSetLoading: {
      type: Boolean,
      default: false,
    },
    autoCaptureError: {
      type: Boolean,
      default: false,
    },
    wrapperClassName: {
      type: String,
      default: undefined,
    },
    className: {
      type: String,
      default: undefined,
    },
    appProps: {
      type: Object,
      default: undefined,
    },
    keepAlive: {
      type: Boolean,
      default: false,
    },
    active: {
      type: Boolean,
      default: true,
    },
    keepAliveMax: {
      type: Number,
      default: undefined,
    },
    keepAlivePool: {
      type: Object as PropType<KeepAlivePool>,
      default: undefined,
    },
  },
  setup(props, { slots }) {
    const originProps = props;
    const {
      name,
      wrapperClassName,
      className,
      appProps,
      autoCaptureError,
      keepAlive,
      active,
      keepAliveMax,
      keepAlivePool,
    } = toRefs(originProps);

    const loading = ref(false);
    const error = ref<Error>();

    const containerRef = ref<HTMLDivElement | null>(null);
    const microAppRef = shallowRef<MicroAppType>();

    // `#error-boundary` is what the docs have always shown, but Vue does not normalize slot names
    // the way it normalizes props — both spellings must be accepted or the documented slot silently
    // renders nothing.
    const errorBoundarySlot = () => slots.errorBoundary ?? slots['error-boundary'];

    const isNeedShowError = computed(() => {
      return errorBoundarySlot() || autoCaptureError.value;
    });

    // 配置了 errorBoundary 才改 error 状态，否则直接往上抛异常
    const setComponentError = (err: Error | undefined) => {
      if (isNeedShowError.value) {
        error.value = err;
        // error log 出来，不要吞
        if (err) {
          console.error(err);
        }
      } else if (err) {
        throw err;
      }
    };

    const rootRef = ref(null);

    /**
     * Mounts, pauses, resumes, evictions, and unmounts are serialized through one chain.
     * `mountMicroApp` resolves a tick after the app is handed over, so a second `name` change
     * arriving before the first settles would otherwise see no previous app to wait for and race
     * two apps into the same container — which is exactly what a `<router-view>` does when the
     * user clicks twice.
     */
    let lifecycle: Promise<MicroAppType | undefined> = Promise.resolve(undefined);
    let componentUnmounted = false;
    let pendingPropsUpdate = false;
    let currentPool: KeepAlivePool = keepAlivePool.value ?? defaultKeepAlivePool;
    let currentToken = Symbol(`micro-app:${name.value}`);

    const getComponentProps = () => ({
      ...originProps,
      ...appProps.value,
    });

    const getMicroAppProps = () => ({
      ...omitSharedProps(originProps),
      ...appProps.value,
    });

    const scheduleEvict = (token: symbol) => {
      if (componentUnmounted || currentToken !== token) return;
      const evicting = lifecycle.then(async (microApp) => {
        if (!microApp || microApp._unmounting || !microApp._paused) return microApp;
        await evictMicroApp(microApp);
        if (microAppRef.value === microApp) microAppRef.value = undefined;
        return undefined;
      });
      lifecycle = evicting.catch(() => undefined);
      return evicting.then(() => undefined);
    };

    const registerInPool = (token: symbol, isActive: boolean, max?: number) => {
      if (componentUnmounted || currentToken !== token) return;
      const targetPool = keepAlivePool.value ?? defaultKeepAlivePool;
      if (currentPool !== targetPool) {
        currentPool.unregister(token);
        currentPool = targetPool;
      }
      currentPool.register(token, { active: isActive, evict: () => scheduleEvict(token) });
      if (isActive) {
        currentPool.markActive(token, max);
      } else {
        currentPool.markPaused(token, max);
      }
    };

    const mountIntoContainer = async (componentProps: ReturnType<typeof getComponentProps>, token: symbol) => {
      const container = containerRef.value;
      if (!container) return undefined;
      const app = await mountMicroApp({
        container,
        componentProps,
        setLoading: (l) => {
          loading.value = l;
        },
        setError: (err?: Error) => {
          setComponentError(err);
        },
      });
      microAppRef.value = app;
      if (app && componentProps.keepAlive) {
        registerInPool(token, true, componentProps.keepAliveMax);
      }
      return app;
    };

    const unmount = () => {
      currentPool.unregister(currentToken);
      // An app already held is asked to unmount right away instead of at its turn in the chain, so
      // a new element loading right after finds the request on record and can take the instance.
      const held = microAppRef.value;
      const requested = held && !held._unmounting ? unmountMicroApp(held) : undefined;
      const unmounting = lifecycle.then(async (microApp) => {
        await (requested ?? (microApp && unmountMicroApp(microApp)));

        microAppRef.value = undefined;
        return undefined;
      });

      unmounting.catch((err: Error) => {
        setComponentError(err);
        loading.value = false;
      });

      // the chain continues on the caught variant: unmounting an app whose mount failed rejects,
      // and that must not swallow the next app's mount
      lifecycle = unmounting.catch(() => undefined);
      return lifecycle;
    };

    onMounted(() => {
      // watch name 变更切换子应用
      watch(
        name,
        () => {
          // props 必须在此刻快照：挂载被排到卸载之后执行，那时读 originProps 拿到的已经是更之后的
          // 一次切换，于是最后那个应用会被反复挂载又拆掉
          const componentProps = getComponentProps();
          const prevToken = currentToken;
          currentPool.unregister(prevToken);
          const nextToken = Symbol(`micro-app:${componentProps.name}`);
          currentToken = nextToken;
          currentPool = componentProps.keepAlivePool ?? defaultKeepAlivePool;
          pendingPropsUpdate = false;

          if (componentProps.keepAlive && !componentProps.active) {
            loading.value = false;
            void unmount();
            return;
          }

          // 销毁上一个子应用，再初始化下一个
          const mounting = unmount().then(() => mountIntoContainer(componentProps, nextToken));

          lifecycle = mounting.catch(() => undefined);
          mounting.catch((err: Error) => {
            setComponentError(err);
            loading.value = false;
          });
        },
        {
          immediate: true,
        },
      );

      watch([keepAlive, active, keepAliveMax, keepAlivePool], () => {
        const token = currentToken;
        const isKeepAlive = keepAlive.value;
        const isActive = active.value;
        const max = keepAliveMax.value;
        const componentProps = getComponentProps();

        let survived: MicroAppType | undefined;
        const step = lifecycle.then(async (prevMicroApp): Promise<MicroAppType | undefined> => {
          const current = prevMicroApp && !prevMicroApp._unmounting ? prevMicroApp : undefined;
          survived = current;
          if (currentToken !== token || componentUnmounted) return prevMicroApp;

          if (isKeepAlive) {
            if (!isActive) {
              if (!current) {
                loading.value = false;
                return undefined;
              }
              await pauseMicroApp(current);
              registerInPool(token, false, max);
              return current;
            }

            if (current) {
              if (current._paused) {
                await resumeMicroApp(current);
                if (pendingPropsUpdate) {
                  pendingPropsUpdate = false;
                  updateMicroApp({
                    name: name.value,
                    microApp: current,
                    setLoading: (l) => {
                      loading.value = l;
                    },
                    microAppProps: getMicroAppProps(),
                  });
                }
              }
              registerInPool(token, true, max);
              return current;
            }

            return mountIntoContainer(componentProps, token);
          }

          currentPool.unregister(token);
          if (current) {
            if (current._paused) {
              if (isActive) {
                await resumeMicroApp(current);
                if (pendingPropsUpdate) {
                  pendingPropsUpdate = false;
                  updateMicroApp({
                    name: name.value,
                    microApp: current,
                    setLoading: (l) => {
                      loading.value = l;
                    },
                    microAppProps: getMicroAppProps(),
                  });
                }
                return current;
              }
              await unmountMicroApp(current);
              if (microAppRef.value === current) microAppRef.value = undefined;
              survived = undefined;
              return undefined;
            }
            return current;
          }

          return mountIntoContainer(componentProps, token);
        });

        // Keep a still-mounted instance in the chain if pause/resume rejects, so a failed hook
        // never orphans the live app or triggers duplicate mounts on the next toggle.
        lifecycle = step.catch(() => survived);
        step.catch((err: Error) => {
          setComponentError(err);
          loading.value = false;
        });
      });

      watch(
        appProps,
        () => {
          if ((keepAlive.value && !active.value) || microAppRef.value?._paused) {
            pendingPropsUpdate = true;
            return;
          }
          updateMicroApp({
            name: name.value,
            microApp: microAppRef.value,
            setLoading: (l) => {
              loading.value = l;
            },
            microAppProps: getMicroAppProps(),
          });
        },
        {
          deep: true,
        },
      );
    });

    onBeforeUnmount(() => {
      componentUnmounted = true;
      void unmount();
    });

    const microAppWrapperClassName = computed(() =>
      wrapperClassName.value ? `${wrapperClassName.value} qiankun-micro-app-wrapper` : 'qiankun-micro-app-wrapper',
    );

    const microAppClassName = computed(() => {
      return className.value ? `${className.value} qiankun-micro-app-container` : 'qiankun-micro-app-container';
    });

    return {
      loading,
      error,
      containerRef,
      microAppRef,
      microAppWrapperClassName,
      microAppClassName,
      rootRef,
      microApp: microAppRef,
    };
  },

  render() {
    const loaderSlot = this.$slots.loader;
    const errorBoundarySlot = this.$slots.errorBoundary ?? this.$slots['error-boundary'];
    const container = h('div', {
      class: this.microAppClassName,
      ref: 'containerRef',
    });

    // The container is rendered before the slots, so the loader and error slots paint above it
    // without needing a z-index.
    return this.autoSetLoading || this.autoCaptureError || loaderSlot || errorBoundarySlot
      ? h(
          'div',
          {
            class: this.microAppWrapperClassName,
          },
          [
            container,
            loaderSlot
              ? typeof loaderSlot === 'function'
                ? // slot props are an object, as the docs have always shown: `#loader="{ loading }"`
                  // destructures nothing out of a bare boolean
                  loaderSlot({ loading: this.loading })
                : loaderSlot
              : this.autoSetLoading &&
                h(MicroAppLoader, {
                  ...(isVue2
                    ? {
                        props: {
                          loading: this.loading,
                        },
                      }
                    : {
                        loading: this.loading,
                      }),
                }),
            this.error
              ? errorBoundarySlot
                ? typeof errorBoundarySlot === 'function'
                  ? errorBoundarySlot({ error: this.error })
                  : errorBoundarySlot
                : this.autoCaptureError &&
                  h(ErrorBoundary, {
                    ...(isVue2
                      ? {
                          props: {
                            error: this.error,
                          },
                        }
                      : {
                          error: this.error,
                        }),
                  })
              : null,
          ],
        )
      : container;
  },
});
