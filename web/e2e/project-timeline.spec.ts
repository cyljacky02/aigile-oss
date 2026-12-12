import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { call, sql } from './board-helpers';
import { noHScroll, request, tokenLogin } from './settings-helpers';
import { test } from './server';

test.use({ timezoneId: 'Asia/Taipei' });

test('timeline packs close release labels and remembers the card sort', async ({ page, server }) => {
  const token = await server.createAdmin();
  const me = await call(server, token, '/api/me');
  const project = '預設專案';
  const create = async (title: string, start: string, parent?: string, archived = false) => {
    const card = await call(server, token, '/api/cards', 'POST', {
      title,
      project,
      parent,
      type: '工作',
      requestId: title,
    });
    sql(
      server,
      'UPDATE cards SET created_at = ?, done_at = ?, status = ? WHERE seq = ?',
      new Date(`${start}+08:00`).toISOString(),
      null,
      archived ? '已封存' : '進行中',
      Number(card.legacyId.slice(2)) - 100,
    );
    return { id: card.cardId as string, seq: Number(card.legacyId.slice(2)) - 100 };
  };
  for (const [version, end] of [
    ['2.0.5', '2026-12-07T08:00:00'],
    ['2.0.6', '2026-12-08T22:00:00'],
    ['2.0.7', '2026-12-09T00:00:00'],
    ['2.0.8', '2026-12-09T02:00:00'],
    ['2.0.9', '2026-12-09T04:00:00'],
    ['2.0.10', '2026-12-10T10:00:00'],
    ['2.0.11', '2026-12-10T19:00:00'],
  ]) {
    const release = await create(`${version} 上版｜功能與修正`, '2026-12-06T11:00:00');
    const child = await create(`${version} 發布驗證`, '2026-12-07T11:00:00', release.id);
    const releaseDetails = await call(server, token, `/api/cards/${release.id}`);
    const childDetails = await call(server, token, `/api/cards/${child.id}`);
    await call(server, token, `/api/cards/${release.id}/release`, 'PUT', {
      version: releaseDetails.version,
      isRelease: true,
    });
    await call(server, token, `/api/cards/${child.id}/release`, 'PUT', {
      version: childDetails.version,
      releaseCardId: release.id,
    });
    sql(
      server,
      "UPDATE cards SET done_at = ?, status = '已完成' WHERE seq IN (?, ?)",
      new Date(`${end}+08:00`).toISOString(),
      release.seq,
      child.seq,
    );
  }
  const open = await create('進行中母卡', '2026-12-09T10:00:00');
  const older = await create('較早的子卡', '2026-12-09T12:00:00', open.id);
  const newer = await create('較新的子卡', '2026-12-10T08:00:00', open.id);
  const archived = await create('已封存的卡', '2026-12-08T08:00:00', undefined, true);
  sql(
    server,
    'INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, state, set_by, at) VALUES (?, ?, 1, ?, ?, ?, ?)',
    archived.seq,
    'test',
    '{}',
    JSON.stringify({ column: '進行中' }),
    me.participantId,
    '2026-12-08T00:00:00.000Z',
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.setFixedTime(new Date('2026-12-11T10:30:00+08:00'));
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, token, '/p/main/work');
  await page.getByTestId('nav-timeline').click();
  const chart = page.getByTestId('timeline-page');
  await chart.getByRole('button', { name: '近 2 週' }).click();
  await expect(chart.locator('.timeline-row').filter({ hasText: '未排版本' })).toHaveCount(1);
  await expect(chart.locator('[data-timeline-unscheduled]')).toHaveCount(0);
  const clusterBtn = chart.locator('.timeline-cluster-btn').first();
  await expect(clusterBtn).toBeVisible();
  await expect(clusterBtn).toContainText('個版本');
  await clusterBtn.click();
  const clusterMenu = chart.locator('.timeline-cluster-menu');
  await expect(clusterMenu).toBeVisible();
  await expect(clusterMenu).toContainText('2.0.9');
  await page.keyboard.press('Escape');
  await expect(clusterMenu).toHaveCount(0);
  expect(await noHScroll(page)).toBe(true);
  const archiveToggle = chart.getByRole('checkbox', { name: '顯示封存' });
  const sort = chart.getByRole('combobox', { name: '排序' });
  expect(Math.abs((await sort.boundingBox())!.y - (await archiveToggle.boundingBox())!.y)).toBeLessThan(16);
  const rowIds = () =>
    chart
      .locator('.timeline-row [role="button"][aria-label]')
      .evaluateAll(nodes =>
        nodes
          .filter(node => !node.hasAttribute('aria-expanded'))
          .map(node => node.getAttribute('aria-label')?.split(' ')[0]),
      );
  await expect(chart.getByRole('button', { name: /已封存的卡/ })).toHaveCount(0);
  expect((await rowIds()).slice(0, 3)).toEqual([open.id, newer.id, older.id]);
  await archiveToggle.check();
  expect(await rowIds()).toContain(archived.id);
  await sort.selectOption('oldest');
  const ordered = await rowIds();
  expect(ordered.slice(ordered.indexOf(open.id), ordered.indexOf(open.id) + 3)).toEqual([
    open.id,
    older.id,
    newer.id,
  ]);
  await page.reload();
  await expect(sort).toHaveValue('oldest');
  await expect(archiveToggle).not.toBeChecked();
});

