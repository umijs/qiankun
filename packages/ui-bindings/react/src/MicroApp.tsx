import { isEqual, noop } from 'lodash';
import {
  type KeepAlivePool,
  type SharedProps,
  type MicroAppType,
  type SharedSlots,
  defaultKeepAlivePool,
  evictMicroApp,
  pauseMicroApp,
  resumeMicroApp,
  unmountMicroApp,
  mountMicroApp,
  updateMicroApp,
  omitSharedProps,
} from '@qiankunjs/ui-shared';
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import ErrorBoundary from './ErrorBoundary';
import MicroAppLoader from './MicroAppLoader';

export type Props = SharedProps & SharedSlots<React.ReactNode> & Record<string, unknown>;

interface NameGenerationState {
  token: symbol;
  pool: KeepAlivePool;
  loaded?: MicroAppType;
  cancelled: boolean;
}

function useDeepCompare<T>(value: T): T {
  const ref = useRef<T>(value);
  if (!isEqual(value, ref.current)) {
    ref.current = value;
  }

  return ref.current;
}

/**
 * `Props` carries a string index signature so hosts can forward arbitrary props to the micro
 * app. React's `PropsWithoutRef` then `Omit`s `ref` from it, and omitting anything from a type
 * with an index signature collapses every named field into that signature — leaving callers
 * with no checking and no inference on `name`, `entry`, `loader`, … So the public type of the
 * component is spelled out here rather than inferred from `forwardRef`.
 */
