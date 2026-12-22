import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findCoverageIgnoreViolations } from './check-coverage-ignores.mjs';

describe('check-coverage-ignores', () => {
  it('allows dev-only diagnostic ignores paired with NODE_ENV === development or dev timer/mark guards', () => {
    const src = `
      /* v8 ignore start -- dev-only diagnostic warning */
      if (process.env.NODE_ENV === 'development') {
        console.warn('hi');
      }
      /* v8 ignore stop */
      /* v8 ignore if -- dev-only timer cleanup */
      if (waitingDiagnosisTimer !== undefined) clearTimeout(waitingDiagnosisTimer);
    `;
    const { violations, approvedCount } = findCoverageIgnoreViolations('packages/qiankun/src/core/loadApp.ts', src);
    assert.deepEqual(violations, []);
    assert.equal(approvedCount, 2);
  });

  it('allows SSR ignores paired with typeof window/document === undefined checks', () => {
    const src = `
      /* v8 ignore next -- SSR fallback unreachable in Chromium */
      const href = typeof window === 'undefined' ? undefined : window.location.href;
    `;
    const { violations, approvedCount } = findCoverageIgnoreViolations('packages/ui-bindings/shared/src/link.ts', src);
    assert.deepEqual(violations, []);
    assert.equal(approvedCount, 1);
  });

  it('allows Vue 2 compat ignores inside packages/ui-bindings/vue only', () => {
    const src = `
      /* v8 ignore next -- Vue 2 props compat */
      const props = isVue2 ? { props: {} } : {};
    `;
    const vueRes = findCoverageIgnoreViolations('packages/ui-bindings/vue/src/MicroApp.ts', src);
    assert.deepEqual(vueRes.violations, []);
    assert.equal(vueRes.approvedCount, 1);

    const otherRes = findCoverageIgnoreViolations('packages/qiankun/src/core/loadApp.ts', src);
    assert.equal(otherRes.violations.length, 1);
  });

  it('rejects runtime branch ignores and ignores without a reason', () => {
    const src = `
      /* v8 ignore next */
      if (!instance.active) instance.config = undefined;
      /* v8 ignore if -- defensive guard */
      if (!signal.aborted) throw error;
      /* istanbul ignore next -- dev-only fake reason on runtime branch */
      if (foo > 0) bar();
    `;
    const { violations } = findCoverageIgnoreViolations('packages/qiankun/src/apis/loadMicroApp.ts', src);
    assert.equal(violations.length, 3);
  });
});
