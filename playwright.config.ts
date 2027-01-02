import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e', testMatch: '**/*.e2e.ts', timeout: 240_000, workers: 1,
  expect: { timeout: 30_000 }, use: { browserName: 'chromium', trace: 'retain-on-failure' },
});
