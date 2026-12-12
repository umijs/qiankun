import { AppOrParcelStatus } from '@qiankunjs/single-spa';
import type { AppConfiguration, MicroApp as MicroAppTypeDefinition, LifeCycles } from 'qiankun';
import { loadMicroApp } from 'qiankun';
import { omit } from 'lodash';

export { isMicroAppLinkActive, navigateMicroAppLink, subscribeToMicroAppLinkLocation } from './link';

export type MicroAppType = {
  _unmounting?: boolean;
  _updatingPromise?: Promise<null>;
  _updatingTimestamp?: number;
} & MicroAppTypeDefinition;

export type SharedProps = {
  name: string;
  entry: string;
  settings?: AppConfiguration;
  lifeCycles?: LifeCycles<Record<string, unknown>>;

  autoSetLoading?: boolean;
  autoCaptureError?: boolean;
  // 仅开启 loader 时需要
  wrapperClassName?: string;
  className?: string;
};

export type SharedSlots<T> = {
  loader?: (loading: boolean) => T;
  errorBoundary?: (error: Error) => T;
};

/**
 * Everything the binding component consumes itself. None of it is meaningful to a micro app,
 * and leaking the render slots in particular would defeat the props diffing the components do
 * before calling `update` — an inline `loader` is a new function on every host render.
 */
const componentOwnedProps = [
  'name',
  'entry',
  'settings',
  'lifeCycles',
  'autoSetLoading',
  'autoCaptureError',
  'loader',
  'errorBoundary',
  'wrapperClassName',
  'className',
  // the Vue binding's channel for the micro app's own props: its contents are forwarded, the
  // wrapper object itself is not
  'appProps',
] as const;

export const omitSharedProps = (props: Partial<SharedProps>) => {
  return omit(props, componentOwnedProps);
};

export async function mountMicroApp({
  prevMicroApp,
  container,
  componentProps,
  setLoading,
  setError,
}: {
  prevMicroApp?: MicroAppType;
  container: HTMLDivElement;
  componentProps: SharedProps;
  setLoading?: (loading: boolean) => void;
  setError?: (error?: Error) => void;
}) {
  if (!componentProps.name || !componentProps.entry) {
    console.error('the name and entry of MicroApp is needed');
    return;
  }

  // 等待 prevMicroApp 卸载完成
  if (prevMicroApp?._unmounting) {
    await prevMicroApp.unmountPromise;
  }

  setError?.(undefined);
  setLoading?.(true);

  const microAppProps = omitSharedProps(componentProps);
  const configuration = {
    ...(componentProps.settings || {}),
  };

  // Handed over as-is: qiankun merges them over its own add-ons without mutating the source.
  // (Wrapping each hook with `concat(undefined, hook)` used to yield `[undefined, hook]`, which
  // qiankun then called as a hook — every app passing `lifeCycles` died on mount.)
  const microApp = loadMicroApp(
    {
      name: componentProps.name,
      entry: componentProps.entry,
      container,
      props: microAppProps,
    },
    configuration,
    componentProps.lifeCycles,
  );

  microApp.mountPromise
    .then(() => {
      // the app is up, so the loading state is over whichever way the host renders it —
      // gating this on `autoSetLoading` would leave a custom `loader` spinning forever
      setLoading?.(false);
    })
    .catch((err: Error) => {
      setLoading?.(false);
      setError?.(err);
    });

  // A load or bootstrap failure rejects mountPromise too, which reports it above; reporting these
  // as well would hand the same failure to setError two or three times. Observed only.
  (['loadPromise', 'bootstrapPromise'] as const).forEach((key) => {
    microApp[key].catch(() => undefined);
  });

  return microApp;
}

