import { Component, ElementRef, OnDestroy, computed, effect, input, signal, untracked, viewChild } from '@angular/core';
import { loadMicroApp, type MicroApp } from 'qiankun';
import type { MicroAppMeta } from '../apps';
import { type Locale, locale, t } from '../i18n';
import { TrigramComponent } from './trigram.component';

type Theme = 'porcelain' | 'ink';
type Status = 'failed' | 'mounting' | 'mounted';

interface StageProps {
  theme: Theme;
  locale: Locale;
}

interface ContainerInfo {
  name?: string;
  version?: string;
  mountTimes?: string;
  sandbox: boolean;
  styleIsolation: boolean;
}

const idleContainer: ContainerInfo = { sandbox: false, styleIsolation: false };

/** `data-sandbox-cfg` is qiankun's own debug summary of the sandbox it built for this app. */
function readSandboxCfg(raw: string | undefined): Pick<ContainerInfo, 'sandbox' | 'styleIsolation'> {
  if (!raw) return { sandbox: false, styleIsolation: false };

  try {
    const cfg: unknown = JSON.parse(raw);
    if (typeof cfg === 'object' && cfg !== null) {
      const { enabled, styleIsolation } = cfg as { enabled?: boolean; styleIsolation?: boolean };
      return { sandbox: enabled !== false, styleIsolation: styleIsolation === true };
    }

    return { sandbox: cfg === true, styleIsolation: false };
  } catch {
    return { sandbox: false, styleIsolation: false };
  }
}

/**
 * The stage: one micro app at a time, driven by the core `loadMicroApp` API.
 *
 * There is no `@qiankunjs/angular` binding, so what `<MicroApp />` does in the other shells is
 * spelled out here in plain Angular signals and effects. The mapping is worth knowing when
 * copying this into a real Angular host:
 *
 * - mount: an effect watching `app()` and the container element calls `loadMicroApp` with
 *   sandbox and style isolation switched on, after unmounting the previous handle.
 * - loading & failure: `load()` flips `loading` on and `handle.mountPromise` clears it (or
 *   populates `errorMessage` on rejection), avoiding per-mount `loader` closures that cached
 *   generations do not replace on warm remounts.
 * - props: `handle.update(...)` is the `appProps` channel, serialized from `handle.mountPromise`
 *   so changes made while mounting (e.g. during a streamed load) or back-to-back toggles are
 *   delivered in order rather than dropped.
 * - unmount: switching apps unmounts the previous handle first, and `ngOnDestroy` unmounts
 *   whatever is current. Unmount, not unload, so qiankun keeps the generation warm for a
 *   remount, which is what `data-mount-times` in the frame head shows.
 *
 * The shell runs zoneless, so the signals below are the whole state story: promise callbacks
 * from qiankun write them from outside Angular and the template re-renders.
 */
@Component({
  selector: 'app-stage',
  imports: [TrigramComponent],
  templateUrl: './stage.component.html',
  styleUrl: './stage.component.css',
})
export class StageComponent implements OnDestroy {
  readonly app = input.required<MicroAppMeta>();

  protected readonly messages = t;
  protected readonly locale = locale;

  /** the appProps demo toggle; the locale from i18n travels through the same channel */
  protected readonly theme = signal<Theme>('porcelain');

  protected readonly loading = signal(true);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly info = signal<ContainerInfo>(idleContainer);

  protected readonly status = computed<Status>(() =>
    this.errorMessage() !== null ? 'failed' : this.loading() ? 'mounting' : 'mounted',
  );
  protected readonly statusLabel = computed(() => this.messages()[this.status()]);

  private readonly containerRef = viewChild<ElementRef<HTMLElement>>('container');

  /** the mount-order token: only the newest load may touch stage state or claim the container */
  private mountGeneration = 0;
  private handle: MicroApp | null = null;
  private unmountInFlight: Promise<unknown> = Promise.resolve();
  private updating: Promise<unknown> = Promise.resolve();
  private lastSentProps: StageProps | null = null;
  private observer: MutationObserver | undefined;