test('timeline shows releases and submission waits, exports PNG, and is desktop-only in the installed app', async ({
  page,
  server,
}) => {
  const token = await server.createAdmin();
  const me = await call(server, token, '/api/me');
  const project = '預設專案';
  const create = (title: string, parent?: string) =>
    call(server, token, '/api/cards', 'POST', { title, project, parent, type: '工作', requestId: title });
  const release = await create('2.0.11');
  const child = await create('已提交子卡', release.cardId);
  const open = await create('正在開發的卡');
  const releaseDetails = await call(server, token, `/api/cards/${release.cardId}`);
  await call(server, token, `/api/cards/${release.cardId}/release`, 'PUT', {
    version: releaseDetails.version,
    isRelease: true,
  });
  await call(server, token, `/api/cards/${child.cardId}/release`, 'PUT', {
    version: child.version,
    releaseCardId: release.cardId,
  });
  const seq = (card: { legacyId: string }) => Number(card.legacyId.slice(2)) - 100;
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000).toISOString();
  sql(
    server,
    "UPDATE cards SET created_at = ?, done_at = ?, done_by = ?, status = '已完成' WHERE seq = ?",
    at(80),
    at(10),
    me.participantId,
    seq(release),
  );
  sql(
    server,
    "UPDATE cards SET created_at = ?, status = '已完成', done_at = ?, done_by = ? WHERE seq = ?",
    at(77),
    at(10),
    me.participantId,
    seq(child),
  );
  sql(server, "UPDATE cards SET created_at = ?, status = '進行中' WHERE seq = ?", at(56), seq(open));
  const steps = [
    { id: 'build', action: 'develop' },
    { id: 'commit', action: 'commit' },
  ];
  sql(
    server,
    'INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at) VALUES (?, ?, 1, ?, ?, ?)',
    seq(child),
    'test',
    JSON.stringify({ steps }),
    me.participantId,
    at(77),
  );
  for (const [index, step] of steps.entries()) {
    sql(
      server,
      "INSERT INTO card_steps (card_seq, flow_id, step_id, status, revision, by_id, at) VALUES (?, 'test', ?, 'done', 1, ?, ?)",
      seq(child),
      step.id,
      me.participantId,
      at(39 - index),
    );
  }
  const endpoint = `/api/projects/${encodeURIComponent(project)}/timeline?from=${at(96)}&to=${at(-1)}`;
  const data = await call(server, token, endpoint);
  expect(data.items.find((card: { id: string }) => card.id === child.cardId)).toMatchObject({
    parentId: release.cardId,
    submittedAt: expect.any(String),
    developer: me.name,
  });
  const outside = await server.post('/api/join', { name: '時程外部成員', role: 'QA' });
  expect((await request(server, outside.token, endpoint)).status).toBe(404);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => localStorage.setItem('aigile-lang', 'zh'));
  await tokenLogin(page, server, token, '/p/main/work');
  await page.getByTestId('nav-timeline').click();
  const chart = page.getByTestId('timeline-page');
  await expect(chart.getByRole('button', { name: /正在開發的卡/ })).toBeVisible();
  await expect(
    chart.locator('[data-timeline-release-label]').getByText('2.0.11', { exact: true }),
  ).toBeVisible();
  expect(await noHScroll(page)).toBe(true);
  await chart.getByRole('button', { name: /2\.0\.11 已上線/ }).click();
  await expect(chart.getByRole('button', { name: /已提交子卡/ })).toBeVisible();
  await expect(chart.locator('[stroke-dasharray="2 3"]')).toHaveCount(1);
  await chart.getByRole('button', { name: '文字', exact: true }).click();
  await expect(chart.getByTestId('timeline-text-view')).toContainText('正在開發的卡');
  await chart.getByRole('button', { name: '圖', exact: true }).click();
  const download = page.waitForEvent('download');
  await chart.getByRole('button', { name: '匯出圖片' }).click();
  const artifact = await download;
  expect(artifact.suggestedFilename()).toMatch(/\.png$/);
  const bytes = await readFile((await artifact.path())!);
  expect(bytes.subarray(1, 4).toString()).toBe('PNG');
  expect(bytes.readUInt32BE(16)).toBeGreaterThan(1280);
  await chart.getByRole('checkbox', { name: '只看母卡' }).check();
  await expect(chart.getByRole('button', { name: /已提交子卡/ })).toHaveCount(0);
  await page.goto(server.url + '/cards?app=1');
  const timelineTab = page.getByRole('button', { name: '時程', exact: true });
  await expect(timelineTab).toBeVisible();
  const tabLayout = () =>
    timelineTab.evaluate(tab => {
      const label = document.createRange();
      label.selectNodeContents(tab);
      const bounds = tab.getBoundingClientRect();
      const board = tab.previousElementSibling!.getBoundingClientRect();
      const lines = [...label.getClientRects()];
      return {
        lineCount: lines.length,
        fits: lines.every(line => line.left >= bounds.left && line.right <= bounds.right),
        alongsideBoard: Math.abs(bounds.top - board.top) <= 1 && bounds.left >= board.right - 1,
      };
    });
  const inlineTab = { lineCount: 1, fits: true, alongsideBoard: true };
  expect(await tabLayout()).toEqual(inlineTab);
  await timelineTab.click();
  await expect(chart.getByRole('combobox', { name: '專案' })).toBeVisible();
  await expect(chart.getByRole('button', { name: /正在開發的卡/ })).toBeVisible();
  expect(await tabLayout()).toEqual(inlineTab);
  expect(await noHScroll(page)).toBe(true);
  if (process.env.PLAT824_SHOTS) {
    await page.screenshot({
      path: path.join(process.env.PLAT824_SHOTS, 'desktop-app.png'),
      animations: 'disabled',
    });
  }
  // Keep the layout independent of the icon and label font metrics on each OS.
  await page.addStyleTag({ content: '.ax-toggle-label { font-size: 22px; }' });
  expect(await tabLayout()).toEqual(inlineTab);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '時程', exact: true })).toHaveCount(0);
});
