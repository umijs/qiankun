import {
  AfterViewInit,
  Component,
  ElementRef,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  computed,
  effect,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { loadMicroApp, type MicroApp } from 'qiankun';
import type { MicroAppMeta } from '../apps';
import { locale, t } from '../i18n';
import { TrigramComponent } from './trigram.component';

type Theme = 'porcelain' | 'ink';
type Status = 'failed' | 'mounting' | 'mounted';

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
 * spelled out here in plain Angular lifecycle hooks. The mapping is worth knowing when copying
 * this into a real Angular host:
 *
 * - mount: `ngAfterViewInit` (and every later `app` change) calls `loadMicroApp` with the
 *   container element this component owns, sandbox and style isolation switched on.
 * - loading: the `loader` callback of `loadMicroApp` is the `#loader` slot.
 * - failure: a rejected `mountPromise` is the `#error-boundary` slot; it also stops the header
 *   from claiming the app mounted.
 * - props: `handle.update(...)` is the `appProps` channel; the toggle and the shell locale both
 *   funnel into it, and only once the app is mounted.
 * - unmount: switching apps unmounts the previous handle first, and `ngOnDestroy` unmounts
 *   whatever is current. Unmount, not unload, so qiankun keeps the generation warm for a
 *   remount, which is what `data-mount-times` in the frame head shows.
 *
 * The shell runs zoneless, so the signals below are the whole state story: the loader callback
 * and the promise handlers write them from outside Angular and the template re-renders.
 */
@Component({
  selector: 'app-stage',
  imports: [TrigramComponent],
  templateUrl: './stage.component.html',
  styleUrl: './stage.component.css',
})
export class StageComponent implements AfterViewInit, OnChanges, OnDestroy {
  readonly app = input.required<MicroAppMeta>();

  protected readonly messages = t;
  protected readonly locale: typeof locale = locale;

  /** the appProps demo toggle; the locale from i18n travels through the same channel */
  protected readonly theme = signal<Theme>('porcelain');

  protected readonly loading = signal(true);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly info = signal<ContainerInfo>(idleContainer);

  protected readonly status = computed<Status>(() =>
    this.errorMessage() !== null ? 'failed' : this.loading() ? 'mounting' : 'mounted',
  );
  protected readonly statusLabel = computed(() => this.messages()[this.status()]);

  private readonly containerRef = viewChild.required<ElementRef<HTMLElement>>('container');

  /** the mount-order token: only the newest load may touch stage state or claim the container */
  private mountGeneration = 0;
  private handle: MicroApp | null = null;
  private observer: MutationObserver | undefined;
  private viewReady = false;

  constructor() {
    // props channel: theme and locale changes reach a mounted app through `update`, in place,
    // instead of remounting it. The guards read untracked so settling into "mounted" does not
    // itself fire an update; a rejected update (app went away mid-flight) is dropped, the next
    // mount replays the current props anyway.
    effect(() => {
      const props: Record<string, unknown> = { theme: this.theme(), locale: this.locale() };
      const handle = untracked(() => {
        if (this.handle === null || this.loading() || this.errorMessage() !== null) return null;
        return this.handle;
      });
      if (!handle) return;
      void handle.update?.(props)?.catch(() => undefined);
    });
  }

  ngAfterViewInit(): void {
    this.viewReady = true;
    void this.load(this.app());
  }

  ngOnChanges(changes: SimpleChanges): void {
    // the first change runs before the view exists; ngAfterViewInit makes that first mount
    if (!this.viewReady || !changes['app']) return;
    void this.load(this.app());
  }

  ngOnDestroy(): void {
    // leaving the stage unmounts the app; qiankun reclaims its timers, listeners and globals
    this.mountGeneration += 1;
    this.observer?.disconnect();
    void this.handle?.unmount().catch(() => undefined);
    this.handle = null;
  }

  protected toggleTheme(): void {
    this.theme.update((theme) => (theme === 'porcelain' ? 'ink' : 'porcelain'));
  }

  private async load(app: MicroAppMeta): Promise<void> {
    const generation = (this.mountGeneration += 1);
    const container = this.containerRef().nativeElement;

    this.observer?.disconnect();
    this.info.set(idleContainer);
    this.errorMessage.set(null);
    this.loading.set(true);

    // one app at a time in the stage: the previous handle goes away before the next one loads
    const previous = this.handle;
    this.handle = null;
    if (previous) {
      try {
        await previous.unmount();
      } catch {
        // a failed unmount has already surfaced through that handle's own promises
      }
    }
    if (generation !== this.mountGeneration) return;

    const props: Record<string, unknown> = { theme: this.theme(), locale: this.locale() };
    const handle = loadMicroApp(
      {
        name: app.name,
        entry: app.entry,
        container,
        props,
        // the loader slot: true while the mount chain runs, false once mounted
        loader: (loading: boolean) => {
          if (generation === this.mountGeneration) this.loading.set(loading);
        },
      },
      { sandbox: { styleIsolation: true } },
    );
    this.handle = handle;

    void handle.mountPromise.then(
      () => {
        if (generation === this.mountGeneration) this.loading.set(false);
      },
      (error: unknown) => {
        if (generation !== this.mountGeneration) return;
        this.loading.set(false);
        this.errorMessage.set(error instanceof Error ? error.message : String(error));
      },
    );

    this.observeContainer(container, generation);
  }

  /**
   * Reads the sandbox facts straight off the live container qiankun writes into.
   * Attributes only: the micro app's own DOM churn is none of our business.
   */
  private observeContainer(container: HTMLElement, generation: number): void {
    const read = (): void => {
      if (generation !== this.mountGeneration) return;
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
