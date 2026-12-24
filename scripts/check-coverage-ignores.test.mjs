import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findCoverageIgnoreViolations } from './check-coverage-ignores.mjs';

describe('check-coverage-ignores', () => {
  it('allows dev-only diagnostic ignores paired with NODE_ENV === development or dev timer/mark guards', () => {
    const src = `
      /* v8 ignore start -- dev-only diagnostic warning */
      if (process.env.NODE_ENV === 'development') {
        console.warn(\`app \${name} warning\`);
      }
      /* v8 ignore stop */
      /* v8 ignore if -- dev-only timer cleanup */
      if (waitingDiagnosisTimer !== undefined) clearTimeout(waitingDiagnosisTimer);
    `;
    const { violations, approvedCount } = findCoverageIgnoreViolations('packages/qiankun/src/core/loadApp.ts', src);
    assert.deepEqual(violations, []);
    assert.equal(approvedCount, 2);
  });

  it('allows SSR ignores paired with typeof window/document === or !== undefined checks', () => {
    const src = `
      /* v8 ignore if -- SSR fallback unreachable in Chromium */
      if (typeof window === 'undefined') return false;
      /* v8 ignore else -- SSR fallback unreachable in Chromium */
      if (typeof document !== 'undefined') baseUri = document.baseURI;
    `;
    const { violations, approvedCount } = findCoverageIgnoreViolations('packages/ui-bindings/shared/src/link.ts', src);
    assert.deepEqual(violations, []);
    assert.equal(approvedCount, 2);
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

  it('rejects unclosed start blocks, overlong start/stop blocks, file/next-N verbs, JSDoc directives, and node:coverage', () => {
    const unclosed = `
      /* v8 ignore start -- SSR fallback */
      if (typeof window === 'undefined') return;
      runApp();
    `;
    assert.equal(findCoverageIgnoreViolations('packages/qiankun/src/a.ts', unclosed).violations.length, 1);

    const overlong = [
      '/* v8 ignore start -- dev-only diagnostic */',
      "if (process.env.NODE_ENV === 'development') {",
      ...Array.from({ length: 22 }, (_, i) => `  console.log(${i});`),
      '}',
      '/* v8 ignore stop */',
    ].join('\n');
    assert.equal(findCoverageIgnoreViolations('packages/qiankun/src/a.ts', overlong).violations.length, 1);

    const fileAndNextN = `
      /* v8 ignore file -- dev-only */
      if (process.env.NODE_ENV === 'development') {}
      /* v8 ignore next 10 -- dev-only */
      if (process.env.NODE_ENV === 'development') {}
      /* node:coverage disable */
      const x = 1;
      /** v8 ignore next -- runtime */
      const y = 2;
    `;
    assert.equal(findCoverageIgnoreViolations('packages/qiankun/src/a.ts', fileAndNextN).violations.length, 4);
  });

  it('does not false-positive on directive text inside string literals', () => {
    const src = `
      const doc = '/* v8 ignore file */';
      const tpl = \`/* v8 ignore start -- fake */\`;
    `;
    const { violations, approvedCount } = findCoverageIgnoreViolations('packages/qiankun/src/a.ts', src);
    assert.deepEqual(violations, []);
    assert.equal(approvedCount, 0);
  });
});
