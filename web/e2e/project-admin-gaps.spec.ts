// 專案管理的 ⋯、專案設定的危險操作與唯讀提示、範本回復預設、邀請連結 QR
import { expect } from '@playwright/test';
import { test } from './server';
import { ok, tokenLogin } from './settings-helpers';

// 只有 React 版有這些畫面；舊版沒有，跑下去會卡到逾時（CI 曾因此超過 40 分鐘）
test.skip(process.env.WEB !== 'react', '舊版沒有這個畫面');

test.use({ actionTimeout: 20_000 });

interface ProjectRow {
  id: string;
  name: string;
  code?: string;
  description?: string;
  archived?: boolean;
}

test('project-admin-gaps: 描述、代號、封存還原、負責人選單、唯讀提示、範本、邀請 QR', async ({
  page,
  server,
}) => {
  test.setTimeout(400_000);
  const boss = await server.createAdmin();
  const lead = (await server.post('/api/join', { name: '林小美', role: 'PG' })) as {
    token: string;
    participant: { participantId: string };
  };
  const leadId = lead.participant.participantId;
  const main = ((await ok(server, boss, '/api/me')) as { projects: string[] }).projects[0]!;
  const pj = ((await ok(server, boss, '/api/projects', 'POST', { name: 'testing' })) as { id: string }).id;
  await ok(server, boss, '/api/members/matrix', 'PUT', {
    changes: [{ id: leadId, projects: [main, pj], leaderOf: [pj] }],
  });
  const project = async () =>
    ((await ok(server, boss, '/api/projects')) as { items: ProjectRow[] }).items.find(p => p.id === pj)!;

  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, boss, '/projects');
  const row = page.locator('.pm-prow', { hasText: 'testing' });
  const menu = async () => row.locator('.pm-more').click();

  await menu();
  await page.locator('[data-pp=description]').click();
  const dialog = page.getByRole('dialog', { name: '一句描述' });
  await expect(dialog.locator('.pn-count')).toHaveText('0 / 40');
  await page.locator('#pn-input').fill('一句話說明');
  await expect(dialog.locator('.pn-count')).toHaveText('5 / 40');
  await page.locator('#pn-input').press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(row.locator('.pm-more')).toBeFocused();
  await expect.poll(async () => (await project()).description).toBe('一句話說明');

  await menu();
  await page.getByRole('menuitem', { name: '改名', exact: true }).click();
  await expect(page.locator('#pn-input')).toHaveValue('testing');
  await page.locator('#pn-input').fill('testing2');
  await page.locator('[data-pn="1"]').click();
  await expect.poll(async () => (await project()).name).toBe('testing2');
  await menu();
  await page.getByRole('menuitem', { name: '改名', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#pn-input')).toHaveCount(0);

  await menu();
  await page.locator('[data-pp=code]').click();
  await page.locator('#pn-input').fill('abcd');
  await page.locator('[data-pn="1"]').click();
  await expect.poll(async () => (await project()).code).toBe('ABCD');

  await menu();
  await page.getByRole('menuitem', { name: '封存…' }).click();
  await page.getByTestId('confirm-ok').click();
  await expect.poll(async () => (await project()).archived).toBe(true);
  await row.getByRole('button', { name: '還原' }).click();
  await expect.poll(async () => (await project()).archived).toBeFalsy();

  // 專案設定：危險操作
  await page.goto(`${server.url}/p/${encodeURIComponent(pj)}/settings/basics`);
  await page.locator('[data-settings-archive]').click();
  await page.getByTestId('confirm-ok').click();
  await expect.poll(async () => (await project()).archived).toBe(true);
  await ok(server, boss, `/api/projects/${encodeURIComponent(pj)}/unarchive`, 'POST', {});

  // 卡片範本回復預設
  const templates = `/api/projects/${encodeURIComponent(pj)}/card-templates`;
  const first = async () =>
    (
      (await ok(server, boss, templates)) as { templates: { id: string; name: string; builtin?: boolean }[] }
    ).templates.find(t => t.builtin)!;
  const original = await first();
  await ok(server, boss, `${templates}/${encodeURIComponent(original.id)}`, 'PATCH', { name: '改過的名字' });
  await page.goto(`${server.url}/p/${encodeURIComponent(pj)}/settings/templates`);
  await page.locator('.ctpl-row-main', { hasText: '改過的名字' }).click();
  await page.locator('#ctpl-restore').click();
  await expect.poll(async () => (await first()).name).toBe(original.name);

  // 邀請連結視窗有 QR（元件載不到時顯示替代說明）
  await page.goto(`${server.url}/admin/roster`);
  await page.locator('[data-workspace-roster-panel]').getByRole('button', { name: '邀請新的人 ›' }).click();
  await page.locator('[data-pm-invite]').click();
  await page.locator('#inv-new input[name=name]').fill('新朋友');
  await page.locator('#inv-new button[type=submit], button[form=inv-new][type=submit]').click();
  await expect(page.locator('#inv-url')).toContainText('http');
  await expect(page.locator('.qr img').or(page.getByText('QR Code 元件載入失敗'))).toBeVisible();
  await page.keyboard.press('Escape');

  // 專案負責人版 ⋯
  await tokenLogin(page, server, lead.token, '/projects');
  await page.locator('.pm-prow', { hasText: 'testing' }).locator('.pm-more').click();
  await expect(page.locator('.pm-more-menu .pm-off')).toContainText('只有管理員');
  await expect(page.locator('[data-pp=code]')).toHaveCount(0);
  await expect(page.locator('.pm-lead-note')).toContainText('專案負責人能做');
  await page.locator('[data-pp=members]').click();
  await expect.poll(() => new URL(page.url()).pathname).toContain('/settings/membership');

  // 唯讀提示
  await page.goto(`${server.url}/p/${encodeURIComponent(main)}/settings/basics`);
  await expect(page.locator('.settings-read-only')).toContainText('只能看：要改請找專案負責人');
  await expect(page.locator('[data-settings-archive]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
