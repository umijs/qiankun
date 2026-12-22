import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeExportedOptionalityDelta, analyzeNonNullDelta } from './check-pr-guardrails.mjs';

describe('check-pr-guardrails', () => {
  describe('analyzeNonNullDelta', () => {
    it('flags newly added unjustified non-null assertions', () => {
      const base = `
        export function run(x?: { a: number }) {
          if (x) return x.a;
          return 0;
        }
      `;
      const head = `
        export function run(x?: { a: number }) {
          return x!.a;
        }
      `;
      const violations = analyzeNonNullDelta('packages/demo/src/a.ts', base, head);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].added, 1);
    });

    it('allows newly added non-null assertions with an explicit non-null justification comment', () => {
      const base = `export function run(x?: { a: number }) { return x?.a; }`;
      const head = `
        export function run(x?: { a: number }) {
          // non-null: caller always initializes x before run()
          return x!.a;
        }
      `;
      const violations = analyzeNonNullDelta('packages/demo/src/a.ts', base, head);
      assert.deepEqual(violations, []);
    });

    it('does not flag pre-existing non-null assertions when count stays flat or decreases', () => {
      const base = `export function run(x?: { a: number }, y?: { b: number }) { return x!.a + y!.b; }`;
      const head = `export function run(x?: { a: number }, y?: { b: number }) { return x!.a + (y ? y.b : 0); }`;
      assert.deepEqual(analyzeNonNullDelta('packages/demo/src/a.ts', base, head), []);
    });
  });

  describe('analyzeExportedOptionalityDelta', () => {
    it('flags exported interface or intersection type properties tightened from optional to required', () => {
      const base = `
        export type Config = Base & {
          getBase?: () => string;
          name: string;
        };
        export interface Opts {
          timeout?: number;
        }
      `;
      const head = `
        export type Config = Base & {
          getBase: () => string;
          name: string;
        };
        export interface Opts {
          timeout: number;
        }
      `;
      const violations = analyzeExportedOptionalityDelta('packages/demo/src/types.ts', base, head);
      assert.deepEqual(
        violations.map((v) => v.property),
        ['Config.getBase', 'Opts.timeout'],
      );
    });

    it('allows keeping optional properties or loosening required properties to optional', () => {
      const base = `export interface Opts { a: string; b?: number; }`;
      const head = `export interface Opts { a?: string; b?: number; c?: boolean; }`;
      assert.deepEqual(analyzeExportedOptionalityDelta('packages/demo/src/types.ts', base, head), []);
    });
  });
});
