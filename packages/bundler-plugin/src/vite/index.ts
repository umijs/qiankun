/**
 * @author Kuitos
 * @since 2026-07-05
 */
import { load } from 'cheerio';
import type { IndexHtmlTransformContext, Plugin, UserConfig } from 'vite';

// Mirrors Vite's internal `isCSSRequest` (`CSS_LANGS_RE`) so the CJS output avoids a runtime
// `require('vite')` call (which triggers Vite 5/6's deprecated CJS Node API warning).
const CSS_LANGS_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;
const HTML_ID_RE = /\.html$/;

function hasHtmlInput(input: unknown): boolean {
  if (typeof input === 'string') return HTML_ID_RE.test(input);
  if (Array.isArray(input)) return input.some((item) => typeof item === 'string' && HTML_ID_RE.test(item));
  if (input && typeof input === 'object') {
    return Object.values(input).some((item) => typeof item === 'string' && HTML_ID_RE.test(item));
  }
  return false;
}

/**
 * Vite plugin that makes a Vite app loadable as a qiankun micro app:
 *
 * 1. dev/preview servers respond with permissive CORS headers, so the main app can
 *    fetch the entry html and module graph cross-origin;
 * 2. the built index.html gets its entry module script marked with the `entry`
 *    attribute (same contract as QiankunWebpackPlugin), so the loader picks the
 *    entry deterministically instead of falling back to the last module script;
 * 3. the production entry chunk preserves the micro-app's lifecycle exports (both
 *    named and default exports) so qiankun can import them without window globals.
 *
 * No legacy/SystemJS transformation is involved: qiankun loads Vite apps natively
 * through its ESM sandbox, both in dev and in production builds.
 */
export function qiankun(): Plugin {
  const corsHeaders = { 'Access-Control-Allow-Origin': '*' };
  let appBuild = false;

  return {
    name: 'qiankun',

    config(): UserConfig {
      return {
        server: {
          cors: true,
          headers: corsHeaders,
        },
        preview: {
          cors: true,
          headers: corsHeaders,
        },
      };
    },

    configResolved({ command, build }) {
      appBuild = command === 'build' && !build.lib && !build.ssr;
    },

    options(options) {
      // Vite defaults to false for apps, which lets the bundler drop entry exports.
      // Scope to HTML-entry builds so Worker IIFE or non-HTML environments stay untouched.
      if (appBuild && options.preserveEntrySignatures === false && hasHtmlInput(options.input)) {
        return Object.assign({}, options, { preserveEntrySignatures: 'exports-only' as const });
      }
      return null;
    },

    transform: {
      order: 'post',
      filter: { id: HTML_ID_RE },
      async handler(code, id) {
        if (!appBuild || !id.endsWith('.html')) return null;

        // Vite turns module scripts into side-effect imports in the HTML entry.
        // Collect bundled module script specifiers, skipping styles, Vite helpers, and externals.
        const sources: string[] = [];
        for (const node of this.parse(code).body) {
          if (node.type !== 'ImportDeclaration' || node.specifiers.length) continue;
          const source = node.source.value;
          if (source.startsWith('vite/') || CSS_LANGS_RE.test(source)) continue;

          const resolved = await this.resolve(source, id);
          if (!resolved || resolved.external) continue;

          if (!sources.includes(source)) {
            sources.push(source);
          }
        }
        if (sources.length === 0) return null;

        const lines: string[] = [];
        const bindings = sources.map((source, index) => {
          const binding = `__qiankun_m${index}`;
          lines.push(`import * as ${binding} from ${JSON.stringify(source)};`);
          return binding;
        });

        // Read `default` indirectly via a local key so Rollup 4 does not emit MISSING_EXPORT
        // warnings when a module script only uses named exports.
        lines.push('const __qiankun_default_key = "default";');

        if (sources.length === 1) {
          lines.push(`export * from ${JSON.stringify(sources[0])};`);
          lines.push(`export default ${bindings[0]}[__qiankun_default_key];`);
        } else {
          // Match qiankun's ESM runtime selection (first module in document order whose namespace
          // or default export implements bootstrap/mount/unmount) instead of merging `export *`,
          // which would drop conflicting named exports, let later helper defaults shadow the entry,
          // or expose auxiliary `then` exports as a thenable on the entry chunk.
          lines.push(
            'const __qiankun_is_lc = (o) => !!o && typeof o.bootstrap === "function" && typeof o.mount === "function" && typeof o.unmount === "function";',
          );
          lines.push(
            'const __qiankun_pick = (mods) => { for (const m of mods) { if (__qiankun_is_lc(m)) return m; const d = m[__qiankun_default_key]; if (__qiankun_is_lc(d)) return d; } };',
          );
          lines.push(`export default __qiankun_pick([${bindings.join(', ')}]);`);
        }

        return { code: `${code}\n${lines.join('\n')}`, map: null };
      },
    },

    transformIndexHtml: {
      order: 'post',
      handler(html: string, ctx: IndexHtmlTransformContext) {
        // dev html needs no marking: the ESM engine resolves the entry by its
        // lifecycle exports (vite drops unknown attributes during dev transform anyway)
        const entryChunk = ctx.chunk;
        if (!entryChunk) {
          return html;
        }

        const $ = load(html);
        const moduleScripts = $('script[type="module"][src]');

        if (moduleScripts.length === 0 || moduleScripts.filter('[entry]').length > 0) {
          return html;
        }

        const matched = moduleScripts.filter((_, el) => {
          const src = $(el).attr('src');
          return !!src && src.split(/[?#]/)[0].endsWith(entryChunk.fileName);
        });

        const target = matched.length > 0 ? matched.first() : moduleScripts.last();
        target.attr('entry', '');

        return $.html();
      },
    },
  };
}

export default qiankun;
