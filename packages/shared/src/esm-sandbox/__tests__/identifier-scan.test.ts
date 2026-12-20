// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hasPossibleTopLevelCollision, isLiveBindableDunderName, scanReferencedGlobals } from '../identifier-scan';

const baseSet = new Set(['window', 'document', 'console', 'history', 'location', 'fetch']);

describe('scanReferencedGlobals', () => {
  it('collects referenced globals as full tokens', () => {
    const source = `
      console.log(window.foo);
      document.title = 'x';
    `;
    expect(scanReferencedGlobals(source, baseSet).sort()).toEqual(['console', 'document', 'window']);
  });

  it('never misses a bare reference (superset safety)', () => {
    const source = `history.pushState({}, '', '/next')`;
    expect(scanReferencedGlobals(source, baseSet)).toContain('history');
  });

  it('does not match partial identifiers', () => {
    const source = `const windowSize = 1; myDocument.foo();`;
    expect(scanReferencedGlobals(source, baseSet)).toEqual([]);
  });

  it('hits inside strings/comments are allowed (harmless superset)', () => {
    const source = `// window is mentioned here\nconst a = 'document';`;
    const result = scanReferencedGlobals(source, baseSet);
    expect(result).toContain('window');
    expect(result).toContain('document');
  });
});

describe('isLiveBindableDunderName', () => {
  it('fast-rejects non-dunder, too-short, internal, prototype, and invalid tokens', () => {
    expect(isLiveBindableDunderName('window')).toBe(false);
    expect(isLiveBindableDunderName('____')).toBe(false);
    expect(isLiveBindableDunderName('__foo')).toBe(false);
    expect(isLiveBindableDunderName('foo__')).toBe(false);
    expect(isLiveBindableDunderName('__qk_view__')).toBe(false);
    expect(isLiveBindableDunderName('__proto__')).toBe(false);
    expect(isLiveBindableDunderName('__a-b__')).toBe(false);
    expect(isLiveBindableDunderName('__X__')).toBe(true);
    expect(isLiveBindableDunderName('__VUE_OPTIONS_API__')).toBe(true);
  });
});

