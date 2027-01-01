import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { navigateToUrl } from 'qiankun';

/**
 * Keep the shell in sync with its links, browser history, and micro-app navigation.
 *
 * There is no Angular binding to provide a link component, so the shell navigates with
 * `navigateToUrl` from qiankun itself: it pushes the URL through single-spa's history patching,
 * and the resulting `single-spa:routing-event` (or a plain `popstate` for back/forward) feeds
 * the path signal the sidebar and stage read. The Angular Router is deliberately not involved:
 * these routes only pick which micro app occupies the stage, the same split the other shells
 * make with their own minimal routers.
 */
@Injectable({ providedIn: 'root' })
export class ShellRouter {
  readonly path = signal(window.location.pathname);

  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    const sync = (): void => {
      this.path.set(window.location.pathname);
    };
    window.addEventListener('popstate', sync);
    window.addEventListener('single-spa:routing-event', sync);
    this.destroyRef.onDestroy(() => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('single-spa:routing-event', sync);
    });
  }

  navigate(url: string): void {
    navigateToUrl(url);
  }

  /** Preserve native browser behaviors (Cmd/Ctrl+click, Shift+click, etc.) on plain anchor links. */
  handleLinkClick(event: MouseEvent, url: string): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    this.navigate(url);
  }
}
