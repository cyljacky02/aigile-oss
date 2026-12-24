import os from 'node:os';
import { defineConfig } from '@playwright/test';

// 本機不重試（不用重試蓋掉時序問題）；用系統裝的 Chrome，不下載瀏覽器
export default defineConfig({
  testDir: './e2e',
  retries: process.env.CI ? 1 : 0,
  timeout: process.env.AIGILE_TEST_PG_URL ? 90_000 : process.env.CI ? 45_000 : 30_000, // Postgres 模式每支都要先建 schema、直接查庫要開子程序，比 SQLite 慢
  // 單一步驟的等待也要放寬：CI 忙的時候按下儲存超過 5 秒才寫進 Postgres
  expect: { timeout: process.env.AIGILE_TEST_PG_URL ? 15_000 : process.env.CI ? 10_000 : 5_000 },
  workers:
    Number(process.env.PW_WORKERS) ||
    (process.env.CI ? 1 : Math.min(4, Math.max(2, Math.floor(os.availableParallelism() * 0.4)))),
  outputDir: './test-results',
  use: { channel: 'chrome', locale: 'zh-TW', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
});
