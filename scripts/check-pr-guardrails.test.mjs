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

    it('flags replacing one unjustified non-null assertion with a different one in the same file', () => {
      const base = `export function run(a?: { x: number }, b?: { y: number }) { return a!.x + (b ? b.y : 0); }`;
      const head = `export function run(a?: { x: number }, b?: { y: number }) { return (a ? a.x : 0) + b!.y; }`;
      const violations = analyzeNonNullDelta('packages/demo/src/a.ts', base, head);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].locations[0].text, 'b!');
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

    it('does not flag pre-existing non-null assertions when kept or reduced', () => {
      const base = `export function run(x?: { a: number }, y?: { b: number }) { return x!.a + y!.b; }`;
      const head = `export function run(x?: { a: number }, y?: { b: number }) { return x!.a + (y ? y.b : 0); }`;
      assert.deepEqual(analyzeNonNullDelta('packages/demo/src/a.ts', base, head), []);
    });
  });

  describe('analyzeExportedOptionalityDelta', () => {
    it('flags exported interface or intersection type properties and methods tightened from optional to required', () => {
      const base = `
        export type Config = Base & {
          getBase?: () => string;
          name: string;
        };
        export interface Opts {
          timeout?: number;
          onReady?(): void;
        }
      `;
      const head = `
        export type Config = Base & {
          getBase: () => string;
          name: string;
        };
        export interface Opts {
          timeout: number;
          onReady(): void;
        }
      `;
      const violations = analyzeExportedOptionalityDelta('packages/demo/src/types.ts', base, head);
      assert.deepEqual(
        violations.map((v) => v.property),
        ['Config.getBase', 'Opts.timeout', 'Opts.onReady'],
      );
    });

    it('flags re-exported types and exported function parameters tightened from optional to required', () => {
      const base = `
        interface ReExported {
          flag?: boolean;
        }
        export type { ReExported };
        export function run(url: string, timeout?: number) {}
        export const load = (opts?: { a: number }) => opts;
      `;
      const head = `
        interface ReExported {
          flag: boolean;
        }
        export type { ReExported };
        export function run(url: string, timeout: number) {}
        export const load = (opts: { a: number }) => opts;
      `;
      const violations = analyzeExportedOptionalityDelta('packages/demo/src/api.ts', base, head);
      assert.deepEqual(
        violations.map((v) => v.property),
        ['ReExported.flag', 'run(timeout)', 'load(opts)'],
      );
    });

    it('allows keeping optional properties or loosening required properties to optional', () => {
      const base = `export interface Opts { a: string; b?: number; }`;
      const head = `export interface Opts { a?: string; b?: number; c?: boolean; }`;
      assert.deepEqual(analyzeExportedOptionalityDelta('packages/demo/src/types.ts', base, head), []);
    });
  });
});
