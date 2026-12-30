import { expect, type Page } from '@playwright/test';
import { react, test, type Server } from './server';

test.use({ locale: 'zh-TW', viewport: { width: 1280, height: 800 } });

async function tokenLogin(page: Page, server: Server, token: string, path = '/') {
  await page.goto(`${server.url}/login`);
  await page.evaluate(t => localStorage.setItem('aigile-switch-token', t), token);
  await page.goto(`${server.url}${path}`);
}

async function joinMember(server: Server, name: string, role: string) {
  const res = await fetch(`${server.url}/api/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, role }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { token: string; participant: { participantId: string; name: string } };
}

const SAMPLE_LIGHT = {
  '--bg': '#eef5f0',
  '--surface': '#ffffff',
  '--surface-2': '#e4efe7',
  '--border': '#c5dacb',
  '--text': '#14261c',
  '--muted': '#466152',
  '--primary': '#1f6f4a',
  '--primary-text': '#ffffff',
  '--human-bg': '#dcfce7',
  '--human-text': '#166534',
  '--human-border': '#bbf7d0',
  '--mention': '#166534',
  '--quote-bg': '#f1ead2',
  '--sb-bg': '#153224',
  '--sb-card': '#1c4230',
  '--sb-line': '#24523c',
  '--sb-text': '#ecf7f0',
  '--sb-muted': '#a7cbb7',
  '--sb-active': '#6ee7b7',
  '--sb-bar': '#34d399',
};
const SAMPLE_DARK = {
  '--bg': '#0c1611',
  '--surface': '#13221a',
  '--surface-2': '#1b2f24',
  '--border': '#294435',
  '--text': '#e6f4ec',
  '--muted': '#9ec0ad',
  '--primary': '#34d399',
  '--primary-text': '#06281a',
  '--human-bg': '#123524',
  '--human-text': '#86efac',
  '--human-border': '#1e5238',
  '--mention': '#6ee7b7',
  '--quote-bg': '#222b1e',
  '--sb-bg': '#09110d',
  '--sb-card': '#112018',
  '--sb-line': '#1d3427',
  '--sb-text': '#e6f4ec',
  '--sb-muted': '#9ec0ad',
  '--sb-active': '#6ee7b7',
  '--sb-bar': '#34d399',
};

async function openLookSettings(page: Page) {
  await page.getByTestId('avatar-button').first().click();
  await page.getByRole('menuitem', { name: /個人設定/ }).click();
}

test('ai-custom-style: 個人設定我的風格、請 AI 設計、預覽套用與刪除', async ({ page, server }, testInfo) => {
  const user = await joinMember(server, '林風格', 'PG');

  // 1. 無自有 AI 也無雲端 AI 時：「＋ 請 AI 設計」反灰並引導到「我的 AI」
  await tokenLogin(page, server, user.token);
  await openLookSettings(page);

  await expect(page.getByText('我的風格 0 / 3')).toBeVisible();
  const addBtnDisabled = page.getByTestId('ask-ai-style-btn');
  await expect(addBtnDisabled).toBeDisabled();
  await expect(page.getByText('你還沒有接上任何 AI。到「我的 AI」接一隻就能用。')).toBeVisible();
  await expect(page.getByTestId('go-myai-from-style')).toBeVisible();

  // 2. 有雲端 AI 時（mock aiThemeReady + hasCloudAi + generate）：產生、預覽、套用並儲存
  await page.route('**/api/me', async route => {
    // 網頁會在背景重讀 /api/me；閒置連線剛好被伺服器關掉時重送一次（瀏覽器自己也會這樣做）
    const res = await route.fetch({ maxRetries: 2 });
    const json = await res.json();
    if (json.prefs) {
      json.prefs.aiThemeReady = true;
      json.prefs.hasCloudAi = true;
    }
    await route.fulfill({ response: res, json });
  });
  await page.route('**/api/me/custom-styles', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const json = await res.json();
    json.aiThemeReady = true;
    json.hasCloudAi = true;
    await route.fulfill({ response: res, json });
  });
  await page.route('**/api/me/custom-styles/generate', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: '森林晨霧',
        description: '柔和鼠尾草綠搭配深森側欄',
        prompt: '森林系淺綠護眼，側欄深綠',
        light: SAMPLE_LIGHT,
        dark: SAMPLE_DARK,
        radius: '12px',
        contrast: { text: 13.5, muted: 6.2, primary: 5.9, mention: 6.7 },
        adjusted: true,
        passed: true,
      }),
    });
  });

  await page.reload();
  await openLookSettings(page);

  await page.screenshot({ path: testInfo.outputPath('zh-light-settings.png') });

  const addBtn = page.getByTestId('ask-ai-style-btn');
  await expect(addBtn).toBeEnabled();
  await addBtn.click();

  await expect(page.getByRole('heading', { name: '請 AI 設計風格' })).toBeVisible();
  await page.getByRole('button', { name: '森林系淺綠護眼，側欄深綠' }).click();
  await page.getByRole('button', { name: '產生', exact: true }).click();

  await expect(page.getByText('森林晨霧')).toBeVisible();
  await expect(page.getByText(/已自動微調部分顏色/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('zh-light-ai-modal.png') });

  await page.getByRole('button', { name: '深色', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('zh-dark-ai-preview.png') });

  await page.getByRole('button', { name: '套用並儲存' }).click();
  await expect(page.getByText('我的風格 1 / 3')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-style', /^custom:/);

  // 3. 重整後仍維持自訂風格
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-style', /^custom:/);

  // 4. 刪除正在用的風格會換回預設清爽 ('a')
  await openLookSettings(page);
  await page.getByRole('button', { name: '刪除「森林晨霧」' }).click();
  await page.getByRole('button', { name: '刪掉' }).click();

  await expect(page.getByText('我的風格 0 / 3')).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-style', /^custom:/);
  // 背景還在重讀 /api/me：先停止攔截，不然伺服器關掉後它會連不上
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

void react;
