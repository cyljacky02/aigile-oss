// Legacy collecting-card upgrade, parent picking without auto-attach, and workflow editor parity (WEB=react and WEB=public)
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { openDb, react, test } from './server';
import { ok, tokenLogin } from './settings-helpers';

const SHOTS_DIR = process.env.SHOTS_DIR || '';

async function saveShot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, name), fullPage: false });
}

test('collection upgrade & manual parent picking workflow', async ({ page, server }) => {
  test.slow();
  await page.setViewportSize({ width: 1280, height: 800 });

  const join = (await ok(server, null, '/api/join', 'POST', { name: 'Lead', role: 'PO' })) as {
    token: string;
    participant: { participantId: string };
  };
  const lead = join.participant.participantId;
  const call = (p: string, method = 'GET', body?: unknown) => ok(server, join.token, p, method, body);

  const project = ((await call('/api/projects')) as { items: Array<{ id: string }> }).items[0]!;
  const P = encodeURIComponent(project.id);
  const wf = `/api/projects/${P}/workflow`;

  await call(`/api/projects/${P}/flow-v2`, 'PUT', { on: true });
  const baseDef = (await call(wf)) as { revision: number };

  const customStep = (id: string, name: string, dependsOn: string[]) => ({
    id,
    name,
    dependsOn,
    action: 'custom',
    scope: 'card',
    version: 2,
    skipWhen: 'never',
    assignee: { kind: 'person', id: lead },
    approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] },
  });

  const deployFlow = {
    id: 'deploy_flow',
    name: '部署流程',
    isDefault: false,
    emergency: false,
    cardTypes: [],
    steps: [customStep('prep', '準備上線', []), customStep('ship', '正式部署', ['prep'])],
  };
  const workFlow = {
    id: 'work_flow',
    name: '開發流程',
    isDefault: true,
    emergency: false,
    cardTypes: ['工作'],
    after: { title: '部署 {來源卡標題}' },
    steps: [customStep('work', '開發完成', [])],
  };

  // Saving with legacy collection field upgrades cleanly without errors.
  const saved = (await call(wf, 'PUT', {
    mode: 'configured',
    baseRevision: baseDef.revision,
    repositories: [],
    flows: [
      workFlow,
      { ...deployFlow, collection: { stepId: 'prep', late: 'keep', verify: 'none', start: { count: 5 } } },
    ],
  })) as { flows: Array<{ id: string; collection?: unknown } & Record<string, unknown>> };
  const savedDeploy = saved.flows.find(f => f.id === 'deploy_flow');
  expect(savedDeploy?.collection).toBeUndefined();

  // Seed a legacy "collecting" parent card + attached child card directly in the database.
  const legacyParent = (await call('/api/cards', 'POST', {
    project: project.id,
    title: 'v1.0.10 版本部署',
    requestId: 'legacy-parent',
  })) as { cardId: string };
  const legacyChild = (await call('/api/cards', 'POST', {
    project: project.id,
    title: '舊版已掛入的功能卡',
    parent: legacyParent.cardId,
    requestId: 'legacy-child',
  })) as { cardId: string };

  const db = openDb(server);
  try {
    const row = db
      .prepare('SELECT seq FROM cards WHERE project = ? AND title = ?')
      .get(project.id, 'v1.0.10 版本部署') as { seq: number };
    const snap = JSON.stringify({
      ...savedDeploy,
      collection: { stepId: 'prep', late: 'keep', verify: 'none', start: { count: 5 } },
    });
    db.prepare('UPDATE card_flows SET flow_id = ?, snapshot = ?, state = ? WHERE card_seq = ?').run(
      'deploy_flow',
      snap,
      JSON.stringify({ column: '待處理', kind: 'collecting' }),
      row.seq,
    );
  } finally {
    db.close();
  }

  // Open upgraded parent card in browser (Mockups 1 & 3).
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, join.token, `/p/${P}/work#card/${encodeURIComponent(legacyParent.cardId)}`);
  await expect(page.locator('#card-drawer .drawer-body')).toBeVisible({ timeout: 15000 });
  const notice = page.locator('[data-flow-collection-upgraded]');
  await expect(notice).toBeVisible({ timeout: 10000 });
  await expect(page.locator('[data-card-family]')).toContainText(legacyChild.cardId);
  await expect(page.locator('[data-flow-collection]')).toHaveCount(0);
  await expect(page.locator('[data-act="collection-start"]')).toHaveCount(0);
  await saveShot(page, `${react ? 'react' : 'public'}-1-upgraded-parent.png`);

  // Dismiss one-time upgrade notice and verify it stays dismissed on reload.
  await notice.getByRole('button', { name: /知道了|Got it/ }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#card-drawer .drawer-body')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-flow-collection-upgraded]')).toHaveCount(0);

  // Mark deployment prep step done immediately without batch start blocker.
  const markDoneBtn = react
    ? page
        .locator('[data-testid="card-flow-section"] [data-flow-stepbox="prep"]')
        .getByRole('button', { name: /標完成|Mark done/ })
    : page.locator('#card-drawer [data-act="flow-done"][data-step="prep"]');
  await markDoneBtn.click();
  await expect(
    react
      ? page.locator('[data-testid="card-flow-section"] [data-flow-stepbox="ship"]')
      : page.locator('#card-drawer [data-act="flow-done"][data-step="ship"]'),
  ).toBeVisible({ timeout: 10000 });

  // Seed two open parents (older then newer) and a child card (Mockup 2).
  const olderParent = (await call('/api/cards', 'POST', {
    project: project.id,
    title: 'v1.0.9 舊部署卡',
    requestId: 'older-parent',
  })) as { cardId: string };
  await new Promise(r => setTimeout(r, 30));
  const newerParent = (await call('/api/cards', 'POST', {
    project: project.id,
    title: 'v1.0.11 新部署卡',
    requestId: 'newer-parent',
  })) as { cardId: string };
  const child1 = (await call('/api/cards', 'POST', {
    project: project.id,
    title: '子卡先放著不上線',
    requestId: 'child-hold',
  })) as { cardId: string };
  const child2 = (await call('/api/cards', 'POST', {
    project: project.id,
    title: '子卡手動選新部署卡',
    requestId: 'child-pick',
  })) as { cardId: string };

  // Complete child1 -> pick-parent modal opens automatically, newest-first, nothing pre-selected.
  await page.goto(`${server.url}/p/${P}/work#card/${encodeURIComponent(child1.cardId)}`);
  await expect(page.locator('#card-drawer .drawer-body')).toBeVisible({ timeout: 15000 });
  const childDoneBtn = react
    ? page
        .locator('[data-testid="card-flow-section"] [data-flow-stepbox="work"]')
        .getByRole('button', { name: /標完成|Mark done/ })
    : page.locator('#card-drawer [data-act="flow-done"][data-step="work"]');
  // Let the SSE refresh finish before delivering the successful step response.
  // The refresh removes the step component, but the drawer still has to open the picker.
  const releaseResponse = Promise.withResolvers<void>();
  const stepSaved = Promise.withResolvers<void>();
  await page.route(
    `**/api/cards/${child1.cardId}/steps`,
    async route => {
      const response = await route.fetch();
      stepSaved.resolve();
      await releaseResponse.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    await childDoneBtn.click();
    await stepSaved.promise;
    await expect(
      page.locator('#card-drawer').getByRole('button', { name: /選母卡|Pick parent/ }),
    ).toBeVisible();
    await expect(childDoneBtn).toHaveCount(0);
  } finally {
    releaseResponse.resolve();
  }

  const modal = react
    ? page.locator('[data-testid="choose-family-modal"]')
    : page.locator('#family-pick-form');
  await expect(modal).toBeVisible({ timeout: 10000 });
  await expect(modal).toContainText(newerParent.cardId, { timeout: 10000 });
  const textOrder = await modal.innerText();
  expect(textOrder.indexOf(newerParent.cardId)).toBeGreaterThan(-1);
  expect(textOrder.indexOf(olderParent.cardId)).toBeGreaterThan(-1);
  expect(textOrder.indexOf(newerParent.cardId)).toBeLessThan(textOrder.indexOf(olderParent.cardId));
  // 只列部署母卡：已經掛在別張底下的子卡不列；每張母卡帶「已掛 N 張」
  expect(textOrder).not.toMatch(new RegExp(`${legacyChild.cardId}(?![0-9])`));
  expect(textOrder).toMatch(/已掛 1 張|1 attached/);
  await saveShot(page, `${react ? 'react' : 'public'}-2-pick-parent.png`);

  // Choose "hold without parent".
  if (react) {
    await page.locator('[data-testid="family-pick-hold"]').click();
  } else {
    await modal.locator('input[name="ids"][value="_none"]').check();
    await page.locator('button[form="family-pick-form"][type="submit"]').click();
  }
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#card-drawer [data-card-parent]')).toHaveCount(0);

  // Complete child2 -> pick newerParent manually -> attached.
  await page.goto(`${server.url}/p/${P}/work#card/${encodeURIComponent(child2.cardId)}`);
  await expect(page.locator('#card-drawer .drawer-body')).toBeVisible({ timeout: 15000 });
  await childDoneBtn.click();
  await expect(modal).toBeVisible({ timeout: 10000 });
  if (react) {
    await modal
      .locator('li', { hasText: newerParent.cardId })
      .getByRole('button', { name: /選擇|Select/ })
      .click();
  } else {
    await modal.locator(`input[name="ids"][value="${newerParent.cardId}"]`).check();
    await page.locator('button[form="family-pick-form"][type="submit"]').click();
  }
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#card-drawer [data-card-parent]')).toContainText(newerParent.cardId);

  // 母卡的子卡列：做完的子卡尾端灰字「掛在 v1.0.11」
  await call(`/api/cards/${encodeURIComponent(child2.cardId)}`, 'PATCH', {
    status: '已完成',
    statusReason: '測試結案',
  });
  await page.goto(`${server.url}/p/${P}/work#card/${encodeURIComponent(newerParent.cardId)}`);
  await expect(page.locator('#card-drawer .drawer-body')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('[data-card-family] [data-mounted-on]')).toContainText(/v1\.0\.11/, {
    timeout: 10000,
  });

  // Workflow settings editor shows "請人選母卡" and no collection batch fields.
  await page.goto(`${server.url}/p/${P}/settings/workflow`);
  if (react) {
    const editFlowBtn = page.locator('button', { hasText: /編輯流程|Edit workflow/ }).first();
    await expect(editFlowBtn).toBeVisible({ timeout: 10000 });
    await editFlowBtn.click();
    await expect(page.locator('.modal')).toBeVisible({ timeout: 10000 });
    const details = page.locator('[data-testid="workflow-editor-modal"] details.wf-settings');
    await details.locator('summary').click();
    await expect(page.locator('[data-flow-parent-settings]')).toBeVisible();
  } else {
    const editBtn = page.getByRole('button', { name: /^編輯$|^Edit$/ }).first();
    await expect(editBtn).toBeVisible({ timeout: 10000 });
    await editBtn.click();
    const moreBtn = page.locator('[data-flow-more]');
    await expect(moreBtn).toBeVisible({ timeout: 10000 });
    await moreBtn.click();
    await expect(page.locator('.fe-collection-edit')).toHaveCount(0);
    await expect(page.locator('[data-flow-parent-settings]')).toBeVisible();
  }
  await saveShot(page, `${react ? 'react' : 'public'}-3-workflow-settings.png`);
});