describe('hasPossibleTopLevelCollision', () => {
  const candidates = new Set(['history', 'open', 'location', 'window']);

  it('returns false for clean modules with no top-level declaration of candidates', () => {
    const cleanCases = [
      `export const x = 1; window.foo = history.length;`,
      `function foo() { var history = 1; const open = 2; return history + open; }`,
      `export const f = () => { var history = 1; let location = 2; return history + location; };`,
      `export const g = async (x) => { var history = x; return history; };`,
      `function outer(a = { b: 1 }, c = () => { var open = 1; }) { var history = a; return history; }`,
      `export default function () { var history = 1; return history; }`,
      `export default function* () { var history = 1; yield history; }`,
      `class C { method() { const history = 1; let open = 2; return history + open; } }`,
      `if (ok) { const history = 1; let open = 2; }`,
      `for (const history of items) { console.log(history); }`,
      `export const tpl = \`\${a} " const history = 1\`;`,
      `export const str = "const history = 1; var open = 2; \\u0068istory";`,
      `// const history = 1\n/* var open = 2 */\nexport const v = window.open;`,
      `export const re = /const history = 1[/]var open = 2/g;`,
      `export const n = (1.5e-2 + 0x10) / 2; window.v = n;`,
      `export const arr = [window.foo, history.state];`,
      `export const fn = (history = 1) => history;`,
      `export { window as win };`,
      `#!/usr/bin/env node\nexport const ok = window.location;`,
      `const obj = { a: 1 }; export const x = obj.function(1); export const y = obj.return / 2;`,
    ];

    for (const source of cleanCases) {
      expect(hasPossibleTopLevelCollision(source, candidates), source).toBe(false);
    }
  });

  it('returns true for all top-level collision edge cases and conservative fallbacks', () => {
    const collidingOrFallbackCases = [
      // Basic declarations
      `const history = 1;`,
      `let history = 1;`,
      `var history = 1;`,
      `function history() {}`,
      `function* history() {}`,
      `async function history() {}`,
      `export default async function* history() {}`,
      `class history {}`,
      `export default class history {}`,
      // Explicit Resource Management
      `using history = { [Symbol.dispose]() {} };`,
      `await using history = { [Symbol.asyncDispose]() {} };`,
      `using a = r1, history = r2;`,
      // Destructuring with defaults, rest, nesting
      `const { base = '/', history } = opts;`,
      `const { a = () => { const x = 1; }, history } = opts;`,
      `const { a: history = 1 } = opts;`,
      `const [a, ...history] = arr;`,
      `const [, , [history]] = arr;`,
      `const { [k]: history } = opts;`,
      // Multi-line comma and ASI
      `let a = 1\n, history = 2;`,
      `const a = 1\nconst history = 2`,
      `let history\nconsole.log(1)`,
      `var history /* \n */ console.log(1)`,
      `var history`,
      // var hoisting out of blocks / loops / labels / non-function parens
      `setup()\n{ var history = 1; }`,
      `obj.function(a);\n{ var history = 1; }`,
      `for await (const x of []) { var history = 1; }`,
      `L: for (var history of []) {}`,
      `for (var history in obj) {}`,
      `if (ok) { var { a, history } = obj; }`,
      // Regex vs division disambiguation
      `if(ok)/"/.test(s);const history=1`,
      `for await (const x of y)/"/.test(s);const history=1`,
      `export default /"/.test(s);const history=1`,
      `(a+b)/2;const history=1;const y=1/2`,
      `const re = /[/]/; const history = 1;`,
      // Conservative fallbacks
      `const \\u0068istory = 1;`,
      `const hist\\u006fry = 1;`,
      `if (a) { b(); } /re/.test(s);`,
      `const broken = "unterminated`,
      `const broken = /* unterminated`,
    ];

    for (const source of collidingOrFallbackCases) {
      expect(hasPossibleTopLevelCollision(source, candidates), source).toBe(true);
    }
  });

  it('matches V8 real ES module parser as a sound superset (zero false negatives)', async () => {
    // Differential oracle: use Node's real V8 ES module parser via data: URL with an unresolvable
    // sentinel import so the module is parsed in full ESM strict mode without ever executing user code.
    const checkV8Redeclaration = async (code: string, name: string): Promise<boolean> => {
      const moduleSource = `import "__qk_diff_never_resolves__";\nconst { ${name} } = {};\n${code}`;
      const dataUrl = `data:text/javascript;base64,${Buffer.from(moduleSource, 'utf-8').toString('base64')}`;
      try {
        await import(/* @vite-ignore */ dataUrl);
        return false;
      } catch (e) {
        return e instanceof SyntaxError && e.message.includes(`'${name}' has already been declared`);
      }
    };

    const corpus = [
      `const history = 1;`,
      `let history = 1;`,
      `var history = 1;`,
      `using history = { [Symbol.dispose]() {} };`,
      `await using history = { [Symbol.asyncDispose]() {} };`,
      `const { base = '/', history } = { history: 1 };`,
      `let a = 1\n, history = 2;`,
      `const a = 1\nconst history = 2;`,
      `function setup() {}\nsetup()\n{ var history = 1; }`,
      `for await (const x of []) { var history = 1; }`,
      `L: for (var history of []) {}`,
      `export default async function* history() {}`,
      `export default class history {}`,
      `if (true) /"/.test('a'); const history = 1;`,
      `const a = 1, b = 2; (a + b) / 2; const history = 1; const y = 1 / 2;`,
      `const \\u0068istory = 1;`,
      `export const re = /[/]/; const history = 1;`,
      // Adversarial numeric-member, extends, and ASI-before-regex cases
      `const x = 1.0.e+/"/.test(s); const history = 1; const y = 1/"/;`,
      `class C extends /"/.constructor {} const history = 1; const y = 1/"/;`,
      `import "data:text/javascript,"\n/"/.test(s); const history = 1; const y = 1/"/;`,
      `export {} from "data:text/javascript,"\n/"/.test(s); const history = 1; const y = 1/"/;`,
      `var x\n/"/.test(s); const history = 1; const y = 1/"/;`,
      `let x\n/"/.test(s); const history = 1; const y = 1/"/;`,
      `L: while (0) { break L\n/"/.test(s); var history = 1; const y = 1/"/; }`,
      `L: while (0) { continue L\n/"/.test(s); var history = 1; const y = 1/"/; }`,
      `while (0) { break\n/"/.test(s); var history = 1; const y = 1/"/; }`,
      `debugger\n/"/.test(s); const history = 1; const y = 1/"/;`,
      // Non-colliding strict ESM cases (must NOT throw redeclaration in V8)
      `function foo() { var history = 1; const open = 2; }`,
      `{ function history() {} }`,
      `{ const history = 1; }`,
      `const f = () => { var history = 1; };`,
      `export const tpl = \`\${1} " const history = 1\`;`,
    ];

    const singleCandidate = new Set(['history']);
    for (const source of corpus) {
      const v8Collides = await checkV8Redeclaration(source, 'history');
      const scannerSaysMayCollide = hasPossibleTopLevelCollision(source, singleCandidate);
      if (v8Collides) {
        expect(scannerSaysMayCollide, `Soundness violation (false negative) on: ${source}`).toBe(true);
      }
    }
  });
});
