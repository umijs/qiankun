import { Component, computed, input } from '@angular/core';
import { t } from '../i18n';

/**
 * The qian trigram (☰) as a live status display: one bar per isolation dimension.
 * A solid (yang) bar means the dimension is active; a broken (yin) bar means off or
 * pending. A mounted, fully isolated app completes the trigram.
 */
@Component({
  selector: 'app-trigram',
  template: `
    <div class="trigram" [title]="title()">
      <div class="bars" aria-hidden="true">
        @for (bar of bars(); track bar.label) {
          @if (bar.on) {
            <span class="bar yang"></span>
          } @else {
            <span class="bar yin"><span></span><span></span></span>
          }
        }
      </div>
      <span class="mono" [class.live]="live()">{{ live() ? messages().isolated + ' · ' + messages().live : onCount() + '/3' }}</span>
    </div>
  `,
  styles: [
    `
      .trigram {
        display: flex;
        align-items: center;
        gap: 12px;
      }

      .bars {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }

      .bar {
        height: 3px;
        width: 28px;
      }

      .yang {
        border-radius: 999px;
        background: var(--success);
      }

      .yin {
        display: flex;
        justify-content: space-between;
      }

      .yin span {
        width: 12px;
        height: 3px;
        border-radius: 999px;
        background: var(--hairline);
      }

      .mono {
        font-family: var(--font-mono);
        font-size: 11px;
        color: var(--ink-soft);
      }

      .mono.live {
        color: var(--success);
      }
    `,
  ],
})
export class TrigramComponent {
  readonly sandbox = input.required<boolean>();
  readonly styles = input.required<boolean>();
  readonly mounted = input.required<boolean>();

  protected readonly messages = t;

  protected readonly bars = computed(() => [
    { on: this.sandbox(), label: t().trigramSandbox },
    { on: this.styles(), label: t().trigramStyles },
    { on: this.mounted(), label: t().trigramMounted },
  ]);

  protected readonly live = computed(() => this.bars().every((bar) => bar.on));

  protected readonly title = computed(() => this.bars().map((bar) => `${bar.label}: ${bar.on ? 'on' : 'off'}`).join(' · '));

  protected readonly onCount = computed(() => this.bars().filter((bar) => bar.on).length);
}
