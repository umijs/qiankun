import { describe, expect, it } from 'vitest';
import { isScopedStyleText, namespaceAnimations } from '../css';
import { transpileStyleRule, transpileStyleText } from '../style';

describe('animation namespaces', () => {
  it.each([
    ['animation: zoom 1s', 'animation: __qk_app_zoom 1s'],
    ['animation-name: zoom, slide', 'animation-name: __qk_app_zoom, __qk_app_slide'],
    ['animation: linear 1s linear', 'animation: linear 1s __qk_app_linear'],
    [
      'animation: 1s steps(3, end) spin, 2s cubic-bezier(0, .2, .8, 1) slide',
      'animation: 1s steps(3, end) __qk_app_spin, 2s cubic-bezier(0, .2, .8, 1) __qk_app_slide',
    ],
    ['animation: linear(0, .5, 1) 1s linear', 'animation: linear(0, .5, 1) 1s __qk_app_linear'],
    ['animation: 1s infinite infinite', 'animation: 1s infinite __qk_app_infinite'],
    ['animation: 1s 2 infinite', 'animation: 1s 2 __qk_app_infinite'],
    ['animation: 1s reverse both paused spin', 'animation: 1s reverse both paused __qk_app_spin'],
    ['animation: 1s reverse reverse', 'animation: 1s reverse __qk_app_reverse'],
    [
      'animation: 1s ease-in 2s 3 reverse both running zoom !important',
      'animation: 1s ease-in 2s 3 reverse both running __qk_app_zoom !important',
    ],
    ['animation-name: "none", \'inherit\'', 'animation-name: "__qk_app_none", \'__qk_app_inherit\''],
    ['animation: "linear" 1s linear', 'animation: "__qk_app_linear" 1s linear'],
    ['animation-name: fade\\2d in', 'animation-name: __qk_app_fade\\2d in'],
    ['animation-name: 淡入', 'animation-name: __qk_app_淡入'],
    ['ANIMATION-NAME: Spin', 'ANIMATION-NAME: __qk_app_Spin'],
    ['-webkit-animation: zoom 1s', '-webkit-animation: __qk_app_zoom 1s'],
    [
      'animation: /* timing */ linear 1s /* name */ linear',
      'animation: /* timing */ linear 1s /* name */ __qk_app_linear',
    ],
    ['animation: var(--motion) 1s, slide 1s', 'animation: var(--motion) 1s, __qk_app_slide 1s'],
    ['animation: zoom var(--duration)', 'animation: zoom var(--duration)'],
    ['animation: zoom calc(var(--duration) * 2)', 'animation: zoom calc(var(--duration) * 2)'],
    ['animation: auto 1s zoom', 'animation: auto 1s __qk_app_zoom'],
    ['animation: 1s auto', 'animation: 1s __qk_app_auto'],
  ])('rewrites %s without a definition', (source, expected) => {
    expect(namespaceAnimations(`.box { ${source}; }`, 'app')).toBe(`.box { ${expected}; }`);
  });

  it.each(['none', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'var(--name, spin)'])(
    'preserves %s',
    (value) => {
      const css = `.box { animation: ${value}; animation-name: ${value}; }`;
      expect(namespaceAnimations(css, 'app')).toBe(css);
    },
  );

  it.each(['keyframes', '-webkit-keyframes', '-moz-keyframes', '-o-keyframes'])(
    'namespaces @%s names including escaped strings',
    (keyword) => {
      const css = `@${keyword} "fade\\22 in" { to { opacity: 1; } } .a { animation-name: 'fade\\22 in'; }`;
      expect(namespaceAnimations(css, 'app')).toBe(
        `@${keyword} "__qk_app_fade\\22 in" { to { opacity: 1; } } .a { animation-name: '__qk_app_fade\\22 in'; }`,
      );
    },
  );

  it('does not rewrite selectors, comments, strings, functions or custom-property blocks', () => {
    const css = `/* @keyframes spin {} animation: spin 1s; */
      [data-label="animation: spin 1s"]:is(.animation) {
        content: "@keyframes spin { animation: spin 1s; }";
        --animation: spin 1s;
        --theme: { animation: spin 1s; };
        background: url("animation: spin 1s;{}.png");
      }`;
    expect(namespaceAnimations(css, 'app')).toBe(css);
  });

  it('is idempotent across both conversion entry points', async () => {
    const opts = { appName: 'app', scopeRoot: '[data-name="app"]', fetch: globalThis.fetch };
    const css = '@keyframes spin { to { opacity: 1 } } .a { animation: spin 1s }';
    const once = await transpileStyleText(css, opts);
    expect(await transpileStyleText(once, opts)).toBe(once);
    const rule = transpileStyleRule('.a { animation-name: spin }', opts);
    expect(transpileStyleRule(rule, opts)).toBe(rule);
    expect(namespaceAnimations('.a { animation-name: \\5f _qk_app_spin }', 'app')).toBe(
      '.a { animation-name: \\5f _qk_app_spin }',
    );
  });

  it('does not mistake a scoped prefix for an entirely isolated stylesheet', async () => {
    const opts = { appName: 'app', scopeRoot: '.app', fetch: globalThis.fetch };
    const css = '@scope (.app) { .a { color: red } } .outside { color: red }';
    expect(await transpileStyleText(css, opts)).toBe(`@scope (.app) {\n${css}\n}`);
  });

  it.each([
    ['.box { ani\\00006dation: spin 1s; }', '.box { ani\\00006dation: __qk_app_spin 1s; }'],
    ['@\\00006beyframes spin { to { opacity: 1; } }', '@\\00006beyframes __qk_app_spin { to { opacity: 1; } }'],
    ['@\\6b eyframes spin { to { opacity: 1; } }', '@\\6b eyframes __qk_app_spin { to { opacity: 1; } }'],
    ['@ke\\000079frames spin { to { opacity: 1; } }', '@ke\\000079frames __qk_app_spin { to { opacity: 1; } }'],
    ['@\\keyframes spin { to { opacity: 1; } }', '@\\keyframes __qk_app_spin { to { opacity: 1; } }'],
    ['.box { -webkit-ani\\00006dation-name: fade; }', '.box { -webkit-ani\\00006dation-name: __qk_app_fade; }'],
    ['.box { anim\\\nation: spin 1s; }', '.box { anim\\\nation: __qk_app_spin 1s; }'],
    ['.box { anim\\\r\nation: spin 1s; }', '.box { anim\\\r\nation: __qk_app_spin 1s; }'],
    ['.box { anim\\\fation: spin 1s; }', '.box { anim\\\fation: __qk_app_spin 1s; }'],
  ])('handles 6-digit hex and line-continuation escapes: %s', (input, expected) => {
    expect(namespaceAnimations(input, 'app')).toBe(expected);
  });

  it('preserves Tailwind escaped selectors and iconfont PUA escapes without corrupting scanner state', () => {
    const noAnim = '.hover\\:bg-blue-500 .w-1\\/2 .p-\\[10px\\] .\\32 xl\\:block { content: "\\e600\\f001\\a0"; }';
    expect(namespaceAnimations(noAnim, 'app')).toBe(noAnim);

    expect(namespaceAnimations(".content-\\[\\'a\\'\\] { color: red; } .x { animation: spin 1s; }", 'app')).toBe(
      ".content-\\[\\'a\\'\\] { color: red; } .x { animation: __qk_app_spin 1s; }",
    );

    expect(namespaceAnimations('.a\\{b { color: red; } .x { animation: spin 1s; }', 'app')).toBe(
      '.a\\{b { color: red; } .x { animation: __qk_app_spin 1s; }',
    );

    expect(namespaceAnimations('.a { --x: a\\;animation: spin 1s; animation: real 1s; }', 'app')).toBe(
      '.a { --x: a\\;animation: spin 1s; animation: __qk_app_real 1s; }',
    );

    expect(namespaceAnimations('.a { background: url(a[1.png); animation: spin 1s; }', 'app')).toBe(
      '.a { background: url(a[1.png); animation: __qk_app_spin 1s; }',
    );

    expect(namespaceAnimations('\\2d -theme: { animation: spin 1s; }; .b { animation: real 1s; }', 'app')).toBe(
      '\\2d -theme: { animation: spin 1s; }; .b { animation: __qk_app_real 1s; }',
    );
  });

  it('does not rewrite animation pseudo-class selectors before {', () => {
    expect(namespaceAnimations('animation:hover { color: red; }', 'app')).toBe('animation:hover { color: red; }');
    expect(namespaceAnimations('animation:is(.active) { color: red; }', 'app')).toBe(
      'animation:is(.active) { color: red; }',
    );
    expect(namespaceAnimations('animation:hover { animation: spin 1s; }', 'app')).toBe(
      'animation:hover { animation: __qk_app_spin 1s; }',
    );
    expect(namespaceAnimations('-webkit-animation:not(.disabled) { color: blue; }', 'app')).toBe(
      '-webkit-animation:not(.disabled) { color: blue; }',
    );
  });

  it('namespaces animations inside CSS Nesting, @layer, @media, and @supports while respecting custom blocks', () => {
    const css = [
      '@layer utilities { .card { animation: fade 1s; &:hover { animation-name: pulse; } } }',
      '@media (prefers-reduced-motion: no-preference) { @keyframes slide { to { opacity: 1; } } .box { animation: slide 1s; } }',
      '@supports (animation-timeline: scroll()) { .reveal { animation: show 1s; } }',
      '--custom: { @media screen { .ignored { animation: skip 1s; } } };',
      '.after { animation: real 1s; }',
    ].join('\n');

    expect(namespaceAnimations(css, 'app')).toBe(
      [
        '@layer utilities { .card { animation: __qk_app_fade 1s; &:hover { animation-name: __qk_app_pulse; } } }',
        '@media (prefers-reduced-motion: no-preference) { @keyframes __qk_app_slide { to { opacity: 1; } } .box { animation: __qk_app_slide 1s; } }',
        '@supports (animation-timeline: scroll()) { .reveal { animation: __qk_app_show 1s; } }',
        '--custom: { @media screen { .ignored { animation: skip 1s; } } };',
        '.after { animation: __qk_app_real 1s; }',
      ].join('\n'),
    );
  });
});

