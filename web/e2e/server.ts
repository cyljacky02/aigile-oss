// 每支測試自己起伺服器與暫存資料夾，使用已建置的 React 版。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test as base, type Page, type TestInfo } from '@playwright/test';
import { openStageDb, startServer } from '../../scripts/browser-kit.js';
import { removeBrowserFixture, stopChild } from '../../scripts/test-process.js';

/** 直接開這支測試的資料庫（同步；用完 close） */
export const openDb = (server: { dataDir: string }) => openStageDb(server.dataDir);
export const react = true;
export const admin = { name: '王小明', role: 'PO', username: 'amy.wang', password: 'password-123' };

async function call(url: string, body: unknown, token?: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${url} ${response.status} ${JSON.stringify(data)}`);
  return data;
}

export interface Server {
  url: string;
  /** 這支測試自己的暫存資料夾（要直接改資料庫時用） */
  dataDir: string;
  /** 建第一位（管理員），回他的登入碼 */
  createAdmin: () => Promise<string>;
  post: (path: string, body: unknown, token?: string) => ReturnType<typeof call>;
}

async function serve(env: Record<string, string>, use: (server: Server) => Promise<void>, info: TestInfo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-e2e-'));
  const kids: Parameters<typeof stopChild>[0][] = [];
  try {
    const url = await startServer(kids, path.join(dir, 'data'), {
      AIGILE_HOME: path.join(dir, 'home'), // 不寫到真的家目錄
      HOME: path.join(dir, 'home'),
      USERPROFILE: path.join(dir, 'home'),
      ...env,
    });
    const post = (p: string, body: unknown, token?: string) => call(url + p, body, token);
    await use({
      url,
      dataDir: path.join(dir, 'data'),
      post,
      createAdmin: async () => (await post('/api/join', { ...admin, passwordAgain: admin.password })).token,
    });
  } finally {
    // 測試沒過時印出伺服器最後的輸出：500 的原因只在這裡看得到
    if (info.status !== info.expectedStatus)
      for (const child of kids)
        console.log(`--- server output ---\n${(child as { tail?: string }).tail ?? ''}`);
    // Windows 上伺服器還沒真的結束就刪資料夾會 EPERM
    for (const child of kids) await stopChild(child);
    openDb({ dataDir: path.join(dir, 'data') })
      .prepare(
        "DO $$ BEGIN IF current_schema() IS NOT NULL THEN EXECUTE format('DROP SCHEMA %I CASCADE', current_schema()); END IF; END $$",
      )
      .run();
    await removeBrowserFixture(dir);
  }
}

export const test = base.extend<{ env: Record<string, string>; server: Server; other: Server }>({
  env: [{}, { option: true }],
  server: async ({ env }, use, info) => serve(env, use, info),
  /** 第二個空站（備份搬家用）；沒用到不會起 */
  other: async ({ env }, use, info) => serve(env, use, info),
});

export async function passwordLogin(page: Page, username: string, password: string) {
  await page.getByTestId('login-username').fill(username);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-password-submit').click();
}
