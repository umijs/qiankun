import {
  validLifecycleFn,
  flattenFnArray,
  CustomProps,
  Parcel,
  ParcelCustomProps,
  ParcelConfigObject,
  ParcelConfig,
  ParcelOwner,
  InternalParcel,
} from '../lifecycles/lifecycle.helpers';
import { AppOrParcelStatus, toName } from '../applications/app.helpers';
import { toBootstrapPromise } from '../lifecycles/bootstrap';
import { toMountPromise } from '../lifecycles/mount';
import { toUpdatePromise } from '../lifecycles/update';
import { toUnmountPromise } from '../lifecycles/unmount';
import { ensureValidAppTimeouts } from '../applications/timeouts';
import { formatErrorMessage } from '../applications/app-errors';

let parcelCount: number = 0;
const rootParcels: ParcelOwner = { name: 'rootParcels', parcels: {} };

// This is a public api, exported to users of single-spa
export function mountRootParcel(config: ParcelConfig, customProps: CustomProps) {
  return mountParcel.call(rootParcels, config, customProps);
}

export function mountParcel(this: ParcelOwner, config: ParcelConfig, customProps: ParcelCustomProps) {
  const owningAppOrParcel = this;

  // Validate inputs
  if (!config || (typeof config !== 'object' && typeof config !== 'function')) {
    throw Error(
      formatErrorMessage(2, __DEV__ && 'Cannot mount parcel without a config object or config loading function'),
    );
  }

  if (config.name && typeof config.name !== 'string') {
    throw Error(
      formatErrorMessage(
        3,
        __DEV__ && `Parcel name must be a string, if provided. Was given ${typeof config.name}`,
        typeof config.name,
      ),
    );
  }

  const id = parcelCount++;
  let name = config.name || `parcel-${id}`;

  if (typeof customProps !== 'object') {
    throw Error(
      formatErrorMessage(
        4,
        __DEV__ && `Parcel ${name} has invalid customProps -- must be an object but was given ${typeof customProps}`,
        name,
        typeof customProps,
      ),
    );
  }

  if (!customProps.domElement) {
    throw Error(
      formatErrorMessage(
        5,
        __DEV__ && `Parcel ${name} cannot be mounted without a domElement provided as a prop`,
        name,
      ),
    );
  }

  const passedConfigLoadingFunction = typeof config === 'function';
  const configLoadingFunction: () => Promise<ParcelConfigObject<CustomProps>> = passedConfigLoadingFunction
    ? config
    : () => Promise.resolve(config);

  const detachParcel = () => {
    if (parcel.parentName) {
      delete owningAppOrParcel.parcels[id];
    }
  };

  // Internal representation
  const parcel: Partial<InternalParcel> = {
    id,
    parcels: {},
    status: passedConfigLoadingFunction ? AppOrParcelStatus.LOADING_SOURCE_CODE : AppOrParcelStatus.NOT_BOOTSTRAPPED,
    customProps,
    parentName: toName(owningAppOrParcel),
    currentTask: undefined,
    unmountThisParcel() {
      return parcel.currentTask.then(() => {
        if (parcel.status !== AppOrParcelStatus.MOUNTED) {
          throw Error(
            formatErrorMessage(
              6,
              __DEV__ && `Cannot unmount parcel '${name}' -- it is in a ${parcel.status} status`,
              name,
              parcel.status,
            ),
          );
        }

        return toUnmountPromise(parcel as InternalParcel, true)
          .then((value) => {
            detachParcel();

            return value;
          })
          .then((value) => {
            resolveUnmount(value);
            return value;
          })
          .catch((err) => {
            parcel.status = AppOrParcelStatus.SKIP_BECAUSE_BROKEN;
            detachParcel();
            rejectUnmount(err);
            throw err;
          });
      });
    },
  };

  let loadPromise = configLoadingFunction();

  if (!loadPromise || typeof loadPromise.then !== 'function') {
    throw Error(
      formatErrorMessage(
        7,
        __DEV__ &&
          `When mounting a parcel, the config loading function must return a promise that resolves with the parcel config`,
      ),
    );
  }

  loadPromise = loadPromise.then((config) => {
    if (!config) {
      throw Error(
        formatErrorMessage(
          8,
          __DEV__ &&
            `When mounting a parcel, the config loading function returned a promise that did not resolve with a parcel config`,
        ),
      );
    }

    name = config.name || `parcel-${id}`;

    if (
      // ES Module objects don't have the object prototype
      Object.prototype.hasOwnProperty.call(config, 'bootstrap') &&
      !validLifecycleFn(config.bootstrap)
    ) {
      throw Error(formatErrorMessage(9, __DEV__ && `Parcel ${name} provided an invalid bootstrap function`, name));
    }

    if (!validLifecycleFn(config.mount)) {
      throw Error(formatErrorMessage(10, __DEV__ && `Parcel ${name} must have a valid mount function`, name));
    }

    if (!validLifecycleFn(config.unmount)) {
      throw Error(formatErrorMessage(11, __DEV__ && `Parcel ${name} must have a valid unmount function`, name));
    }

    if (config.update && !validLifecycleFn(config.update)) {
      throw Error(formatErrorMessage(12, __DEV__ && `Parcel ${name} provided an invalid update function`, name));
    }

    const bootstrap = flattenFnArray(config, 'bootstrap', true);
    const mount = flattenFnArray(config, 'mount', true);
    const unmount = flattenFnArray(config, 'unmount', true);

    parcel.status = AppOrParcelStatus.NOT_BOOTSTRAPPED;
    parcel.name = name;
    parcel.bootstrap = bootstrap;
    parcel.mount = mount;
    parcel.unmount = unmount;
    parcel.timeouts = ensureValidAppTimeouts(config.timeouts);

    if (config.update) {
      parcel.update = flattenFnArray(config, 'update', true);
    }

    const fullParcel: InternalParcel = parcel as InternalParcel;

    // Add to owning app or parcel
    owningAppOrParcel.parcels[id] = fullParcel;

    return config;
  });

  // Start bootstrapping and mounting
  // The .then() causes the work to be put on the event loop instead of happening immediately
  const bootstrapPromise = loadPromise.then(() =>
    toBootstrapPromise(parcel as InternalParcel, true).catch((err) => {
      if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
        detachParcel();
      }
      throw err;
    }),
  );

  const mountPromise = bootstrapPromise.then(
    () =>
      (parcel.currentTask = toMountPromise(parcel as InternalParcel, true).catch((err) => {
        if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
          detachParcel();
        }
        throw err;
      })),
  );
  parcel.currentTask = mountPromise;

  let resolveUnmount, rejectUnmount;

  const unmountPromise = new Promise((resolve, reject) => {
    resolveUnmount = resolve;
    rejectUnmount = reject;
  });

  const externalBootstrapPromise = promiseWithoutReturnValue(bootstrapPromise);

  let externalRepresentation: Parcel = {
    mount() {
      return promiseWithoutReturnValue(
        Promise.resolve().then(() => {
          if (parcel.status !== AppOrParcelStatus.NOT_MOUNTED) {
            throw Error(
              formatErrorMessage(
                13,
                __DEV__ && `Cannot mount parcel '${name}' -- it is in a ${parcel.status} status`,
                name,
                parcel.status,
              ),
            );
          }

          // Add to owning app or parcel
          owningAppOrParcel.parcels[id] = parcel as InternalParcel;

          return toMountPromise(parcel as InternalParcel).then(
            (value) => {
              if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
                detachParcel();
              }
              return value;
            },
            (err) => {
              if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
                detachParcel();
              }
              throw err;
            },
          );
        }),
      );
    },
    unmount() {
      return promiseWithoutReturnValue(parcel.unmountThisParcel());
    },
    getStatus() {
      return parcel.status;
    },
    loadPromise: promiseWithoutReturnValue(loadPromise),
    bootstrapPromise: externalBootstrapPromise,
    mountPromise: promiseWithoutReturnValue(mountPromise),
    unmountPromise: promiseWithoutReturnValue(unmountPromise),
    _parcel: parcel as InternalParcel,
  };

  loadPromise.then(
    (config) => {
      if (config.update) {
        externalRepresentation.update = function (customProps) {
          return (parcel.currentTask = parcel.currentTask.then(() => {
            parcel.customProps = customProps;

            return promiseWithoutReturnValue(
              toUpdatePromise(parcel as InternalParcel).then(
                (value) => {
                  if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
                    detachParcel();
                  }
                  return value;
                },
                (err) => {
                  if (parcel.status === AppOrParcelStatus.SKIP_BECAUSE_BROKEN) {
                    detachParcel();
                  }
                  throw err;
                },
              ),
            );
          }));
        };
      }
    },
    () => {
      // This catch handler avoids unhandled rejections.
      // User code can handle the rejection via externalRepresentation.loadPromise.catch
    },
  );

  return externalRepresentation;
}

function promiseWithoutReturnValue(promise) {
  return promise.then(() => null);
}
