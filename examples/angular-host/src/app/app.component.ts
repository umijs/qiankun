import { Component, computed, inject } from '@angular/core';
import { appByPath, microApps, siblingShells } from '../apps';
import { locale, t, toggleLocale } from '../i18n';
import { ShellRouter } from '../router';
import { DashboardComponent } from './dashboard.component';
import { StageComponent } from './stage.component';

const loadingTag = { 'esm sandbox': 'esm', classic: 'classic', streamed: 'stream', 'never loads': '404' } as const;

/**
 * The shell: sidebar routes are plain URLs steered through `navigateToUrl`, and the active
 * route decides whether the dashboard or the stage is on screen. Switching apps keeps one
 * stage alive and swaps its `app` input, which is the path worth exercising: the stage
 * unmounts the old app and loads the new one itself.
 */
@Component({
  selector: 'app-root',
  imports: [DashboardComponent, StageComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent {
  protected readonly router = inject(ShellRouter);

  protected readonly apps = microApps;
  protected readonly siblingShells = siblingShells;
  protected readonly messages = t;
  protected readonly locale = locale;
  /** the short form of each loading path, for the tag on the right of a nav item */
  protected readonly loadingTag = loadingTag;

  /** the shell's own route, and what the brand and dashboard entries point at */
  protected readonly home = import.meta.env.BASE_URL;

  protected readonly activeApp = computed(() => appByPath(this.router.path()));

  protected navigate(event: Event, path: string): void {
    event.preventDefault();
    this.router.navigate(path);
  }

  protected toggleLocale(): void {
    toggleLocale();
  }
}
