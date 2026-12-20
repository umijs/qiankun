import { defineConfig, devices } from '@playwright/test';
import { PORTS } from './ports';

const CI = !!process.env.CI;

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  // GitHub ubuntu-24.04 runners have 4 vCPUs; Playwright defaults to 50% (2 workers), which leaves
  // half the runner idle across 150+ lightweight local-server tests.
  workers: CI ? 4 : undefined,
  forbidOnly: CI,
  // retries only on CI: local flakiness must surface immediately instead of being masked
  retries: CI ? 2 : 0,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORTS.main}`,
    trace: 'on-first-retry',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // webkit/firefox run on the full matrix (nightly / pre-release), select via --project
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
  webServer: {
    command: [
      'node servers/serve-all.mjs',
      `fixtures/main/dist:${PORTS.main}`,
      `fixtures/sub-classic:${PORTS['sub-classic']}`,
      `fixtures/sub-esm:${PORTS['sub-esm']}`,
      `fixtures/sub-misbehaving:${PORTS['sub-misbehaving']}`,
      `fixtures/sub-nested/dist:${PORTS['sub-nested']}`,
      `../examples/standalone-sandbox/dist:${PORTS['standalone-sandbox']}`,
      `fixtures/sub-vite/dist:${PORTS['sub-vite']}`,
    ].join(' '),
    url: `http://localhost:${PORTS.main}`,
    reuseExistingServer: !CI,
  },
});