describe('existing scope boundaries', () => {
  const root = '[data-name="app"]';

  it.each(['', ' \t\n\r\f ', '/* leading */', ' /* a */ /* b */ '])(
    'ignores boundary trivia %j while preserving an already scoped sheet',
    async (trivia) => {
      const css = `@scope (${trivia}${root}${trivia}) { .a { color: red } }`;
      expect(isScopedStyleText(css, root)).toBe(true);
      expect(await transpileStyleText(css, { appName: 'app', scopeRoot: root, fetch: globalThis.fetch })).toBe(css);
    },
  );

  it.each([
    '',
    '   /* only comment */  ',
    '@scope ([data-name="other"]) { .a { color: red } }',
    '@scope ([data-name="app"]) to (.limit) { .a { color: red } }',
    '@scope ([data-name="app"]) { .a { color: red } } .outside { color: red }',
    '.before { color: red } @scope ([data-name="app"]) { .a { color: red } }',
    '@scope ([data-name="app"]) { .a { color: red }',
    '@scope ([data-name="app"]) { .a { color: red } }}',
    '@scope (/* unfinished [data-name="app"]) { .a { color: red } }',
    '@scope (\u00a0[data-name="app"]) { .a { color: red } }',
    '@scope ([data-name="app"]) { .a { content: "unclosed } }',
  ])('does not accept a different or incomplete scope: %s', (css) => {
    expect(isScopedStyleText(css, root)).toBe(false);
  });

  it('preserves selector-internal whitespace and comment-like string contents', () => {
    expect(isScopedStyleText('@scope ( .a .b ) { .x {} }', '.a .b')).toBe(true);
    expect(isScopedStyleText('@scope ( .a .b ) { .x {} }', '.a.b')).toBe(false);
    expect(isScopedStyleText('@scope ( [title="a /* x */ b"] ) { .x {} }', '[title="a /* x */ b"]')).toBe(true);
    expect(isScopedStyleText('@scope ([title="a b"]) { .x {} }', '[title="ab"]')).toBe(false);
    expect(isScopedStyleText('@scope (.a/**/.b) { .x {} }', '.a.b')).toBe(false);
  });

  it('checks every top-level scope block including nested @scope, strings, and escaped braces', () => {
    expect(isScopedStyleText('@scope (.app) { .a {} } @scope ( /* ok */ .app ) { .b {} }', '.app')).toBe(true);
    expect(isScopedStyleText('@scope (.app) { .a {} } @scope (.other) { .b {} }', '.app')).toBe(false);
    expect(
      isScopedStyleText(
        '/* head */ @scope ([data-name="app"]) { @scope (.card) { .a\\{b { content: "}"; } } } /* tail */',
        root,
      ),
    ).toBe(true);
    expect(isScopedStyleText('@sc\\6f pe ([data-name="app"]) { .a { color: red; } }', root)).toBe(true);
  });

  it('handles CSSOM remount rules without double-wrapping', () => {
    const opts = { appName: 'app', scopeRoot: root };
    const scopedRule = `@scope (${root}) { .btn { color: red; animation: __qk_app_spin 1s; } }`;
    expect(isScopedStyleText(scopedRule, root)).toBe(true);
    expect(transpileStyleRule(scopedRule, opts)).toBe(scopedRule);

    const localScopeRule = '@scope (.card) { .title { color: blue; } }';
    expect(isScopedStyleText(localScopeRule, root)).toBe(false);
    expect(transpileStyleRule(localScopeRule, opts)).toBe(`@scope (${root}) { ${localScopeRule} }`);
  });

  it('validates donut scope limits accurately', () => {
    const donutRoot = '[data-qk-scope="app"], [data-qk-portal="app"]';
    const donutLimit = '[data-qk-scope]:not([data-qk-scope="app"])';
    const matching = `@scope (${donutRoot}) to (${donutLimit}) { .a { color: red; } }`;
    const missingLimit = `@scope (${donutRoot}) { .a { color: red; } }`;
    const wrongLimit = `@scope (${donutRoot}) to ([data-name]) { .a { color: red; } }`;

    expect(isScopedStyleText(matching, donutRoot, donutLimit)).toBe(true);
    expect(isScopedStyleText(missingLimit, donutRoot, donutLimit)).toBe(false);
    expect(isScopedStyleText(wrongLimit, donutRoot, donutLimit)).toBe(false);
    expect(isScopedStyleText(matching, donutRoot)).toBe(false);
  });
});