export const MicroApp: React.ForwardRefExoticComponent<Props & React.RefAttributes<MicroAppType | undefined>> =
  forwardRef<MicroAppType | undefined, Props>((forwardedProps, componentRef) => {
    // the render function's props are collapsed by the same `PropsWithoutRef` mapped type
    const componentProps = forwardedProps as Props;
    const {
      name,
      autoSetLoading,
      autoCaptureError,
      wrapperClassName,
      className,
      loader,
      errorBoundary,
      keepAlive = false,
      active = true,
      keepAliveMax,
      keepAlivePool,
    } = componentProps;

    const pool = keepAlivePool ?? defaultKeepAlivePool;
    const [loading, setLoading] = useState(!keepAlive || active);
    const [error, setError] = useState<Error>();
    const containerRef = useRef<HTMLDivElement>(null);
    const microAppRef = useRef<MicroAppType | undefined>(undefined);
    const latestPropsRef = useRef<Props>(componentProps);
    latestPropsRef.current = componentProps;
    const pendingPropsUpdateRef = useRef(false);
    const generationRef = useRef<NameGenerationState | null>(null);
    /**
     * Mounts, pauses, resumes, evictions, and unmounts of this component are serialized through
     * one chain. An effect cleanup can land while its mount is still in flight — StrictMode does
     * exactly that on every mount in development — and the unmount has to wait for that mount
     * rather than find no app yet and skip it, which would leave the instance mounted and its
     * successor waiting on it forever.
     */
    const lifecycleRef = useRef<Promise<MicroAppType | undefined> | null>(null);

    // 未配置自定义 errorBoundary 且开启了 autoCaptureError 场景下，使用插件默认的 errorBoundary，否则使用自定义 errorBoundary
    const microAppErrorBoundary = errorBoundary || (autoCaptureError ? (e) => <ErrorBoundary error={e} /> : null);

    // 配置了 errorBoundary 才改 error 状态，否则直接往上抛异常
    const setComponentError = (e: Error | undefined) => {
      if (microAppErrorBoundary) {
        setError(e);
        // error log 出来，不要吞
        if (e) {
          console.error(e);
        }
      } else if (e) {
        throw e;
      }
    };

    const onError = (e: Error) => {
      setComponentError(e);
      setLoading(false);
    };

    useImperativeHandle(componentRef, () => microAppRef.current);

    useEffect(() => {
      const state: NameGenerationState = {
        token: Symbol(`micro-app:${name}`),
        pool,
        cancelled: false,
      };
      generationRef.current = state;

      return () => {
        state.cancelled = true;
        state.pool.unregister(state.token);
        // An app this effect already holds is asked to unmount right away instead of at its turn in
        // the chain: a keyed swap loads the next element in the same commit, and qiankun only hands
        // the old instance over to it once the unmount request is on record.
        const currentLoaded = state.loaded;
        const requested = currentLoaded && !currentLoaded._unmounting ? unmountMicroApp(currentLoaded) : undefined;
        const unmounting = (lifecycleRef.current ?? Promise.resolve(undefined)).then(async (microApp) => {
          if (requested) {
            await requested;
          } else if (microApp) {
            await unmountMicroApp(microApp);
          }

          if (!currentLoaded || microAppRef.current === currentLoaded || microAppRef.current === microApp) {
            microAppRef.current = undefined;
          }
          state.loaded = undefined;
          return undefined;
        });

        lifecycleRef.current = unmounting.catch(() => undefined);
        unmounting.catch((e: Error) => {
          onError(e);
        });
      };
      // `name` defines the mounted app identity; changing other props must update or pause/resume the existing app instead of remounting it.
      // eslint-disable-next-line @eslint-react/exhaustive-deps
    }, [name]);

    useEffect(() => {
      const state = generationRef.current;
      if (!state) return;

      // Snapshot props at effect time: queued mounts run after previous unmounts settle, so
      // reading a mutable ref inside the chain would see a later render's props during rapid switches.
      const propsSnapshot = componentProps;

      if (state.pool !== pool) {
        state.pool.unregister(state.token);
        state.pool = pool;
      }

      const scheduleEvict = () => {
        if (state.cancelled) return;
        const evicting = (lifecycleRef.current ?? Promise.resolve(undefined)).then(async (microApp) => {
          if (!microApp || microApp._unmounting || !microApp._paused) return microApp;
          await evictMicroApp(microApp);
          if (state.loaded === microApp) state.loaded = undefined;
          if (microAppRef.current === microApp) microAppRef.current = undefined;
          return undefined;
        });
        lifecycleRef.current = evicting.catch(() => undefined);
        return evicting.then(() => undefined);
      };

      const mountFresh = async (prevMicroApp: MicroAppType | undefined) => {
        const container = containerRef.current;
        if (!container) return undefined;
        const app = await mountMicroApp({
          prevMicroApp,
          container,
          componentProps: propsSnapshot,
          setLoading,
          setError: setComponentError,
        });
        state.loaded = app;
        microAppRef.current = app;
        if (app && propsSnapshot.keepAlive && !state.cancelled) {
          state.pool.register(state.token, { active: true, evict: scheduleEvict });
          state.pool.markActive(state.token, propsSnapshot.keepAliveMax);
        }
        return app;
      };

      let survived: MicroAppType | undefined;
      const step = (lifecycleRef.current ?? Promise.resolve(undefined)).then(
        async (prevMicroApp): Promise<MicroAppType | undefined> => {
          const current = prevMicroApp && !prevMicroApp._unmounting ? prevMicroApp : undefined;
          survived = current;
          if (state.cancelled && (keepAlive || prevMicroApp)) return prevMicroApp;

          if (keepAlive) {
            if (!active) {
              if (!current) {
                setLoading(false);
                return undefined;
              }
              await pauseMicroApp(current);
              if (!state.cancelled) {
                state.pool.register(state.token, { active: false, evict: scheduleEvict });
                state.pool.markPaused(state.token, keepAliveMax);
              }
              return current;
            }

            if (current) {
              if (current._paused) {
                await resumeMicroApp(current);
                if (pendingPropsUpdateRef.current) {
                  pendingPropsUpdateRef.current = false;
                  updateMicroApp({
                    name,
                    microApp: current,
                    microAppProps: omitSharedProps(latestPropsRef.current),
                    setLoading,
                  });
                }
              }
              if (!state.cancelled) {
                state.pool.register(state.token, { active: true, evict: scheduleEvict });
                state.pool.markActive(state.token, keepAliveMax);
              }
              return current;
            }

            return mountFresh(prevMicroApp);
          }

          state.pool.unregister(state.token);
          if (current) {
            if (current._paused) {
              if (active) {
                await resumeMicroApp(current);
                if (pendingPropsUpdateRef.current) {
                  pendingPropsUpdateRef.current = false;
                  updateMicroApp({
                    name,
                    microApp: current,
                    microAppProps: omitSharedProps(latestPropsRef.current),
                    setLoading,
                  });
                }
                return current;
              }
              await unmountMicroApp(current);
              if (state.loaded === current) state.loaded = undefined;
              if (microAppRef.current === current) microAppRef.current = undefined;
              survived = undefined;
              return undefined;
            }
            return current;
          }

          return mountFresh(prevMicroApp);
        },
      );

      // Keep a still-mounted instance in the chain if pause/resume rejects, so a failed hook never
      // orphans the live app or triggers duplicate mounts on the next toggle.
      lifecycleRef.current = step.catch(() => survived);
      step.catch((e: Error) => {
        onError(e);
      });
      // eslint-disable-next-line @eslint-react/exhaustive-deps
    }, [name, keepAlive, active, keepAliveMax, pool]);

    const microAppProps = useDeepCompare(omitSharedProps(componentProps));
    useEffect(() => {
      if ((keepAlive && !active) || microAppRef.current?._paused) {
        pendingPropsUpdateRef.current = true;
        return noop;
      }
      updateMicroApp({
        name,
        microApp: microAppRef.current,
        microAppProps,
        setLoading,
      });

      return noop;
      // A name-only change is handled by the mount effect above; updating the previous app here would race its unmount.
      // eslint-disable-next-line @eslint-react/exhaustive-deps
    }, [microAppProps]);

    // 未配置自定义 loader 且开启了 autoSetLoading 场景下，使用插件默认的 loader，否则使用自定义 loader
    const microAppLoader =
      loader || (autoSetLoading ? (loadingStatus) => <MicroAppLoader loading={loadingStatus} /> : null);

    const microAppWrapperClassName = wrapperClassName
      ? `${wrapperClassName} qiankun-micro-app-wrapper`
      : 'qiankun-micro-app-wrapper';
    const microAppClassName = className ? `${className} qiankun-micro-app-container` : 'qiankun-micro-app-container';

    // The container comes first inside the wrapper, so the loader and error slots rendered after
    // it paint above it without needing a z-index.
    return microAppLoader || microAppErrorBoundary ? (
      <div style={{ position: 'relative' }} className={microAppWrapperClassName}>
        <div ref={containerRef} className={microAppClassName} />
        {microAppLoader && microAppLoader(loading)}
        {microAppErrorBoundary && error && microAppErrorBoundary(error)}
      </div>
    ) : (
      <div ref={containerRef} className={microAppClassName} />
    );
  });
