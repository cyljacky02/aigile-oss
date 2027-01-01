// 原 scripts/role-template-lang-ui-test.js：角色範本照介面語言預填（新增 AI 表單、第一次設定引導的第一隻 AI）
import { expect, type Page } from '@playwright/test';
import { ROLES, SETTING_FIELDS } from '../../src/access/roles.ts';
import { react, test } from './server';
import { ok, tokenLogin } from './settings-helpers';

const FIELDS: string[] = SETTING_FIELDS.map((f: { key: string }) => f.key);
type Role = (typeof ROLES)[number];
const PG: Role = ROLES.find((r: Role) => r.key === 'PG')!;
const PO: Role = ROLES.find((r: Role) => r.key === 'PO')!;
const values = (role: Role, language: string) => {
  const source = (language === 'en' ? role.en : role) as unknown as Record<string, string>;
  return Object.fromEntries(['role', ...FIELDS].map(k => [k, source[k]]));
};

const form = (page: Page) =>
  page
    .locator('#ai-form')
    .evaluate(
      (el, keys) =>
        Object.fromEntries(
          keys.map(k => [k, el.querySelector<HTMLInputElement>(`[name="${k}"]`)?.value ?? null]),
        ),
      ['role', ...FIELDS],
    );

async function pickRole(page: Page, native: string, testId: string, key: string) {
  const select = page.locator(native);
  if (!react || (await select.count()))
    return select.evaluate((el: HTMLSelectElement, value) => {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, key);
  await page.getByTestId(testId).click();
  await page.locator(`.ui-sel-pop [role="option"][data-value="${key}"]`).click();
}

test('角色範本照介面語言預填，建好的 AI 存同一個語言', async ({ page, server }) => {
  test.setTimeout(90_000);
  const joined = await ok(server, null, '/api/join', 'POST', { name: 'Alex', role: 'PO' });
  const alex = (await ok(server, null, '/api/auth/code', 'POST', { code: joined.token })).token;
  const myAis = async () => (await ok(server, alex, '/api/my-ais')).items as Record<string, string>[];
  await tokenLogin(page, server, alex);

  for (const language of ['en', 'zh']) {
    const nameOf = (r: Role) => (language === 'en' ? `Alex-${r.en.suffix}` : `Alex的${r.suffix}`);
    await page.evaluate(l => localStorage.setItem('aigile-lang', l), language);
    await page.goto(`${server.url}/my-ai`);
    if (language === 'en') await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    // 舊版的按鈕可能收在別的列裡，直接觸發
    await page.locator('#ai-new, [data-testid="ai-new"]').first().dispatchEvent('click');
    const name = page.locator('#ai-form [name="name"]');
    await expect(name).toHaveValue(nameOf(PO));
    expect(await form(page)).toEqual(values(PO, language));
    await pickRole(page, '#ai-form [name="roleKey"]', 'ai-role-template', 'PG');
    await expect(name).toHaveValue(nameOf(PG));
    expect(await form(page)).toEqual(values(PG, language));
    // 下拉顯示的名稱、五題題目照介面語言
    const shown = react
      ? page.getByTestId('ai-role-template')
      : page.locator('#ai-form [name="roleKey"] option[value="PG"]');
    await expect(shown).toContainText(language === 'en' ? PG.en.option : PG.option);
    const labels = await page.locator('#ai-form .ta-head > span:first-child').allTextContents();
    const trimmed = labels.map(x => x.trim());
    if (language === 'en') {
      expect(trimmed).toHaveLength(FIELDS.length);
      for (const label of trimmed) expect(label).not.toMatch(/[㐀-鿿]/);
    } else expect(trimmed).toEqual(SETTING_FIELDS.map((f: { label: string }) => f.label));

    // 第一次設定引導：跳到「第一隻 AI」，預設 PG
    const me = await ok(server, alex, '/api/me');
    await page.evaluate(id => localStorage.setItem(`aigile-next-steps:${id}`, '1'), me.participantId);
    await page.goto(`${server.url}/hub`);
    await page.locator('[data-next="wizard"]').click();
    for (let step = 0; step < 3; step++) {
      await expect(page.locator('.sw-steps li.on')).toContainText(`${step + 1}.`);
      await page.locator('[data-sw="skip"], [data-sw="next"]').filter({ visible: true }).first().click();
    }
    await expect(page.locator('#sw-ai-name')).toHaveValue(nameOf(PG));
    // 引導預設 PG
    if (react) await expect(page.getByTestId('sw-role')).toHaveAttribute('data-value', 'PG');
    else await expect(page.locator('#sw-role')).toHaveValue('PG');
    if (language === 'en') {
      const option = react ? page.getByTestId('sw-role') : page.locator('#sw-role option[value="PG"]');
      await expect(option).toContainText(PG.en.option);
    }
    await page.locator('[data-sw="ai"]').click();
    await expect.poll(async () => (await myAis()).some(a => a.name === nameOf(PG))).toBe(true);
    const ai = (await myAis()).find(a => a.name === nameOf(PG))!;
    expect(Object.fromEntries(['role', ...FIELDS].map(k => [k, ai[k]]))).toEqual(values(PG, language));
  }

  // 已建好的 AI 不動：英文介面建的那隻照舊是英文
  const english = (await myAis()).find(a => a.name === `Alex-${PG.en.suffix}`)!;
  expect(english.duties).toBe(PG.en.duties);
});
