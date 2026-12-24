// 管理員設定 › 成員管理（舊 scripts/admin-card-ui-test.js 的成員頁段落，加上挑選面板、依成員、唯讀、離開攔截）
import { expect } from '@playwright/test';
import { react, test } from './server';
import { ok, tokenLogin } from './settings-helpers';

// 只有 React 版有這些畫面；舊版沒有，跑下去會卡到逾時（CI 曾因此超過 40 分鐘）
test.skip(process.env.WEB !== 'react', '舊版沒有這個畫面');

test.use({ actionTimeout: 20_000, locale: 'zh-TW' });

interface Joined {
  token: string;
  participant: { participantId: string };
}
interface Person {
  participantId: string;
  name: string;
  projects: string[];
  projectRoles?: Record<string, string>;
}

test('members-perm: 管理員灰字、分組、加入面板、依成員、唯讀、變更列與離開攔截', async ({ page, server }) => {
  test.setTimeout(900_000);
  const boss = await server.createAdmin();
  const join = async (name: string, role: string) =>
    (await server.post('/api/join', { name, role })) as Joined;
  const mate = await join('陳建宏', 'BA');
  const wang = await join('王大明', 'UX');
  const lin = await join('林小美', 'QA');
  const mateId = mate.participant.participantId;
  const wangId = wang.participant.participantId;
  const me = (await ok(server, boss, '/api/me')) as { participantId: string; projects: string[] };
  const main = me.projects[0]!;
  const pj = ((await ok(server, boss, '/api/projects', 'POST', { name: 'testing' })) as { id: string }).id;
  await ok(server, boss, '/api/members/matrix', 'PUT', {
    changes: [
      { id: mateId, projects: [main, pj] },
      { id: wangId, projects: [main] },
      { id: lin.participant.participantId, projects: [main] },
    ],
  });
  await ok(server, boss, `/api/participants/${mateId}/project-roles`, 'PUT', { roles: { [pj]: 'BA' } });
  const ai = (await ok(server, wang.token, '/api/my-ais', 'POST', {
    projects: [main],
    roleKey: 'PG',
    role: '程式開發',
    name: '大明的助手',
    duties: 'x',
    style: 'x',
    autonomy: 'x',
    mustConfirm: 'x',
    handoff: 'x',
  })) as { participantId: string };
  const person = async (id: string) =>
    ((await ok(server, boss, '/api/participants')) as { items: Person[] }).items.find(
      p => p.participantId === id,
    )!;

  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await tokenLogin(page, server, boss, '/members');
  await page.locator(`[data-pm-proj="${pj}"]`).click();
  const title = page.locator('.pm-dtitle');
  await expect(title).toContainText('testing');
  // 建立專案的管理員有加入，沒設角色也算成員
  await expect(title).toContainText('2 人');
  await expect(page.locator('.pm-admin-note')).toHaveCount(0);
  await expect(page.locator('.pm-table .c-name')).toHaveCount(2);
  await expect(page.locator('.pm-grp-tr').first()).toContainText('人 · 2');

  // 加入面板：勾人後名下 AI 才列在下面；沒有其他變更就直接儲存，可復原
  await page.locator('[data-pm-pick]').click();
  await page.locator(`[data-pm-picksel="${wangId}"]`).check();
  await page.locator(`[data-pm-picksel="${ai.participantId}"]`).check();
  await expect(page.locator('[data-pm-pick-ok]')).toHaveText('加入 2 人');
  await page.locator('[data-pm-pick-ok]').click();
  await expect.poll(async () => (await person(wangId)).projects).toContain(pj);
  await expect.poll(async () => (await person(ai.participantId)).projects).toContain(pj);
  await expect(page.locator('.pm-table')).toContainText('王大明的');
  await page.locator('#toast-act, #toast-undo').click();
  await expect.poll(async () => (await person(wangId)).projects).not.toContain(pj);
  await expect.poll(async () => (await person(ai.participantId)).projects).not.toContain(pj);

  // 依成員：加入專案、詢問名下 AI、變更列逐項、確認框、儲存
  await page.locator('[data-pm-view=byMember]').click();
  await page.locator(`[data-pm-mem="${wangId}"]`).click();
  await page.locator('[data-pm-addopen]').click();
  await page.locator(`[data-pm-addp="${pj}"]`).click();
  await page.locator(`input[name=pm-ai][value="${ai.participantId}"]`).check();
  await page.locator('#pm-ai-ok').click();
  const bar = page.locator('#pm-bar');
  await expect(bar).toContainText('2 項變更');
  await expect(bar).toContainText('王大明加入testing');
  await expect(page.locator(`[data-pm-row="${pj}"], tr:has([data-pm-goto-proj="${pj}"])`)).toContainText(
    '新加入',
  );

  // 離開要攔下
  await page.getByRole('button', { name: /‹ (群組|工作區)/ }).click();
  await expect(page.locator('.confirm-root')).toContainText('還沒儲存');
  await page.locator('.confirm-root').getByRole('button', { name: '取消', exact: true }).click();
  await expect(bar).toBeVisible();

  await page.locator('[data-pm-act=save]').click();
  await expect(page.locator('.pm-impact')).toContainText('王大明：加入 testing');
  await page.getByTestId('confirm-ok').click();
  await expect.poll(async () => (await person(wangId)).projects).toContain(pj);
  await expect(bar).toBeHidden();

  // 移出人類，他的 AI 一起列在「將離開」；復原
  await page.locator(`[data-pm-mem="${wangId}"]`).click();
  await page
    .locator(`[data-pm-row="${pj}"] [data-pm-rm], tr:has([data-pm-goto-proj="${pj}"]) [data-pm-rm]`)
    .click();
  await expect(page.locator('.pm-gone')).toContainText('將離開');
  await page.locator('[data-pm-goto-proj]').first().click();
  await page.locator(`[data-pm-proj="${pj}"]`).click();
  await expect(page.locator('.pm-grp-tr', { hasText: '這次會移出' })).toBeVisible();
  await expect(page.locator('.pm-gone')).toHaveCount(2);
  await page.locator('[data-pm-act=undo]').click();
  await expect(page.locator('.pm-gone')).toHaveCount(0);

  // 唯讀：確認框說明 AI 跟著唯讀
  await page.locator(`[data-pm-ro="${wangId}"]`).click();
  await expect(page.locator('.confirm-root')).toContainText('他名下的 AI 在這個專案也跟著唯讀');
  await page.getByTestId('confirm-ok').click();
  await expect
    .poll(
      async () =>
        ((await ok(server, boss, '/api/projects')) as { readOnly: Record<string, string[]> }).readOnly[pj],
    )
    .toContain(wangId);
  await expect(
    page.locator(
      `[data-pm-row="${ai.participantId}"] .ro-tag, tr:has([data-pm-goto-mem="${ai.participantId}"]) .ro-tag`,
    ),
  ).toBeVisible();

  // 找不到時的清除
  await page.locator('#fb-q-perm').fill('沒有這個人');
  await expect(page.locator('.fb-empty')).toContainText('沒有符合的');
  await page.locator('[data-fb-clear=perm]').first().click();
  await expect(page.locator('.fb-empty')).toHaveCount(0);

  // 帳號與救援：跨專案角色存得進去
  await page.locator('[data-pm-view=byMember]').click();
  await page.locator(`[data-pm-mem="${mateId}"]`).click();
  await page.locator('.pm-detail [data-adm=accounts]').click();
  await expect.poll(() => new URL(page.url()).pathname).toContain('accounts');

  // 帳號頁的跨專案角色：沒存就離開要攔下，儲存後生效
  const crossIds = async () =>
    ((await ok(server, boss, '/api/projects')) as { crossRoleIds: string[] }).crossRoleIds;
  await page
    .locator('.pm-ptable tr, .pm-tr', { hasText: '陳建宏' })
    .first()
    .locator('.c-cross button')
    .click();
  await expect(page.locator('.pm-bar')).toBeVisible();
  await page.getByRole('button', { name: /‹ (群組|工作區)/ }).click();
  await expect(page.locator('.confirm-root')).toContainText('還沒儲存');
  await page.locator('.confirm-root').getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('.pm-bar').getByRole('button', { name: '儲存' }).click();
  if (!react) await page.getByTestId('confirm-ok').click();
  await expect.poll(crossIds).toContain(mateId);

  // 以唯讀加入
  await page.goto(`${server.url}/members`);
  await page.locator(`[data-pm-proj="${pj}"]`).click();
  await page.locator('[data-pm-pick]').click();
  await page.locator(`[data-pm-picksel="${lin.participant.participantId}"]`).check();
  await page.locator('#pm-pick-ro').check();
  await page.locator('[data-pm-pick-ok]').click();
  await expect
    .poll(
      async () =>
        ((await ok(server, boss, '/api/projects')) as { readOnly: Record<string, string[]> }).readOnly[pj],
    )
    .toContain(lin.participant.participantId);

  // 窄版兩層
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto(`${server.url}/members`);
  await expect(page.locator('.pm-split.m-list')).toBeVisible();
  await page.locator(`[data-pm-proj="${pj}"]`).click();
  await expect(page.locator('.pm-list')).toBeHidden();
  await page.locator('[data-pm-back]').click();
  await expect(page.locator('.pm-list')).toBeVisible();
  expect(errors).toEqual([]);
});
