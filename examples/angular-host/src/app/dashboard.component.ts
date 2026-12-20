import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { microApps } from '../apps';
import { locale, t } from '../i18n';
import { ShellRouter } from '../router';

/**
 * The host-side half of the sub apps' window probe: sub apps write
 * `window.__SANDBOX_PROBE__` from inside their sandbox; the host realm must never see it.
 * This interval is the host's own timer, so the host clears it itself on destroy, unlike the
 * leaked in-app timers qiankun reclaims on unmount.
 */
@Component({
  selector: 'app-dashboard',
  templateUrl: './dashboard.component.html',
  styleUrl: './dashboard.component.css',
})
export class DashboardComponent implements OnInit, OnDestroy {
  private readonly router = inject(ShellRouter);

  protected readonly apps = microApps;
  protected readonly messages = t;
  protected readonly locale = locale;

  protected readonly probe = signal(String((window as Window & { __SANDBOX_PROBE__?: unknown }).__SANDBOX_PROBE__));
  protected readonly clean = computed(() => this.probe() === 'undefined');
  protected readonly realmBody = computed(() => t().hostRealmBody.split('{code}'));

  private timer: ReturnType<typeof setInterval> | undefined;

  ngOnInit(): void {
    this.timer = setInterval(() => {
      this.probe.set(String((window as Window & { __SANDBOX_PROBE__?: unknown }).__SANDBOX_PROBE__));
    }, 1500);
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }

  protected navigate(event: Event, path: string): void {
    event.preventDefault();
    this.router.navigate(path);
  }
}