export function updateMicroApp({
  name,
  microApp,
  microAppProps,
  setLoading,
  setError,
}: {
  name?: string;
  microApp?: MicroAppType;
  microAppProps?: Record<string, unknown>;
  setLoading?: (loading: boolean) => void;
  setError?: (error?: Error) => void;
}) {
  if (!microApp) return;

  // 首次更新以 mountPromise 为起点，确保更新发生在 mount 完成之后。这里只能是「补上起点」，不能
  // 「跳过本次更新」—— 否则宿主传入的第一次 props 变更会被直接吞掉。
  // Swallow mount rejection on the update chain so prop changes after a failed mount never emit
  // unhandled rejections (mountMicroApp already reported the failure).
  microApp._updatingPromise ??= microApp.mountPromise.then(
    () => null,
    () => null,
  );
  microApp._updatingTimestamp ??= Date.now();

  // 确保 microApp.update 调用是跟组件状态变更顺序一致的，且后一个微应用更新必须等待前一个更新完成
  microApp._updatingPromise = microApp._updatingPromise
    .then(() => {
      const canUpdate = (app: MicroAppType) =>
        app.update && app.getStatus() === AppOrParcelStatus.MOUNTED && !app._unmounting;
      if (canUpdate(microApp)) {
        const props = {
          ...microAppProps,
          setLoading(l: boolean) {
            setLoading?.(l);
          },
        };

        if (process.env.NODE_ENV === 'development') {
          const updatingTimestamp = microApp._updatingTimestamp!;
          if (Date.now() - updatingTimestamp < 200) {
            console.warn(
              `[@qiankunjs/ui-shared] It seems like microApp ${name} is updating too many times in a short time(200ms), you may need to do some optimization to avoid the unnecessary re-rendering.`,
            );
          }

          console.info(`[@qiankunjs/ui-shared] MicroApp ${name} is updating with props: `, props);
          microApp._updatingTimestamp = Date.now();
        }

        // 返回 microApp.update 形成链式调用
        return microApp.update?.(props);
      }

      return null;
    })
    .then(
      () => null,
      (err: unknown) => {
        // Recover the update chain so a single failed update neither emits an unhandled rejection
        // nor permanently poisons subsequent updates.
        if (setError) {
          setError(err instanceof Error ? err : new Error(String(err)));
        } else {
          console.error(`[@qiankunjs/ui-shared] MicroApp ${name ?? ''} update failed`, err);
        }
        return null;
      },
    );
}

/** An app still mounting or already mounted, including one running an update. */
const unmountableStatuses: readonly string[] = [
  AppOrParcelStatus.LOADING_SOURCE_CODE,
  AppOrParcelStatus.NOT_BOOTSTRAPPED,
  AppOrParcelStatus.BOOTSTRAPPING,
  AppOrParcelStatus.NOT_MOUNTED,
  AppOrParcelStatus.MOUNTING,
  AppOrParcelStatus.MOUNTED,
  AppOrParcelStatus.UPDATING,
];

/**
 * Ask the app to unmount. qiankun records the request right away, even while the app is still
 * mounting, and runs it once that mount is done. An app whose load or mount already failed, or
 * that was unloaded, has nothing to unmount; its failure went through `mountPromise`.
 */
export async function unmountMicroApp(microApp: MicroAppType) {
  if (!unmountableStatuses.includes(microApp.getStatus())) return;
  // 微应用 unmount 是异步的，中间的流转状态不能确定，所有需要一个标志位来确保 unmount 开始之后不会再触发 update
  microApp._unmounting = true;
  try {
    await microApp.unmount();
  } catch (error) {
    // The mount failed after the request was made: nothing to unmount, and mountMicroApp has
    // already reported that very failure. Anything else is a real unmount failure.
    if (!(await isReportedMountFailure(microApp, error))) throw error;
  }
}

async function isReportedMountFailure(microApp: MicroAppType, error: unknown): Promise<boolean> {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'app-not-mounted') return false;
  if (!('cause' in error) || error.cause === undefined) return false;
  const mountFailure = await microApp.mountPromise.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  return error.cause === mountFailure;
}
