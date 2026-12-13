/**
 * @author Kuitos
 * @since 2023-05-04
 */
import { type BaseLoaderOpts, type Deferred, type NodeTransformer, type StyleIsolationOpts } from '@qiankunjs/shared';
import { type IsolationPluginContext } from '../types';

export type SandboxConfig = {
  appName: string;
  compartment: IsolationPluginContext['compartment'];
  dynamicStyleSheetElements: Array<HTMLStyleElement | HTMLLinkElement>;
  dynamicExternalSyncScriptDeferredList: Array<Deferred<void>>;
  documentView?: { proxy: Document; revoke: () => void };
  nodeTransformer: NodeTransformer;
  styleIsolation?: StyleIsolationOpts;
  updateStyleText?: (style: HTMLStyleElement, cssText: string) => void;
  paused?: boolean;
  onPausedStylesheetAttached?: (element: HTMLStyleElement | HTMLLinkElement) => void;
} & BaseLoaderOpts;
