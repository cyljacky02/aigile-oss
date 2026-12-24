import { expect } from '@playwright/test';
import { call, requestId } from './board-helpers';
import { tokenLogin } from './settings-helpers';
import { react, test } from './server';

test('an administrator is a member of the projects they joined, with or without a role, and only of those', async ({
  page,
  server,
}) => {
  test.setTimeout(60_000);
  const admin = await server.post('/api/join', { name: '林志明', role: 'Sponsor' });
  const member = await server.post('/api/join', { name: '陳建宏', role: 'BA' });
  const other = await server.post('/api/join', { name: '王大明', role: 'UX' });
  const adminId = admin.participant.participantId;
  const main = '預設專案';
  await tokenLogin(page, server, admin.token, '/p/main/messages');
  await expect(page.locator('#role-banner')).toBeHidden();
  await page.locator('.topbar .av-btn:visible').click();
  const profile = page.locator('#av-menu .av-head:visible');
  await expect(profile).toContainText('管理員');
  await expect(profile).not.toContainText('Sponsor');

  const create = (name: string) => call(server, admin.token, '/api/projects', 'POST', { name });
  const { id: project, slug } = await create('Testing');
  const { id: outside, slug: outsideSlug } = await create('Outside');
  const memberId = member.participant.participantId;
  const otherId = other.participant.participantId;
  // 管理員留在 Testing（沒設角色），離開 Outside（只剩管理權）
  await call(server, admin.token, '/api/members/matrix', 'PUT', {
    changes: [
      { id: adminId, projects: [main, project] },
      { id: memberId, projects: [main, project, outside] },
      { id: otherId, projects: [project, outside] },
    ],
  });
  const { items } = await call(server, admin.token, '/api/projects');
  const count = (id: string) => items.find((item: { id: string }) => item.id === id).memberCount;
  expect([count(project), count(outside)]).toEqual([3, 2]);
  const listed = async (endpoint: string, id: string) => {
    const result = await call(server, member.token, `${endpoint}?project=${encodeURIComponent(id)}`);
    return (result.members ?? result.items).some(
      (item: { participantId: string }) => item.participantId === adminId,
    );
  };
  for (const endpoint of ['/api/participants', '/api/team-status'])
    expect([await listed(endpoint, project), await listed(endpoint, outside)], endpoint).toEqual([
      true,
      false,
    ]);
  const pending = async () =>
    (await call(server, admin.token, '/api/notifications?status=pending')).items.length;
  const before = await pending();
  // 沒加入的專案 @所有人 不通知管理員；加入的就算沒角色也通知
  for (const [id, expected] of [
    [outside, before],
    [project, before + 1],
  ]) {
    await call(server, member.token, '/api/messages', 'POST', {
      project: id,
      requestId: requestId(),
      audience: 'all',
      text: '[通知] 專案成員測試',
    });
    expect(await pending()).toBe(expected);
  }
  await page.goto(server.url + '/members');
  await page.locator(`[data-pm-proj="${outside}"]`).click();
  await expect(page.locator('.pm-dtitle')).toContainText('2 人');
  await expect(page.locator('.pm-admin-note')).toContainText('管理員 林志明 可以看所有專案');
  await expect(page.locator('.pm-table .c-name').filter({ hasText: '林志明' })).toHaveCount(0);
  await page.locator(`[data-pm-proj="${project}"]`).click();
  await expect(page.locator('.pm-dtitle')).toContainText('3 人');
  await expect(page.locator('.pm-table .c-name').filter({ hasText: '林志明' })).toBeVisible();
  await expect(page.locator('.pm-admin-note')).toHaveCount(0);

  const { cardId } = await call(server, member.token, '/api/cards', 'POST', {
    requestId: requestId(),
    project,
    title: '測試交接對象',
    ownerId: memberId,
  });
  const path = '/p/' + encodeURIComponent(slug || project);
  const mentionable = async (where: string) => {
    await page.goto(server.url + where + '/messages');
    await page.getByRole('button', { name: /提及成員/ }).click();
    const list = page.locator('[role=listbox]:visible');
    await expect(list).toContainText('王大明');
    return list;
  };
  await tokenLogin(page, server, member.token, path + '/messages');
  await expect(await mentionable(path)).toContainText('林志明');
  await expect(await mentionable('/p/' + encodeURIComponent(outsideSlug || outside))).not.toContainText(
    '林志明',
  );
  await page.goto(server.url + path + '/work');
  await page.locator(`[data-card="${cardId}"]:visible`).click();
  if (react) {
    await page.locator('#card-drawer [data-act=compose-open]').click();
    await page.locator('#card-drawer [data-cmode=handover]').click();
  } else {
    await page.locator('#card-drawer').getByRole('button', { name: /^交接/ }).first().click();
  }
  const options = page.locator('#card-drawer [data-ho-to] option');
  await expect(options.filter({ hasText: '王大明' })).toHaveCount(1);
  await expect(options.filter({ hasText: '林志明' })).toHaveCount(1);
});
