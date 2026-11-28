# Style isolation internals

> This page documents the style-rewriting implementation for maintainers. For the user-facing behavior and constraints, see [Style isolation](/concepts/style-isolation).

Style isolation keeps a micro-app's CSS from leaking into the main app or its siblings. In qiankun v3 this is an opt-in, runtime mechanism built on the native CSS [`@scope`](https://developer.mozilla.org/en-US/docs/Web/CSS/@scope) at-rule — not Shadow DOM. When you enable it, every stylesheet a micro-app ships is rewritten so its rules only match inside that app's container.

This page explains what the mechanism does, why it is shaped the way it is, and where its limits are. To turn it on, see [AppConfiguration](/api/configuration) and the how-to at [Enable CSS style isolation](/cookbook/enable-style-isolation).

## What it is

Set `sandbox: { styleIsolation: true }` on an app's configuration and qiankun wraps that app's CSS in an `@scope` block bound to the app container:

```css
@scope ([data-name="your-app"]) {
  /* the app's rules, rewritten */
}
```

The scope root is always `[data-name="<appName>"]`. qiankun stamps every app container with a `data-name` attribute equal to the registered app name, and derives the selector from it. This is not user-customizable — there is no option to pass your own scope root. Because the wrapping happens at the CSS level rather than by mounting the app into a shadow tree, the micro-app's DOM stays in the main document: global libraries, portals, and `document`-level queries continue to work the way the [JS sandbox](/concepts/js-sandbox) expects.

Isolation is one-directional in intent: it prevents a micro-app's declared rules from applying outside its container. It does not sandbox styles the main app or the browser default stylesheet push *into* the micro-app.

```mermaid
flowchart TD
  A["Micro-app CSS"] --> B{"styleIsolation?"}
  B -- off --> C["Applied globally, unchanged"]
  B -- on --> D["Wrapped in @scope<br/>data-name=appName"]
  D --> E["inserted inline style: transform content"]
  D --> F["external link: blob URL swap"]
  D --> G["runtime insertRule: scoped rule"]
  D --> H["mounted style: rewrite innerHTML / textContent"]
```

Style isolation is off by default. Without `sandbox.styleIsolation`, `<style>` and `<link>` nodes receive no scope rewriting; other asset transformations may still apply.

## Inline `<style>`

For an inline `<style>` element, qiankun reads its `textContent`, transforms it, and writes the scoped result back into the same node. Beyond the surrounding `@scope` wrapper, the transform does several things that plain wrapping would get wrong:

- **`@font-face` and `@namespace` are hoisted out** of the `@scope` block and kept global. Scoping a `@font-face` breaks font loading, and `@namespace` must be document-level, so both are lifted back to the top of the sheet.
- **Animation names are renamed.** CSS tokens and declaration semantics identify `@keyframes` (including common vendor prefixes), `animation-name`, and names within the `animation` shorthand. Definitions and literal references receive the same `__qk_<appName>_<name>` prefix without requiring a definition in the current sheet, so cross-sheet references work in either loading order. Strings, escapes, comma lists, and shorthand keywords are handled separately: in `animation: linear 1s linear`, only the second `linear`, the name, is rewritten. Native `@scope` does not isolate global keyframe names.
- **Relative asset URLs use a consistent base.** Initial inline-style insertion and subsequent `innerHTML` / `textContent` updates resolve relative `url(...)` values against the micro-app `entry`. Standalone `createSandbox` users can set `assetBaseURI`; when omitted, the document base URI at transformation time is used. A custom `nodeTransformer` should use the same base.
- **`@import` is recursively inlined.** Each imported sheet is fetched through the app's decorated `fetch`, transformed the same way, and spliced in, deduplicated against a visited set. Relative inline-style imports use the base described above; relative assets and nested imports inside imported sheets resolve against each sheet’s own URL.

Because inlining `@import` can require network round-trips, qiankun clears the `<style>`'s `textContent` synchronously first, then fills in the scoped CSS once everything resolves. That prevents the unscoped source from applying globally during the fetch window.

## External `<link rel="stylesheet">`

Native `@scope` can only wrap CSS text you control, but the browser loads an external stylesheet opaquely — there is no hook to wrap it as it arrives. So under style isolation qiankun stops the browser from loading the `<link>` natively and takes over fetching itself, using what the codebase calls the blob-link approach:

1. Resolve the `href` against the base URL, then **remove the `href` attribute** and stash the original under `data-href`. With no `href`, the browser never loads the unscoped stylesheet.
2. **Fetch the CSS** through the app's decorated `fetch`, then run it through the same `@scope` wrapping transform used for inline styles.
3. **Serve it as a `blob:` URL** on the *same* `<link>` element: the wrapped CSS becomes a `Blob`, and its object URL is set back as the element's `href`.

Unlike the inline-style path, the external stylesheet transform receives the resolved stylesheet URL as its base. Relative `url(...)` and `@import` references are therefore resolved against the external stylesheet URL before the scoped CSS is applied.

Node identity is preserved deliberately — qiankun swaps only the `href`, never the element. That keeps every native `<link>` semantic intact for free: `media`, `disabled`, `title`, and the entry in `document.styleSheets` stay live; the streaming loader's "a pending stylesheet blocks later scripts" bookkeeping still sees a normal pending link whose `load` fires when the blob href lands; and any `onload` / `onerror` handlers an app attaches to a dynamically injected `<link>` keep working.

If the fetch or the transform fails, no blob `href` is ever set — so the element would never emit an event on its own. qiankun manually dispatches an `error` event on the link and **drops the stylesheet** rather than falling back to loading it unscoped. Dropping it is the deliberate choice: a stylesheet that cannot be scoped is not allowed to leak globally.

