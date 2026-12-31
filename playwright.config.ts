import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4173/wuwaC/';

export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  workers: 1,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
    launchOptions: {
      // Exercise only the local production build. Art requests must be optional.
      args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    },
  },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
    url: baseURL,
    reuseExistingServer: false,
  },
});
