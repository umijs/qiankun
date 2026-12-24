import { expect, type Page, test } from './test';

type GatesWindow = {
  __HOST_GATES__: {
    events: () => string[];
    clearEvents: () => void;
    armBMount: () => void;
    isBMountEntered: () => boolean;
    resolveBMount: () => void;
    armBUnmount: () => void;
    isBUnmountEntered: () => boolean;
    resolveBUnmount: () => void;
  };
};

type StrictWindow = {
  __STRICT_E2E__: {
    probeSetups: number;
    probeCleanups: number;
    appEvents: string[];
  };
};

async function centerOf(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} boundingBox unavailable`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function hitTestIdAt(page: Page, x: number, y: number): Promise<string | null> {
  return page.evaluate(
    ([cx, cy]) => document.elementFromPoint(cx, cy)?.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
    [x, y],
  );
}

test.describe('@qiankunjs/react host', () => {
  test('serializes development StrictMode double-setup/cleanup so only the final instance survives', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/react-strict-host.html');

    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-props')).toHaveText('label:strict-initial');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:2,update:0,unmount:1');
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(1);

    const strictMetrics = await page.evaluate(() => (window as unknown as StrictWindow).__STRICT_E2E__);
    expect(strictMetrics.probeSetups).toBe(2);
    expect(strictMetrics.probeCleanups).toBe(1);
    expect(strictMetrics.appEvents).toEqual(['mount:a', 'mount-done:a', 'unmount:a', 'mount:a', 'mount-done:a']);

    await page.getByTestId('update-label').click();
    await expect(page.getByTestId('binding-props')).toHaveText('label:strict-updated');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:2,update:1,unmount:1');

    await page.getByTestId('toggle-app').click();
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-binding-a-unmounts', '2');

    await page.getByTestId('toggle-app').click();
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:4,update:1,unmount:3');
    expect(errors).toEqual([]);
  });

  test('handles prop updates, gated rapid B->A mount/unmount races, and unmount cleanup', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/react-host.html');

    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-props')).toHaveText('label:initial');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:1,update:0,unmount:0');

    await page.getByTestId('update-label').click();
    await expect(page.getByTestId('binding-props')).toHaveText('label:updated');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:1,update:1,unmount:0');

    // Case 1: B mount gate suspended -> switch back to A -> release -> A wins with ordered lifecycle
    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.clearEvents();
      (window as unknown as GatesWindow).__HOST_GATES__.armBMount();
    });
    await page.getByTestId('switch-b').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.isBMountEntered()))
      .toBe(true);

    await page.getByTestId('switch-a').click();
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:a',
      'mount:b-start',
    ]);
    await expect(page.getByTestId('binding-title')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.resolveBMount();
    });
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-b-title')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-state', 'unmounted');
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:a',
      'mount:b-start',
      'mount:b-done',
      'unmount:b-start',
      'unmount:b-done',
      'mount:a',
      'mount-done:a',
    ]);

    // Case 2: B unmount gate suspended -> switch A must wait behind B unmount until released
    await page.getByTestId('switch-b').click();
    await expect(page.getByTestId('binding-b-title')).toHaveText('binding-b');
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-state', 'mounted');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('binding-b-ping')));
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-pings', '1');

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.clearEvents();
      (window as unknown as GatesWindow).__HOST_GATES__.armBUnmount();
    });
    await page.getByTestId('switch-a').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.isBUnmountEntered()))
      .toBe(true);
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:b-start',
    ]);
    await expect(page.getByTestId('binding-title')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.resolveBUnmount();
    });
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-b-title')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:b-start',
      'unmount:b-done',
      'mount:a',
      'mount-done:a',
    ]);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('binding-b-ping')));
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-pings', '1');

    // Full unmount cleanup + remount reuse
    const unmountsBeforeToggle = Number((await page.locator('html').getAttribute('data-binding-a-unmounts')) ?? '0');
    await page.getByTestId('toggle-app').click();
    await expect(page.locator('.qiankun-micro-app-wrapper')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-binding-a-unmounts', String(unmountsBeforeToggle + 1));

    await page.getByTestId('toggle-app').click();
    await expect(page.getByTestId('binding-counters')).toHaveText(
      `bootstrap:1,mount:4,update:1,unmount:${unmountsBeforeToggle + 1}`,
    );
    expect(errors).toEqual([]);
  });

  test('loader overlay paints above the positioned micro-app and intercepts pointer hits until mount settles', async ({
    page,
  }) => {
    await page.goto('/react-host.html?gated=1');

    await expect(page.getByTestId('host-loader')).toBeVisible();
    await expect(page.getByTestId('binding-action-btn')).toBeAttached();

    const { x, y } = await centerOf(page, '[data-testid="binding-action-btn"]');
    expect(await hitTestIdAt(page, x, y)).toBe('host-loader');

    await page.mouse.click(x, y);
    await expect(page.getByTestId('binding-clicks')).toHaveText('0');

    await page.getByTestId('resolve-mount').click();
    await expect(page.getByTestId('host-loader')).toHaveCount(0);

    await expect.poll(() => hitTestIdAt(page, x, y)).toBe('binding-action-btn');
    await page.mouse.click(x, y);
    await expect(page.getByTestId('binding-clicks')).toHaveText('1');
  });

  test('errorBoundary overlay paints above the positioned micro-app container', async ({ page }) => {
    await page.goto('/react-host.html?gated=1');

    await expect(page.getByTestId('host-loader')).toBeVisible();
    await expect(page.getByTestId('binding-action-btn')).toBeAttached();
    const { x, y } = await centerOf(page, '.host-app-container');

    await page.getByTestId('reject-mount').click();
    await expect(page.getByTestId('host-error')).toBeVisible();
    expect(await hitTestIdAt(page, x, y)).toBe('host-error');
  });
});

test.describe('@qiankunjs/vue host', () => {
  test('handles appProps updates, gated rapid B->A mount/unmount races, and external unmount cleanup', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto('/vue-host.html');

    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-props')).toHaveText('label:initial');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:1,update:0,unmount:0');

    await page.getByTestId('update-label').click();
    await expect(page.getByTestId('binding-props')).toHaveText('label:vue-updated');
    await expect(page.getByTestId('binding-counters')).toHaveText('bootstrap:1,mount:1,update:1,unmount:0');

    // Case 1: B mount gate suspended -> switch A -> release -> A wins without stale B DOM or listener
    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.clearEvents();
      (window as unknown as GatesWindow).__HOST_GATES__.armBMount();
    });
    await page.getByTestId('switch-b').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.isBMountEntered()))
      .toBe(true);

    await page.getByTestId('switch-a').click();
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:a',
      'mount:b-start',
    ]);
    await expect(page.getByTestId('binding-title')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.resolveBMount();
    });
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.getByTestId('binding-b-title')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-state', 'unmounted');
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:a',
      'mount:b-start',
      'mount:b-done',
      'unmount:b-start',
      'unmount:b-done',
      'mount:a',
      'mount-done:a',
    ]);

    // Case 2: Switch to B, verify live listener side effect, suspend B unmount -> verify A waits -> release
    await page.getByTestId('switch-b').click();
    await expect(page.getByTestId('binding-b-title')).toHaveText('binding-b');
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-state', 'mounted');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('binding-b-ping')));
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-pings', '1');

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.clearEvents();
      (window as unknown as GatesWindow).__HOST_GATES__.armBUnmount();
    });
    await page.getByTestId('switch-a').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.isBUnmountEntered()))
      .toBe(true);
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:b-start',
    ]);
    await expect(page.getByTestId('binding-title')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as GatesWindow).__HOST_GATES__.resolveBUnmount();
    });
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    expect(await page.evaluate(() => (window as unknown as GatesWindow).__HOST_GATES__.events())).toEqual([
      'unmount:b-start',
      'unmount:b-done',
      'mount:a',
      'mount-done:a',
    ]);

    // Switch back to B, trigger Vue v-if unmount, prove real parcel.unmount & external side-effect stop
    await page.getByTestId('switch-b').click();
    await expect(page.getByTestId('binding-b-title')).toHaveText('binding-b');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('binding-b-ping')));
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-pings', '2');

    const unmountsBeforeToggle = Number((await page.locator('html').getAttribute('data-binding-b-unmounts')) ?? '0');
    await page.getByTestId('toggle-app').click();
    await expect(page.getByTestId('binding-b-title')).toHaveCount(0);
    await expect(page.locator('.qiankun-micro-app-wrapper')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-state', 'unmounted');
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-unmounts', String(unmountsBeforeToggle + 1));

    await page.evaluate(() => window.dispatchEvent(new CustomEvent('binding-b-ping')));
    await expect(page.locator('html')).toHaveAttribute('data-binding-b-pings', '2');
    expect(errors).toEqual([]);
  });

  test('loader overlay paints above the positioned micro-app and intercepts pointer hits until mount settles', async ({
    page,
  }) => {
    await page.goto('/vue-host.html?gated=1');

    await expect(page.getByTestId('host-loader')).toBeVisible();
    await expect(page.getByTestId('binding-action-btn')).toBeAttached();

    const { x, y } = await centerOf(page, '[data-testid="binding-action-btn"]');
    expect(await hitTestIdAt(page, x, y)).toBe('host-loader');

    await page.mouse.click(x, y);
    await expect(page.getByTestId('binding-clicks')).toHaveText('0');

    await page.getByTestId('resolve-mount').click();
    await expect(page.getByTestId('host-loader')).toHaveCount(0);

    await expect.poll(() => hitTestIdAt(page, x, y)).toBe('binding-action-btn');
    await page.mouse.click(x, y);
    await expect(page.getByTestId('binding-clicks')).toHaveText('1');
  });

  test('errorBoundary overlay paints above the positioned micro-app container', async ({ page }) => {
    await page.goto('/vue-host.html?gated=1');

    await expect(page.getByTestId('host-loader')).toBeVisible();
    await expect(page.getByTestId('binding-action-btn')).toBeAttached();
    const { x, y } = await centerOf(page, '.host-app-container');

    await page.getByTestId('reject-mount').click();
    await expect(page.getByTestId('host-error')).toBeVisible();
    expect(await hitTestIdAt(page, x, y)).toBe('host-error');
  });

  test('supports default autoSetLoading/autoCaptureError, kebab error-boundary slot, setLoading in update, and unmount errors', async ({
    page,
  }) => {
    // 1. Default loader + wrapperClassName + update setLoading + unmount error
    await page.goto('/vue-host.html?mode=defaults&gated=1');
    await expect(page.locator('.custom-wrapper.qiankun-micro-app-wrapper')).toHaveCount(1);
    await expect(page.locator('.custom-wrapper')).toContainText('loading...');

    await page.getByTestId('resolve-mount').click();
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.locator('.custom-wrapper')).not.toContainText('loading...');

    await page.evaluate(() => {
      (
        window as unknown as { __HOST_GATES__: { enableUpdateSetLoading: () => void } }
      ).__HOST_GATES__.enableUpdateSetLoading();
    });
    await page.getByTestId('update-label').click();
    await expect(page.getByTestId('binding-props')).toHaveText('label:vue-updated');

    await page.evaluate(() => {
      (
        window as unknown as { __HOST_GATES__: { armAUnmountError: (msg: string) => void } }
      ).__HOST_GATES__.armAUnmountError('vue unmount boom');
    });
    await page.getByTestId('switch-empty').click();
    await expect(page.locator('.custom-wrapper')).toContainText('vue unmount boom');

    // 2. Default autoCaptureError on mount rejection
    await page.goto('/vue-host.html?mode=defaults&gated=1');
    await expect(page.locator('.custom-wrapper')).toContainText('loading...');
    await page.getByTestId('reject-mount').click();
    await expect(page.locator('.custom-wrapper')).toContainText('mount failed');

    // 3. Kebab-case #error-boundary slot
    await page.goto('/vue-host.html?mode=kebab&gated=1');
    await page.getByTestId('reject-mount').click();
    await expect(page.getByTestId('host-kebab-error')).toContainText('Kebab:');
    await expect(page.getByTestId('host-kebab-error')).toContainText('mount failed');

    // 4. Bare mode (no wrapper) + uncaught error rethrow
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto('/vue-host.html?mode=bare&gated=1');
    await expect(page.locator('.qiankun-micro-app-wrapper')).toHaveCount(0);
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(1);
    await page.getByTestId('reject-mount').click();
    await expect.poll(() => pageErrors.some((m) => m.includes('mount failed'))).toBe(true);

    // 5. Missing name/entry logs console error and unmounts cleanly
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto('/vue-host.html?mode=missing');
    await expect.poll(() => consoleErrors.some((m) => m.includes('name and entry'))).toBe(true);
    await page.getByTestId('toggle-app').click();
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(0);

    // 6. Bad settings triggers mounting.catch -> ErrorBoundary
    await page.goto('/vue-host.html?mode=bad-settings');
    await expect(page.locator('.custom-wrapper')).toContainText('vue bad settings');

    // 7. Immediate switch before mountMicroApp resolves unmounts A via lifecycle chain and mounts B
    await page.goto('/vue-host.html?mode=immediate-unmount');
    await expect(page.getByTestId('binding-b-title')).toHaveText('binding-b');
    await expect(page.locator('html')).toHaveAttribute('data-binding-a-unmounts', '1');
    // bare-error mode: error is captured when autoCaptureError=true, then toggling autoCaptureError=false clears error UI
    await page.goto('/vue-host.html?mode=bare-error&app=error');
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(1);
    await expect(page.locator('.qiankun-micro-app-wrapper')).toContainText('404');
    await page.getByTestId('disable-auto-capture').click();
    await expect(page.locator('.qiankun-micro-app-wrapper')).not.toContainText('404');
  });

  test('Vue MicroAppLink navigates, replaces, tracks active class, and cleans up on unmount', async ({ page }) => {
    await page.goto('/vue-host.html?mode=links');

    const linkA = page.getByTestId('link-a');
    const linkB = page.getByTestId('link-b-replace');
    await expect(linkA).not.toHaveClass(/is-active/);

    // replace before start() (native replaceState does not fire popstate -> synthetic popstate)
    await linkB.click();
    await expect(linkB).toHaveClass(/is-active/);
    await expect(linkA).not.toHaveClass(/is-active/);
    expect(page.url()).toContain('tab=b');

    // push + replace after start() (single-spa fires popstate synchronously)
    await page.evaluate(() => {
      (window as unknown as { __HOST_GATES__: { startSingleSpa: () => void } }).__HOST_GATES__.startSingleSpa();
    });
    await linkA.click();
    await expect(linkA).toHaveClass(/is-active/);
    await expect(page.getByTestId('click-count')).toHaveText('1');
    expect(page.url()).toContain('tab=a');

    await linkB.click();
    await expect(linkB).toHaveClass(/is-active/);
    await expect(linkA).not.toHaveClass(/is-active/);

    // Unmounting a MicroAppLink inside an unresolved <Suspense> triggers onBeforeUnmount without onMounted
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));
    await expect(page.getByTestId('suspense-fallback')).toHaveText('suspense-loading');
    await page.getByTestId('toggle-suspense-link').click();
    await expect(page.getByTestId('suspense-fallback')).toHaveCount(0);
    expect(pageErrors).toEqual([]);

    await page.getByTestId('toggle-links').click();
    await expect(linkA).toHaveCount(0);
  });
});

test.describe('@qiankunjs/react additional coverage (defaults, errors, MicroAppLink, ui-shared)', () => {
  test('supports default autoSetLoading/autoCaptureError, setLoading in update, unmount errors, and bare mode', async ({
    page,
  }) => {
    // 1. Default loader + wrapperClassName + update setLoading + unmount failure
    await page.goto('/react-host.html?mode=defaults&gated=1');
    await expect(page.locator('.custom-wrapper.qiankun-micro-app-wrapper')).toHaveCount(1);
    await expect(page.locator('.custom-wrapper')).toContainText('loading...');

    await page.getByTestId('resolve-mount').click();
    await expect(page.getByTestId('binding-title')).toHaveText('binding-a');
    await expect(page.locator('.custom-wrapper')).not.toContainText('loading...');

    await page.evaluate(() => {
      (
        window as unknown as { __HOST_GATES__: { enableUpdateSetLoading: () => void } }
      ).__HOST_GATES__.enableUpdateSetLoading();
    });
    await page.getByTestId('update-label').click();
    await expect(page.getByTestId('binding-props')).toHaveText('label:updated');

    // Real unmount failure surfaces in default ErrorBoundary
    await page.evaluate(() => {
      (
        window as unknown as { __HOST_GATES__: { armAUnmountError: (msg: string) => void } }
      ).__HOST_GATES__.armAUnmountError('react unmount boom');
    });
    await page.getByTestId('switch-empty').click();
    await expect(page.locator('.custom-wrapper')).toContainText('react unmount boom');

    // 2. Default ErrorBoundary on mount rejection + unmount while already broken (!unmountableStatuses)
    await page.goto('/react-host.html?mode=defaults&gated=1');
    await page.getByTestId('reject-mount').click();
    await expect(page.locator('.custom-wrapper')).toContainText('mount failed');
    await page.getByTestId('toggle-app').click();
    await expect(page.locator('.custom-wrapper')).toHaveCount(0);

    // 3. Unmount requested while mount is still in flight, then mount rejects -> isReportedMountFailure suppresses duplicate error
    await page.goto('/react-host.html?mode=defaults&gated=1');
    await expect(page.getByTestId('binding-action-btn')).toBeAttached();
    await page.getByTestId('toggle-app').click();
    await page.getByTestId('reject-mount').click();
    await expect(page.locator('.custom-wrapper')).toHaveCount(0);

    // 4. Bare mode (no wrapper) + uncaught error rethrow
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto('/react-host.html?mode=bare&gated=1');
    await expect(page.locator('.qiankun-micro-app-wrapper')).toHaveCount(0);
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(1);
    await page.getByTestId('reject-mount').click();
    await expect.poll(() => pageErrors.some((m) => m.includes('mount failed'))).toBe(true);

    // 5. Missing name/entry + unmount when microApp is undefined
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto('/react-host.html?mode=missing');
    await expect.poll(() => consoleErrors.some((m) => m.includes('name and entry'))).toBe(true);
    await page.getByTestId('toggle-app').click();
    await expect(page.locator('.qiankun-micro-app-container')).toHaveCount(0);

    // 6. Direct ui-shared unmountMicroApp edge cases (non-Error, missing cause, mismatched cause, matching cause)
    const helperResults = await page.evaluate(async () => {
      const gates = (
        window as unknown as {
          __HOST_GATES__: {
            checkUnmountedHelper: (
              status: string,
              error: unknown,
              mountFailure?: unknown,
            ) => Promise<{ threw: boolean; message?: string }>;
          };
        }
      ).__HOST_GATES__;
      const nonError = await gates.checkUnmountedHelper('MOUNTED', 'plain-string');
      const noCause = await gates.checkUnmountedHelper(
        'MOUNTED',
        Object.assign(new Error('not mounted'), { code: 'app-not-mounted' }),
      );
      const causeA = new Error('cause-a');
      const mismatch = await gates.checkUnmountedHelper(
        'MOUNTED',
        Object.assign(new Error('not mounted'), { code: 'app-not-mounted', cause: causeA }),
        undefined,
      );
      const match = await gates.checkUnmountedHelper(
        'MOUNTED',
        Object.assign(new Error('not mounted'), { code: 'app-not-mounted', cause: causeA }),
        causeA,
      );
      return { nonError, noCause, mismatch, match };
    });
    expect(helperResults).toEqual({
      nonError: { threw: true, message: 'plain-string' },
      noCause: { threw: true, message: 'not mounted' },
      mismatch: { threw: true, message: 'not mounted' },
      match: { threw: false },
    });

    // 7. prevMicroApp._unmounting waits for unmountPromise before mounting next
    const waitedPrev = await page.evaluate(() =>
      (
        window as unknown as { __HOST_GATES__: { checkPrevUnmounting: () => Promise<boolean> } }
      ).__HOST_GATES__.checkPrevUnmounting(),
    );
    expect(waitedPrev).toBe(true);

    // 8. Bad settings triggers mounting.catch -> ErrorBoundary
    await page.goto('/react-host.html?mode=bad-settings');
    await expect(page.locator('.custom-wrapper')).toContainText('bad settings');

    // 9. 404 entry rejects loadPromise/bootstrapPromise (observed without duplicate error)
    await page.goto('/react-host.html?mode=load-error');
    await expect(page.locator('.custom-wrapper')).toContainText('404');
  });

  test('React MicroAppLink covers push/replace, active state, modifier/target/protocol guards, and cleanup', async ({
    page,
  }) => {
    await page.goto('/react-host.html?mode=links');

    const linkA = page.getByTestId('link-a');
    const linkB = page.getByTestId('link-b-replace');
    const linkBare = page.getByTestId('link-bare');
    const linkSelf = page.getByTestId('link-self');

    await expect(linkA).toHaveClass('nav-item');
    await expect(linkBare).not.toHaveAttribute('class');

    // Replace before single-spa start() (synthetic popstate updates active class)
    await linkB.click();
    await expect(linkB).toHaveClass(/is-active/);
    expect(page.url()).toContain('tab=b');

    // Start single-spa so history.pushState/replaceState dispatch synchronous popstate
    await page.evaluate(() => {
      (window as unknown as { __HOST_GATES__: { startSingleSpa: () => void } }).__HOST_GATES__.startSingleSpa();
    });

    // Push navigation + activeClassName
    await linkA.click();
    await expect(linkA).toHaveClass(/is-active/);
    await expect(page.getByTestId('click-count')).toHaveText('1');

    // Bare link + target="_self" navigate in-window
    await linkBare.click();
    expect(page.url()).toContain('tab=bare');
    await expect(linkA).not.toHaveClass(/is-active/);

    await linkSelf.click();
    expect(page.url()).toContain('tab=self');

    // Replace after single-spa start() (hits synchronous popstate branch)
    await linkB.click();
    await expect(linkB).toHaveClass(/is-active/);

    // defaultPrevented skips navigation
    await page.getByTestId('toggle-prevent').click();
    await linkA.click();
    expect(page.url()).toContain('tab=b');
    await page.getByTestId('toggle-prevent').click();

    // Modifier keys, non-primary button, target="_blank", download, cross-origin, mailto, and <base target>
    const guardChecks = await page.evaluate(() => {
      const dispatchClick = (testId: string, init: MouseEventInit = {}) => {
        const el = document.querySelector(`[data-testid="${testId}"]`) as HTMLAnchorElement;
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
        // Prevent browser default navigation/download on non-intercepted clicks via capture or after-check
        el.addEventListener(
          'click',
          (e) => {
            if (!e.defaultPrevented) {
              e.preventDefault();
              (el as unknown as { __fellThrough?: boolean }).__fellThrough = true;
            } else {
              (el as unknown as { __fellThrough?: boolean }).__fellThrough = false;
            }
          },
          { once: true },
        );
        el.dispatchEvent(ev);
        return (el as unknown as { __fellThrough?: boolean }).__fellThrough;
      };

      const middleBtn = dispatchClick('link-a', { button: 1 });
      const meta = dispatchClick('link-a', { metaKey: true });
      const alt = dispatchClick('link-a', { altKey: true });
      const ctrl = dispatchClick('link-a', { ctrlKey: true });
      const shift = dispatchClick('link-a', { shiftKey: true });
      const download = dispatchClick('link-download');
      const crossOrigin = dispatchClick('link-cross-origin');
      const mailto = dispatchClick('link-mailto');

      // target="_blank" on anchor (without its own preventDefault)
      const blankAnchor = document.querySelector('[data-testid="link-blank"]') as HTMLAnchorElement;
      const blankTarget = blankAnchor.getAttribute('target');

      // <base target="_blank"> fallback when anchor lacks target
      const base = document.createElement('base');
      base.setAttribute('target', '_blank');
      document.head.appendChild(base);
      const baseTarget = dispatchClick('link-bare');
      base.remove();

      const gates = (
        window as unknown as {
          __HOST_GATES__: {
            checkLinkHelpers: () => {
              emptyHref: boolean;
              invalidDest: boolean;
              invalidCurrent: boolean;
              defaultHrefActive: boolean;
            };
            checkInvalidAnchorNavigate: () => boolean;
          };
        }
      ).__HOST_GATES__;

      return {
        middleBtn,
        meta,
        alt,
        ctrl,
        shift,
        download,
        crossOrigin,
        mailto,
        blankTarget,
        baseTarget,
        helpers: gates.checkLinkHelpers(),
        invalidAnchorPrevented: gates.checkInvalidAnchorNavigate(),
      };
    });

    expect(guardChecks).toEqual({
      middleBtn: true,
      meta: true,
      alt: true,
      ctrl: true,
      shift: true,
      download: true,
      crossOrigin: true,
      mailto: true,
      blankTarget: '_blank',
      baseTarget: true,
      helpers: {
        emptyHref: false,
        invalidDest: false,
        invalidCurrent: false,
        defaultHrefActive: true,
      },
      invalidAnchorPrevented: false,
    });

    // Trigger target="_blank" without user preventDefault on anchor via synthetic click on link-blank after clearing?
    // Already tested via <base target="_blank">, also click link-blank directly
    await page.getByTestId('link-blank').click();

    // Unmount links cleans up subscriptions
    await page.getByTestId('toggle-links').click();
    await expect(linkA).toHaveCount(0);
  });
});
