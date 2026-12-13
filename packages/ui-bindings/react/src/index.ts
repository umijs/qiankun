export * from './MicroApp';
export * from './MicroAppLink';
// the payload a `<MicroApp ref>` hands back, so callers can type the ref they pass in
export {
  createKeepAlivePool,
  DEFAULT_KEEP_ALIVE_MAX,
  defaultKeepAlivePool,
  type KeepAlivePool,
  type KeepAlivePoolEntry,
  type MicroAppType,
} from '@qiankunjs/ui-shared';
