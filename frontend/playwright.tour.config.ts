import { defineConfig, devices } from '@playwright/test';

/**
 * The README screenshot tour: signs in to the real Docker stack (`--profile full`) seeded with the
 * sample cases, and saves the README pictures and the clip of the 3D view to `TOUR_OUT`. It runs
 * only in its own CI workflow, never with `npm run e2e` or `npm run e2e:stack`.
 *
 * Needs `E2E_DEMO_PASSWORD` (the demo users' password), `TOUR_OUT` (an absolute folder) and
 * `TOUR_REVIEW_OUT` (an absolute folder for the Vietnamese review screens, kept apart from the
 * README set);
 * `E2E_BASE_URL` points at the web container (default http://localhost:8088).
 *
 * Everything that changes how a page looks is fixed here: size, language, time zone (the
 * server's, so that dates agree), theme and motion.
 */
export default defineConfig({
  testDir: './e2e-tour',
  outputDir: './test-results/e2e-tour',
  timeout: 900_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8088',
    actionTimeout: 30_000,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'Asia/Ho_Chi_Minh',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
        launchOptions: { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] },
      },
    },
  ],
});