  constructor() {
    effect(() => {
      const app = this.app();
      const container = this.containerRef()?.nativeElement;
      if (!container) return;
      untracked(() => {
        void this.load(app, container);
      });
    });

    // props channel: theme and locale changes reach the active app through `update`, in place,
    // instead of remounting it. Chaining from `mountPromise` guarantees changes made while an
    // app is still mounting (such as the streamed example) and back-to-back updates are applied
    // in order instead of dropped.
    effect(() => {
      const nextProps: StageProps = { theme: this.theme(), locale: this.locale() };
      const target = untracked(() => this.handle);
      const generation = this.mountGeneration;
      if (!target) return;
      if (
        this.lastSentProps &&
        this.lastSentProps.theme === nextProps.theme &&
        this.lastSentProps.locale === nextProps.locale
      ) {
        return;
      }

      this.lastSentProps = nextProps;
      this.updating = this.updating
        .catch(() => undefined)
        .then(() =>
          target.mountPromise.then(
            () => true,
            () => false,
          ),
        )
        .then((mounted) => {
          if (!mounted || generation !== this.mountGeneration || target !== this.handle) return;
          if (!target.update || target.getStatus() !== 'MOUNTED') return;
          return target.update({ ...nextProps }).catch((error: unknown) => {
            if (generation !== this.mountGeneration || target !== this.handle) return;
            // qiankun unloads the generation when an entered update() rejects, so surface the
            // failure instead of falsely leaving the stage "mounted".
            this.observer?.disconnect();
            this.loading.set(false);
            this.info.set(idleContainer);
            this.errorMessage.set(error instanceof Error ? error.message : String(error));
          });
        });
    });
  }

  ngOnDestroy(): void {
    // leaving the stage unmounts the app; qiankun reclaims its timers, listeners and globals
    this.mountGeneration += 1;
    this.observer?.disconnect();
    this.lastSentProps = null;
    void this.handle?.unmount().catch(() => undefined);
    this.handle = null;
  }

  protected toggleTheme(): void {
    this.theme.update((theme) => (theme === 'porcelain' ? 'ink' : 'porcelain'));
  }

  private async load(app: MicroAppMeta, container: HTMLElement): Promise<void> {
    const generation = (this.mountGeneration += 1);

    this.observer?.disconnect();
    this.info.set(idleContainer);
    this.errorMessage.set(null);
    this.loading.set(true);
    this.lastSentProps = null;

    // one app at a time in the stage: wait for any previous teardown before starting the next load
    const previous = this.handle;
    this.handle = null;
    if (previous) {
      const teardown = previous.unmount().catch(() => undefined);
      this.unmountInFlight = teardown;
      await teardown;
    } else {
      await this.unmountInFlight;
    }
    if (generation !== this.mountGeneration) return;

    // clear leftover dataset markers from prior apps on this shared container so a cold mount or
    // failed entry never inherits stale metadata such as an earlier app's `data-mount-times`
    delete container.dataset['name'];
    delete container.dataset['version'];
    delete container.dataset['sandboxCfg'];
    delete container.dataset['mountTimes'];
    delete container.dataset['instanceId'];

    const initialProps: StageProps = { theme: this.theme(), locale: this.locale() };
    this.lastSentProps = initialProps;
    const handle = loadMicroApp(
      {
        name: app.name,
        entry: app.entry,
        container,
        props: { ...initialProps },
      },
      { sandbox: { styleIsolation: true } },
    );
    this.handle = handle;
    this.updating = handle.mountPromise;

    void handle.mountPromise.then(
      () => {
        if (generation === this.mountGeneration) this.loading.set(false);
      },
      (error: unknown) => {
        if (generation !== this.mountGeneration) return;
        this.observer?.disconnect();
        this.loading.set(false);
        this.info.set(idleContainer);
        this.errorMessage.set(error instanceof Error ? error.message : String(error));
      },
    );

    this.observeContainer(container, generation, app.name);
  }

  /**
   * Reads the sandbox facts straight off the live container qiankun writes into.
   * Attributes only: the micro app's own DOM churn is none of our business.
   */
  private observeContainer(container: HTMLElement, generation: number, appName: string): void {
    const read = (): void => {
      if (generation !== this.mountGeneration) return;
      if (container.dataset['name'] !== appName) return;
      this.info.set({
        name: container.dataset['name'],
        version: container.dataset['version'],
        // qiankun only writes this from the second mount on: seeing it climb proves the remount
        // took the warm path, i.e. the loaded generation was reused instead of refetched
        mountTimes: container.dataset['mountTimes'],
        ...readSandboxCfg(container.dataset['sandboxCfg']),
      });
    };

    read();
    this.observer = new MutationObserver(read);
    this.observer.observe(container, {
      attributes: true,
      attributeFilter: ['data-name', 'data-version', 'data-sandbox-cfg', 'data-mount-times'],
    });
  }
}
