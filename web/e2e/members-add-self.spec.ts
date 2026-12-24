// 管理員自己還不是專案成員時，「加入成員」名單最上面列出自己；角色可選可不選
import { expect } from '@playwright/test';
import { sql } from './board-helpers';
import { test } from './server';
import { ok, tokenLogin } from './settings-helpers';

test.skip(process.env.WEB !== 'react', '舊版沒有這個畫面');

test.use({ actionTimeout: 20_000, locale: 'zh-TW', viewport: { width: 1280, height: 800 } });

interface Person {
  participantId: string;
  projects: string[];
  projectRoles?: Record<string, string>;
}

test('members-add-self: 管理員可以不選角色就加入自己，可復原，加入後名單不再列自己', async ({
  page,
  server,
}) => {
  // 不用 PO：早期的 PO／SM 管理員有跨專案角色，不能離開專案
  const boss = (await server.post('/api/join', { name: '王小明', role: 'BA' })).token as string;
  const me = (await ok(server, boss, '/api/me')) as { participantId: string; projects: string[] };
  const pj = (
    (await ok(server, boss, '/api/projects', 'POST', { name: 'testing' })) as {
      id: string;
    }
  ).id;
  // 建專案會自動加入，先離開，只剩管理權
  await ok(server, boss, '/api/members/matrix', 'PUT', {
    changes: [{ id: me.participantId, projects: me.projects }],
  });
  const ai = (await ok(server, boss, '/api/my-ais', 'POST', {
    projects: [me.projects[0]],
    roleKey: 'PG',
    role: '程式開發',
    name: '小明的助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  })) as { participantId: string };
  const self = async () =>
    ((await ok(server, boss, '/api/participants')) as { items: Person[] }).items.find(
      p => p.participantId === me.participantId,
    )!;

  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await tokenLogin(page, server, boss, '/members');
  await page.locator(`[data-pm-proj="${pj}"]`).click();

  const mine = page.locator(`[data-pm-picksel="${me.participantId}"]`);
  const add = page.locator('[data-pm-pick-ok]');
  const role = page.getByTestId('pm-pick-myrole');
  const addSelf = async (withRole: boolean) => {
    await page.locator('[data-pm-pick]').click();
    await expect(page.locator('.pm-pick-list .pm-pick-row').first()).toContainText('你');
    await expect(role).toHaveCount(0);
    await mine.check();
    await expect(add).toBeEnabled(); // 角色不是加入的條件
    await page.locator(`[data-pm-picksel="${ai.participantId}"]`).check(); // 名下的 AI 列在下面可以一起勾
    if (!withRole) return '';
    await role.click();
    const option = page.locator('.ui-sel-pop [role="option"]').nth(1);
    const value = (await option.getAttribute('data-value'))!;
    await option.click();
    return value;
  };

  await addSelf(false);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await add.click();
  await expect.poll(async () => (await self()).projects).toContain(pj);
  expect((await self()).projectRoles?.[pj]).toBeFalsy();
  await expect(page.locator('.pm-table')).toContainText('小明的助手');
  await expect(page.locator('.pm-admin-note')).toHaveCount(0);

  await page.locator('#toast-act, #toast-undo').click();
  await expect.poll(async () => (await self()).projects).not.toContain(pj);
  await expect(page.locator('.pm-admin-note')).toBeVisible();

  // 再加一次，這次不復原：成員表看得到，名單不再列自己
  const second = await addSelf(true);
  await add.click();
  await expect.poll(async () => (await self()).projectRoles?.[pj]).toBe(second);
  await page.locator('[data-pm-pick]').click();
  await expect(page.locator('[data-pm-pick-cancel]')).toBeVisible();
  await expect(mine).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('members-add-self: 跨專案角色的管理員沒加入私人專案時不列為成員，可以加入', async ({ page, server }) => {
  const boss = await server.createAdmin();
  const joined = await server.post('/api/join', { name: '跨區管理員', role: 'BA' });
  const id = joined.participant.participantId as string;
  sql(server, 'UPDATE participants SET is_admin = 1 WHERE id = ?', id);
  await ok(server, boss, '/api/members/matrix', 'PUT', { changes: [{ id, crossRole: true }] });
  const { id: pj } = (await ok(server, boss, '/api/projects', 'POST', {
    name: 'secret',
    visibility: 'private',
  })) as { id: string };
  const projects = async () =>
    ((await ok(server, boss, '/api/participants')) as { items: Person[] }).items.find(
      p => p.participantId === id,
    )!.projects;
  expect(await projects()).not.toContain(pj);

  await tokenLogin(page, server, joined.token, '/members');
  await page.locator(`[data-pm-proj="${pj}"]`).click();
  const names = page.locator('.pm-table .c-name').filter({ hasText: '跨區管理員' });
  await expect(page.locator('.pm-dtitle')).toContainText('1 人');
  await expect(names).toHaveCount(0);
  await page.locator('[data-pm-pick]').click();
  await page.locator(`[data-pm-picksel="${id}"]`).check();
  await page.locator('[data-pm-pick-ok]').click();
  await expect.poll(projects).toContain(pj);
  await expect(names).toHaveCount(1);
  await expect(page.locator('#toast-act, #toast-undo')).toHaveCount(0);
});
