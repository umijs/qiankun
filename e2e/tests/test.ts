import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Page } from '@playwright/test';
import { PORTS } from '../ports';

const COVERAGE_ENABLED = process.env.E2E_COVERAGE === '1';
const COVERAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.coverage-tmp');
const COVERED_ORIGINS = new Set([
  `http://localhost:${PORTS.main}`,
  `http://localhost:${PORTS['sub-nested']}`,
  `http://localhost:${PORTS['standalone-sandbox']}`,
]);

function isCoveredBundleUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return COVERED_ORIGINS.has(parsed.origin) && parsed.pathname.endsWith('.js');
  } catch {
    return false;
  }
}

interface RawScriptCoverage {
  scriptId: string;
  url: string;
  functions: Array<{
    functionName: string;
    ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
    isBlockCoverage: boolean;
  }>;
}

interface WorkerCoverageState {
  scripts: RawScriptCoverage[];
}

export const test = base.extend<object, { _e2eCoverageWorker: WorkerCoverageState }>({
  _e2eCoverageWorker: [
    async ({}, use, workerInfo) => {
      const state: WorkerCoverageState = { scripts: [] };
      await use(state);

      if (!COVERAGE_ENABLED || state.scripts.length === 0) return;

      mkdirSync(COVERAGE_DIR, { recursive: true });
      writeFileSync(
        join(COVERAGE_DIR, `worker-${workerInfo.workerIndex}-${process.pid}.json`),
        JSON.stringify({ result: state.scripts }),
      );
    },
    { scope: 'worker', auto: true },
  ],

  page: async ({ page, browserName, _e2eCoverageWorker }, use) => {
    if (!COVERAGE_ENABLED || browserName !== 'chromium') {
      await use(page);
      return;
    }

    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    try {
      await use(page);
    } finally {
      try {
        const entries = await page.coverage.stopJSCoverage();
        for (const entry of entries) {
          if (!isCoveredBundleUrl(entry.url)) continue;
          _e2eCoverageWorker.scripts.push({
            scriptId: entry.scriptId,
            url: entry.url,
            functions: entry.functions,
          });
        }
      } catch {
        // Ignore if the page or browser context was already torn down after a test failure.
      }
    }
  },
});

export { expect, type Page };
