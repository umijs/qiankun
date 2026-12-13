import { expect, type Page, test } from '@playwright/test';

interface KeepAliveMetrics {
  intervalTicks: number;
  windowPings: number;
  docPings: number;
  pauseHooks: number;
  resumeHooks: number;
  resizeZeroEvents: number;
  resizeEvents: Array<{ width: number; height: number }>;
  iframeLoads: number;
}

async function readMetrics(page: Page): Promise<KeepAliveMetrics> {
  return page.evaluate(() => {
    const raw = document.documentElement.getAttribute('data-ka-a-metrics');
    if (!raw) throw new Error('missing data-ka-a-metrics');
    return JSON.parse(raw) as KeepAliveMetrics;
  });
}

/** Deterministic host-timer barrier: proves native timers advance >= 4 ticks (~120ms) while paused app stays at 0. */
async function waitForHostIntervalTicks(page: Page, ticks = 4): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let seen = 0;
        const id = window.setInterval(() => {
          seen += 1;
          if (seen >= count) {
            window.clearInterval(id);
            resolve();
          }
        }, 30);
      }),
    ticks,
  );
}

test.describe('in-place keep-alive (pause / resume)', () => {
  test('preserves iframe, form draft, focus/selection, scrollTop, blocks timers/listeners/global styles while paused, and avoids 0x0 resize collapse', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/');

    // Load A and B into independent stable containers with styleIsolation: false to test stylesheet pausing.
    await page.evaluate(async () => {
      await window.__E2E__.load('sub-keep-alive-a', { sandbox: { styleIsolation: false } }, 'ka-a');
      await window.__E2E__.load('sub-keep-alive-b', { sandbox: { styleIsolation: false } }, 'ka-b');
    });

    await expect(page.getByTestId('ka-a-title')).toBeVisible();
    await expect(page.getByTestId('ka-b-shared-probe')).toBeVisible();
    await expect.poll(async () => (await readMetrics(page)).iframeLoads).toBe(1);
    await expect.poll(async () => (await readMetrics(page)).intervalTicks).toBeGreaterThanOrEqual(2);

    // Control check: while A is active with styleIsolation: false, its global !important red rule affects B.
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="ka-b-shared-probe"]')!).color),
      )
      .toBe('rgb(255, 0, 0)');

    // Pre-disabled theme stylesheet on A must start disabled.
    expect(
      await page.evaluate(() => {
        const el = document.querySelector<HTMLStyleElement>('#ka-a-disabled-theme');
        return el?.sheet?.disabled;
      }),
    ).toBe(true);

    // Populate form draft, set selection, and scroll nested list in A.
    const input = page.getByTestId('ka-a-input');
    await input.fill('draft-keep-alive');
    await page.evaluate(() => {
      const inp = document.querySelector<HTMLInputElement>('[data-testid="ka-a-input"]')!;
      inp.focus();
      inp.setSelectionRange(6, 10);
      const scroller = document.querySelector<HTMLElement>('[data-testid="ka-a-scroller"]')!;
      scroller.scrollTop = 420;
    });

    // Verify window & document listeners fire while active.
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ka-window-ping'));
      document.dispatchEvent(new CustomEvent('ka-doc-ping'));
    });
    const beforePause = await readMetrics(page);
    expect(beforePause.windowPings).toBe(1);
    expect(beforePause.docPings).toBe(1);

    // Pause A!
    const pauseMs = await page.evaluate(() => window.__E2E__.pause('ka-a'));
    expect(pauseMs).toBeLessThan(200);

    // Container must NOT use display:none or 0x0 collapse, and must be inert; body portal hidden+inert.
    const pausedContainerState = await page.evaluate(() => {
      const container = document.getElementById('container-ka-a')!;
      const portal = document.querySelector<HTMLElement>('[data-testid="ka-a-portal"]')!;
      return {
        display: container.style.display,
        contentVisibility: container.style.getPropertyValue('content-visibility'),
        width: container.style.width,
        height: container.style.height,
        inert: container.inert,
        portalHidden: portal.hidden,
        portalInert: portal.inert,
        activeElementInsideA: container.contains(document.activeElement),
      };
    });
    expect(pausedContainerState.display).not.toBe('none');
    expect(pausedContainerState.contentVisibility).toBe('hidden');
    expect(pausedContainerState.width).not.toBe('0px');
    expect(pausedContainerState.height).not.toBe('0px');
    expect(pausedContainerState.inert).toBe(true);
    expect(pausedContainerState.portalHidden).toBe(true);
    expect(pausedContainerState.portalInert).toBe(true);
    expect(pausedContainerState.activeElementInsideA).toBe(false);

    // Global stylesheet from A must be disabled -> B recovers its own green color!
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="ka-b-shared-probe"]')!).color),
      )
      .toBe('rgb(0, 128, 0)');

    // Dynamically appending a style into A while paused must also stay disabled and NOT pollute B!
    await page.evaluate(() => {
      const container = document.getElementById('container-ka-a') as HTMLElement & {
        __injectPausedStyle?: () => void;
      };
      container.__injectPausedStyle?.();
    });
    expect(
      await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="ka-b-dynamic-probe"]')!).color),
    ).toBe('rgb(0, 0, 255)');

    // Snapshot ticks right after pause, advance host intervals + fire window/document events -> ZERO triggers in A!
    const snapshotPaused = await readMetrics(page);
    expect(snapshotPaused.pauseHooks).toBe(1);
    await waitForHostIntervalTicks(page, 4);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ka-window-ping'));
      document.dispatchEvent(new CustomEvent('ka-doc-ping'));
    });
    const afterPausedWait = await readMetrics(page);
    expect(afterPausedWait.intervalTicks).toBe(snapshotPaused.intervalTicks);
    expect(afterPausedWait.windowPings).toBe(snapshotPaused.windowPings);
    expect(afterPausedWait.docPings).toBe(snapshotPaused.docPings);
    expect(afterPausedWait.resizeZeroEvents).toBe(0);

    // Resume A!
    const resumeMs = await page.evaluate(() => window.__E2E__.resume('ka-a'));
    expect(resumeMs).toBeLessThan(200);

    // Verify 100% state preservation: 0 iframe reloads, form value, selection, scrollTop, portal, no 0x0 resize!
    const resumedState = await page.evaluate(() => {
      const container = document.getElementById('container-ka-a')!;
      const inp = document.querySelector<HTMLInputElement>('[data-testid="ka-a-input"]')!;
      const scroller = document.querySelector<HTMLElement>('[data-testid="ka-a-scroller"]')!;
      const portal = document.querySelector<HTMLElement>('[data-testid="ka-a-portal"]')!;
      const disabledTheme = document.querySelector<HTMLStyleElement>('#ka-a-disabled-theme')!;
      return {
        inert: container.inert,
        inputValue: inp.value,
        isFocused: document.activeElement === inp,
        selectionStart: inp.selectionStart,
        selectionEnd: inp.selectionEnd,
        scrollTop: scroller.scrollTop,
        portalHidden: portal.hidden,
        portalInert: portal.inert,
        preDisabledStillDisabled: disabledTheme.sheet?.disabled,
        sharedProbeColor: getComputedStyle(document.querySelector('[data-testid="ka-b-shared-probe"]')!).color,
        dynamicProbeColor: getComputedStyle(document.querySelector('[data-testid="ka-b-dynamic-probe"]')!).color,
      };
    });
    expect(resumedState.inert).toBe(false);
    expect(resumedState.inputValue).toBe('draft-keep-alive');
    expect(resumedState.isFocused).toBe(true);
    expect(resumedState.selectionStart).toBe(6);
    expect(resumedState.selectionEnd).toBe(10);
    expect(resumedState.scrollTop).toBe(420);
    expect(resumedState.portalHidden).toBe(false);
    expect(resumedState.portalInert).toBe(false);
    // Pre-disabled theme sheet must NOT be accidentally enabled on resume!
    expect(resumedState.preDisabledStillDisabled).toBe(true);
    // Both original and paused-inserted active styles are restored on resume.
    expect(resumedState.sharedProbeColor).toBe('rgb(255, 0, 0)');
    expect(resumedState.dynamicProbeColor).toBe('rgb(128, 0, 128)');

    // Timers and window/document listeners recover after resume.
    await expect
      .poll(async () => (await readMetrics(page)).intervalTicks)
      .toBeGreaterThan(afterPausedWait.intervalTicks);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ka-window-ping'));
      document.dispatchEvent(new CustomEvent('ka-doc-ping'));
    });
    const afterResume = await readMetrics(page);
    expect(afterResume.iframeLoads).toBe(1);
    expect(afterResume.resizeZeroEvents).toBe(0);
    expect(afterResume.resumeHooks).toBe(1);
    expect(afterResume.windowPings).toBe(afterPausedWait.windowPings + 1);
    expect(afterResume.docPings).toBe(afterPausedWait.docPings + 1);

    // Direct unmount from paused state must clean up with zero leaks and restore container styles/inert.
    await page.evaluate(() => window.__E2E__.pause('ka-a'));
    await page.evaluate(() => window.__E2E__.unmount('ka-a'));
    const afterUnmountMetrics = await readMetrics(page);
    await waitForHostIntervalTicks(page, 4);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ka-window-ping'));
      document.dispatchEvent(new CustomEvent('ka-doc-ping'));
    });
    const afterUnmountWait = await readMetrics(page);
    expect(afterUnmountWait.intervalTicks).toBe(afterUnmountMetrics.intervalTicks);
    expect(afterUnmountWait.windowPings).toBe(afterUnmountMetrics.windowPings);
    expect(afterUnmountWait.docPings).toBe(afterUnmountMetrics.docPings);

    const containerAfterUnmount = await page.evaluate(() => {
      const container = document.getElementById('container-ka-a')!;
      return {
        inert: container.inert,
        contentVisibility: container.style.getPropertyValue('content-visibility'),
        childCount: container.childNodes.length,
      };
    });
    expect(containerAfterUnmount.inert).toBe(false);
    expect(containerAfterUnmount.contentVisibility).toBe('');
    expect(containerAfterUnmount.childCount).toBe(0);

    await page.evaluate(() => window.__E2E__.unmount('ka-b'));
    expect(errors).toEqual([]);
  });

  test('@qiankunjs/react <MicroApp keepAlive active /> switches tabs in place and unmounts cleanly from paused state', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/react-host.html?keepalive=1');

    await expect(page.getByTestId('ka-a-title')).toBeVisible();
    await expect.poll(async () => (await readMetrics(page)).iframeLoads).toBe(1);

    await page.getByTestId('ka-a-input').fill('react-tab-draft');
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="ka-a-scroller"]')!.scrollTop = 360;
    });

    // Switch to Tab B -> A pauses, B lazy-mounts and is unaffected by A's global red style.
    await page.getByTestId('ka-tab-b').click();
    await expect(page.getByTestId('ka-b-shared-probe')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="ka-b-shared-probe"]')!).color),
      )
      .toBe('rgb(0, 128, 0)');

    // Switch back to Tab A -> A resumes with draft, scrollTop, and 0 iframe reloads.
    await page.getByTestId('ka-tab-a').click();
    await expect(page.getByTestId('ka-a-title')).toBeVisible();
    await expect(page.getByTestId('ka-a-input')).toHaveValue('react-tab-draft');
    await expect
      .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="ka-a-scroller"]')!.scrollTop))
      .toBe(360);
    expect((await readMetrics(page)).iframeLoads).toBe(1);
    expect((await readMetrics(page)).resizeZeroEvents).toBe(0);

    // Switch to Tab B (pausing A) then unmount A directly from paused state.
    await page.getByTestId('ka-tab-b').click();
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="ka-b-shared-probe"]')!).color),
      )
      .toBe('rgb(0, 128, 0)');
    await page.getByTestId('ka-unmount-a').click();
    await expect(page.locator('.ka-container-a')).toHaveCount(0);

    const snapshot = await readMetrics(page);
    await waitForHostIntervalTicks(page, 4);
    expect((await readMetrics(page)).intervalTicks).toBe(snapshot.intervalTicks);
    expect(errors).toEqual([]);
  });
});
