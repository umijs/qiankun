// Lazy ESM module testing bare addEventListener / setInterval across warm remounts.
export function registerLazySideEffects(reportEvent, reportTick) {
  addEventListener('qiankun:e2e-esm-lazy', () => {
    reportEvent();
  });
  setInterval(() => {
    reportTick();
  }, 50);
}
