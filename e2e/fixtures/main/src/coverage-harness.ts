import { loadEntry } from '@qiankunjs/loader';
import { Compartment, createSandbox, prepareSandboxContainer, StandardSandbox } from '@qiankunjs/sandbox';
import {
  attachChildAssetOwner,
  clearStylesheetCache,
  Deferred,
  disposeCompartmentAssets,
  EsmSandboxEngine,
  getStylesheetCacheStats,
  injectImportMapEntries,
  isConsumedModuleScript,
  isRuntimeCompatible,
  isValidJavaScriptType,
  makeFetchCacheable,
  makeFetchRetryable,
  makeFetchThrowable,
  moduleResolver,
  precompileModuleSource,
  prepareEsmLexer,
  QiankunError,
  registerEsmInstance,
  resetImportMapRegistry,
  resolveUrl,
  rewriteModule,
  scanReferencedGlobals,
  transpileAssets,
  transpileStyleContent,
  transpileStyleRule,
  transpileStyleText,
  unregisterEsmInstance,
  waitUntilSettled,
} from '@qiankunjs/shared';
import {
  loadMicroApp,
  registerMicroApps,
  runAfterFirstMounted,
  setDefaultMountApp,
  start,
  unloadApplication,
  unloadMicroApp,
} from 'qiankun';
import { SUB_APP_ENTRIES } from '../../../ports';

const harness = {
  SUB_APP_ENTRIES,
  qiankun: {
    loadMicroApp,
    unloadMicroApp,
    registerMicroApps,
    runAfterFirstMounted,
    setDefaultMountApp,
    start,
    unloadApplication,
  },
  loader: {
    loadEntry,
  },
  sandbox: {
    createSandbox,
    Compartment,
    prepareSandboxContainer,
    StandardSandbox,
  },
  shared: {
    attachChildAssetOwner,
    clearStylesheetCache,
    Deferred,
    disposeCompartmentAssets,
    EsmSandboxEngine,
    getStylesheetCacheStats,
    injectImportMapEntries,
    isConsumedModuleScript,
    isRuntimeCompatible,
    isValidJavaScriptType,
    makeFetchCacheable,
    makeFetchRetryable,
    makeFetchThrowable,
    moduleResolver,
    precompileModuleSource,
    prepareEsmLexer,
    QiankunError,
    registerEsmInstance,
    resetImportMapRegistry,
    resolveUrl,
    rewriteModule,
    scanReferencedGlobals,
    transpileAssets,
    transpileStyleContent,
    transpileStyleRule,
    transpileStyleText,
    unregisterEsmInstance,
    waitUntilSettled,
  },
};

export type CoverageHarness = typeof harness;

declare global {
  interface Window {
    __QIANKUN_HARNESS__?: CoverageHarness;
  }
}

window.__QIANKUN_HARNESS__ = harness;
