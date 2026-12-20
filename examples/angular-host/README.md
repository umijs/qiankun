# angular host

Angular 22 + Vite 8 host for the qiankun examples: the shell for people whose main application
is Angular. It mounts the same five micro apps as `examples/main` and `examples/vue-host`, but
there is no `@qiankunjs/angular` binding to mount them with, so it drives qiankun's
framework-agnostic core APIs directly. That is the point of the example: everything a binding
would do for you is spelled out once, in `src/app/stage.component.ts`.

- Mounting: the stage component calls `loadMicroApp` in `ngAfterViewInit` (and again whenever
  its `app` input changes, after unmounting the previous handle), with
  `{ sandbox: { styleIsolation: true } }`. The container is an element the component owns and
  hands to qiankun as-is. `ngOnDestroy` unmounts the current handle, so leaving a route
  releases the app and reclaims its timers, listeners and globals.
- Loading and failure: there are no slots to dress, so the `loader` callback of `loadMicroApp`
  drives the veil (or the corner tag for the streamed app), and a rejected `mountPromise`
  renders the mount-failed panel. Both are plain signals the template reads.
- Props: the `appProps` toggle and the shell locale are sent through `handle.update(...)` once
  the app is mounted, which is the same `update` lifecycle channel the bindings expose. The
  Vue micro app echoes what it receives in its footer, so the round trip is visible.
- Routing: `src/router.ts` is a small injectable that holds the current path in a signal. Links
  call `navigateToUrl` from qiankun, and the signal syncs from `popstate` and
  `single-spa:routing-event`. `src/main.ts` calls `start()` before bootstrapping so those
  events exist from the first click. The Angular Router is deliberately not involved: these
  routes only pick which micro app occupies the stage.
- Zoneless: the shell provides `provideZonelessChangeDetection()` and reads signals in
  templates, so qiankun's promise callbacks can write component state directly, with no
  zone.js in between. A zoned Angular host works too; it just needs the usual care that
  callbacks settling into the micro app do not trigger change detection storms in the host.
- Build: `@analogjs/vite-plugin-angular` compiles the components (listed first in
  `vite.config.ts`) and Vite bundles and serves, like every other example. The build script
  runs `ngc --noEmit` first so template and type errors fail the build, the job `vue-tsc`
  does for the Vue shell. `tsconfig.app.json` sets `noEmit: false` because the plugin reads
  the Angular program's emit; the base `tsconfig.json` keeps `noEmit: true` for editors.
- Deliberately slim: like `vue-host` it carries the shared design tokens and the stage frame,
  and no `@qiankunjs/bundler-plugin`, because a host is not a micro app.

Copying this into a real Angular application usually means folding the stage component into
whatever route or layout owns the micro-app area, and registering route-driven apps with
`registerMicroApps` instead of the stage's manual `loadMicroApp` calls when the URL alone
should decide.

Run standalone with `pnpm dev` (http://localhost:7107); the micro apps on 7100-7106 must be
running too, which `pnpm start:example` from the repo root takes care of. Angular 22 needs
Node `^22.22.3 || ^24.15.0 || >=26.0.0` (see `@angular/build` engines), on top of the repo's
own Node requirement.