Transformed sheets are cached by URL and then by app-scope key, and concurrent fetches for the same URL are deduplicated, so the same external stylesheet shared across apps is fetched and transformed only as many times as it has distinct scope roots.

## Runtime CSSOM

Styles inserted programmatically at runtime never pass through the loader, so qiankun intercepts them at the CSSOM level. When style isolation is active, `CSSStyleSheet.prototype.insertRule` is monkey-patched (ref-counted, installed while any style-isolated app is live and removed when the last one unmounts). If the sheet's owning node carries a style-isolation config, the incoming rule text is scoped — wrapped in `@scope`, with the same keyframe renaming — before it reaches the native `insertRule`.

This synchronous path skips rules that are already `@scope`-wrapped and keeps `@font-face` / `@namespace` global, matching the static transform. Definitions and references inserted in separate calls therefore still use the same animation name.

## Replacing mounted style content

The sandbox installs ref-counted `innerHTML` and `textContent` accessors on `HTMLStyleElement.prototype`. Only styles owned by an isolated app pass their assigned content through the shared transformer; host styles and unisolated apps retain native accessors. Empty styles acquire ownership at insertion, and static entry styles can resolve ownership from the actual live node's container without changing the streaming parser.

Internal text commits do not re-enter these accessors. Reassigning the original CSS does not nest `@scope`, and still replaces any existing CSSOM edits. Updates containing `@import` clear the style synchronously first. The pending Text node also serves as the update token, including when the loader moves it from a temporary transform host to the live style. A new assignment cancels the previous request, and an older result cannot overwrite newer content. Terminal disposal cancels pending updates; ordinary unmount retains resources for warm remount. The accessors are restored when the last isolated app unmounts and installed again on remount.

## Preload rewrites

A response preloaded through `<link rel="preload" as="style">` can only be reused by a native stylesheet request. With style isolation enabled, the transpiler consumes the stylesheet through `fetch()` instead, so the original preload would go to waste. qiankun therefore rewrites the link to `as="fetch"` and adds `crossorigin="anonymous"` unless it already uses `use-credentials`, allowing the later `fetch()` to reuse the warm-up response.

Separately, whenever the [ESM sandbox](/concepts/esm-sandbox) is active, qiankun rewrites `rel="modulepreload"` to `rel="preload" as="fetch"` because the engine imports rewritten blob URLs instead of the original module URL. This rewrite does not depend on style isolation. The original modulepreload credentials behavior is preserved through the `crossorigin` setting.

## Requirements and limits

::: warning Requires native CSS `@scope`
The implementation contains no polyfill and no fallback. It relies entirely on the browser supporting the CSS `@scope` at-rule. In a browser without `@scope`, the wrapping rule is inert and styles are not isolated. `@scope` is a recent addition to browsers; verify support against your target matrix before depending on it.
:::

::: warning External sheets must be CORS-fetchable
Because external stylesheets are re-fetched through `fetch` and served as `blob:` URLs, a cross-origin sheet must return proper CORS headers. If it cannot be fetched, qiankun drops it — the stylesheet silently disappears (with a console warning) rather than loading unscoped. Serve micro-app stylesheets with CORS enabled, or the isolated app will render unstyled.
:::

::: info Known edge cases
- **`@font-face` collisions.** Font-face rules are intentionally kept global so fonts load correctly. Two apps that declare the same `font-family` name can therefore collide. Use distinct font-family names per app.
- **Host animation references.** Literal references are renamed without waiting for definitions. An app must provide its own keyframes and cannot implicitly consume an original animation name defined only by the host.
- **Dynamic animation values.** Animation list items containing `var()` / `env()` remain unchanged; custom properties are not rewritten. Direct assignments through `element.style` or existing CSSOM declarations also bypass the transform. Complete CSS text generated in JavaScript is transformed when submitted through a supported entry point.
- **Other mutation paths.** Incremental Text operations on mounted styles, constructed stylesheets, and `adoptedStyleSheets` have no isolation guarantee. Use whole-content `innerHTML` / `textContent` assignments on owned styles. The presence of `@scope` alone does not prove that appended rules are isolated.
:::

::: tip Difference from qiankun 2.x
v3 style isolation is the `@scope` + blob-link mechanism described here, toggled by a single boolean. The 2.x options `sandbox.strictStyleIsolation` and `sandbox.experimentalStyleIsolation` (Shadow DOM based) do not exist in v3. The only knob is `sandbox.styleIsolation`. See [Migrate from qiankun 2.x](/cookbook/migrate-from-2x).
:::

## The public knob

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `sandbox.styleIsolation` | `boolean` | `false` | Enable runtime CSS isolation via `@scope` wrapping. When enabled, all of the micro-app's styles are scoped to its container (`[data-name="<appName>"]`). |

`styleIsolation` is a per-app field inside the `sandbox` object of the app configuration. Pass it as the second argument to [loadMicroApp](/api/load-micro-app):

```ts
import { loadMicroApp } from 'qiankun';

const container = document.getElementById('subapp-viewport');
if (!container) throw new Error('subapp-viewport not found');

const microApp = loadMicroApp(
  {
    name: 'react-app',
    entry: '//localhost:7101',
    container,
  },
  {
    sandbox: { styleIsolation: true },
  },
);
```

For the full field list see [AppConfiguration](/api/configuration); for a task-oriented walkthrough see [Enable CSS style isolation](/cookbook/enable-style-isolation).
