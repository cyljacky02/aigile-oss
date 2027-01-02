import { expect } from '@playwright/test';
import { call, openApp, requestId } from './board-helpers';
import { admin, passwordLogin, react, test } from './server';
import { tokenLogin } from './settings-helpers';

test('project requests appear live and only the workspace administrator can approve', async ({
  browser,
  page,
  server,
}) => {
  test.setTimeout(60_000);
  const owner = await server.createAdmin();
  const password = 'member-password-123';
  const { token: member } = await server.post('/api/join', {
    name: 'ProjectRequester',
    username: 'project.requester',
    password,
    passwordAgain: password,
  });
  await call(server, owner, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });

  await openApp(page, server, '/hub');
  const reviewer = page.getByRole('dialog');
  if (react) {
    await page.locator('.topbar .av-btn:visible').first().click();
    await page.locator('[data-av=workspaces]:visible').click();
    await reviewer.locator('[data-go-admin]').click();
    await expect(page.getByTestId('admin-page')).toBeVisible();
  } else {
    await page.locator('.topbar .av-btn:visible').first().click();
    await page.locator('[data-av=workspaces]:visible').click();
    await reviewer.locator('[data-project-requests]').click();
    await expect(reviewer).toBeVisible();
  }

  const requester = await browser.newPage();
  try {
    await requester.goto(server.url);
    await passwordLogin(requester, 'project.requester', password);
    await expect(requester.getByTestId('app')).toBeVisible();
    await requester.goto(server.url + '/hub');
    await requester.locator('.hub-side [data-hub-newproj]').click();

    const title = 'Shared QA sandbox';
    const form = requester.locator('#np-form');
    await form.locator('[name=name]').fill(title);
    await form.locator('[name=reason]').fill('Run browser checks.');
    const created = requester.waitForResponse(
      response =>
        response.url().endsWith('/api/project-creation-requests') &&
        response.request().method() === 'POST' &&
        response.ok(),
    );
    await requester.locator('#np-form button[type=submit], button[form=np-form]').click();
    const { id } = await (await created).json();
    await page.bringToFront();

    const incoming = react
      ? page.locator(`[data-project-request-pending="${id}"]`)
      : reviewer.locator('[data-request-row]').filter({ hasText: title });
    await expect(incoming).toBeVisible({ timeout: 30000 });
    if (!react) await incoming.locator('[data-request-details]').click();
    const approve = react
      ? incoming.locator(`[data-project-req-approve="${id}"]`)
      : reviewer.locator('button[value=approve]');
    await expect(approve).toBeVisible({ timeout: 15000 });

    let writes = 0;
    page.on('request', req => {
      if (req.url().endsWith(`/api/project-creation-requests/${id}/approve`) && req.method() === 'POST')
        writes++;
    });
    await approve.evaluate(button => {
      const target = button as HTMLButtonElement;
      target.click();
      target.click();
    });
    // 核准後這一列會消失，所以不檢查它還在
    await expect(incoming).toHaveCount(0);
    expect(writes).toBe(1);
    await expect
      .poll(async () =>
        (await call<{ items: { name: string }[] }>(server, member, '/api/projects')).items.some(
          project => project.name === title,
        ),
      )
      .toBe(true);

    const withdrawable = 'Temporary QA sandbox';
    await call(server, member, '/api/project-creation-requests', 'POST', {
      name: withdrawable,
      reason: 'Temporary',
      requestId: requestId(),
    });
    const openHistory = requester.getByRole('dialog');
    if (await openHistory.isVisible()) await openHistory.locator('.modal-x').click();
    if (react) {
      await requester.goto(server.url + '/hub');
      await requester.locator('[data-my-project-requests]').click();
    } else {
      await requester.locator('.topbar .av-btn:visible').first().click();
      await requester.locator('[data-av=workspaces]:visible').click();
      await requester.getByRole('dialog').locator('[data-project-requests]').click();
    }
    const memberDialog = requester.getByRole('dialog');
    await memberDialog
      .locator('[data-request-row]')
      .filter({ hasText: withdrawable })
      .locator('[data-request-details]')
      .click();
    await expect(memberDialog.locator('button[value=withdraw]')).toBeVisible();
    await expect(memberDialog.locator('button[value=approve]')).toHaveCount(0);
    await memberDialog.locator('button[value=withdraw]').click();
    await expect(memberDialog.locator('[data-request-row]').filter({ hasText: withdrawable })).toContainText(
      /已撤回|Withdrawn/,
    );
    const rejectedName = 'Rejected QA sandbox';
    const rejected = await call(server, member, '/api/project-creation-requests', 'POST', {
      name: rejectedName,
      reason: 'Needs review',
      requestId: requestId(),
    });
    const delayedName = 'Delayed QA sandbox';
    const delayed = !react
      ? await call(server, member, '/api/project-creation-requests', 'POST', {
          name: delayedName,
          reason: 'Needs review',
          requestId: requestId(),
        })
      : undefined;
    await page.goto(server.url + '/hub');
    if (react) {
      await page.locator('.topbar .av-btn:visible').first().click();
      await page.locator('[data-av=workspaces]:visible').click();
      await reviewer.locator('[data-go-admin]').click();
      await expect(page.getByTestId('admin-page')).toBeVisible();
    } else {
      await page.locator('.topbar .av-btn:visible').first().click();
      await page.locator('[data-av=workspaces]:visible').click();
      await reviewer.locator('[data-project-requests]').click();
    }
    const rejectedRow = react
      ? page.locator(`[data-project-request-pending="${rejected.id}"]`)
      : reviewer.locator('[data-request-row]').filter({ hasText: rejectedName });
    if (delayed) {
      const url = '**/api/project-creation-requests/' + delayed.id;
      let release = () => {};
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      await page.route(
        url,
        async route => {
          const response = await route.fetch();
          await held;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      const outgoing = page.waitForRequest(url);
      const incoming = page.waitForResponse(url);
      try {
        await reviewer
          .locator('[data-request-row]')
          .filter({ hasText: delayedName })
          .locator('[data-request-details]')
          .click();
        await outgoing;
        await rejectedRow.locator('[data-request-details]').click();
        await expect(reviewer.locator('button[value=reject]')).toBeVisible();
        release();
        await incoming;
        await expect(reviewer.getByRole('heading', { name: rejectedName, exact: true })).toBeVisible();
      } finally {
        release();
      }
    } else if (!react) {
      await rejectedRow.locator('[data-request-details]').click();
    }

    const submission = page.waitForResponse(
      response =>
        response.url().endsWith('/api/project-creation-requests/' + rejected.id + '/reject') && response.ok(),
    );
    let rejects = 0;
    page.on('request', request => {
      if (
        request.method() === 'POST' &&
        request.url().endsWith('/api/project-creation-requests/' + rejected.id + '/reject')
      ) {
        rejects++;
      }
    });
    if (react) {
      await rejectedRow.locator(`[data-project-req-reject="${rejected.id}"]`).click();
      const rejectForm = page.locator('#adm-proj-reject-form');
      await expect(rejectForm).toBeVisible();
      await rejectForm.locator('textarea').fill('Use the existing project.');
      await page.locator('[data-project-req-reject-confirm]').evaluate(button => {
        const target = button as HTMLButtonElement;
        target.click();
        target.click();
      });
    } else {
      await reviewer.locator('textarea').fill('Use the existing project.');
      await reviewer.locator('button[value=reject]').evaluate(button => {
        const target = button as HTMLButtonElement;
        target.click();
        target.click();
      });
    }
    await submission;
    if (react) {
      const decided = page.locator('[data-project-requests-decided]');
      await expect(decided).toBeVisible();
      await decided.locator('summary').click();
      await expect(decided).toContainText(rejectedName);
      await expect(decided).toContainText(/已拒絕|Rejected/);
    } else {
      await expect(rejectedRow).toContainText('已拒絕');
    }
    expect(rejects).toBe(1);
  } finally {
    await requester.close();
  }
});

test('workspace creation requires reauth and policies stay isolated by workspace', async ({
  page,
  server,
}) => {
  test.setTimeout(60_000);
  const owner = await server.createAdmin();
  const original = await call(server, owner, '/api/workspace/settings');
  const member = await server.post('/api/join', { name: '次區申請者' });
  await openApp(page, server, '/hub');
  const open = async () => {
    await page.locator('.topbar .av-btn:visible').first().click();
    await page.locator('[data-av=workspaces]:visible').click();
    return page.getByRole('dialog');
  };
  let dialog = await open();
  await dialog.getByLabel('新工作區名稱').fill('隔離政策工作區');
  await dialog.getByRole('button', { name: react ? '建立' : '建立工作區', exact: true }).click();
  const password = page.locator('#device-reauth input[type=password]');
  await expect(password).toBeVisible();
  await password.fill(admin.password);
  await password.press('Enter');
  let id: string | null;
  if (react) {
    await dialog.getByRole('button', { name: /^目前工作區/ }).click();
    const opt = page.getByRole('option', { name: '隔離政策工作區', exact: true });
    await expect(opt).toBeVisible();
    await opt.click();
    const switcher = dialog.locator('[data-switch-workspace]');
    await expect(switcher).toBeEnabled();
    id = await switcher.getAttribute('data-switch-workspace');
    expect(id).toBeTruthy();
    await switcher.click();
  } else {
    const entry = dialog.locator('.settings-detail').filter({ hasText: '隔離政策工作區' });
    const switcher = entry.getByRole('button', { name: '切換' });
    await expect(switcher).toBeVisible();
    id = await switcher.getAttribute('data-switch-workspace');
    expect(id).toBeTruthy();
    await switcher.click();
  }
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('aigile-workspace'))).toBe(id);
  await page.waitForURL('**/hub');
  await expect(page.locator('.topbar .av-btn:visible').first()).toBeVisible();

  if (react) {
    dialog = await open();
    await dialog.locator('[data-go-admin]').click();
    await expect(page.getByTestId('admin-page')).toBeVisible();
    await page.locator('[data-adm="roster"]').click();
    await page.locator('[data-open-ws-add-member]').click();
    const candidate = page.locator(`[data-ws-candidate="${member.participant.participantId}"]`);
    await expect(candidate).toBeVisible();
    await candidate.locator('input[type="checkbox"]').check();
    await page.locator('[data-ws-add-confirm]').click();
    await expect(page.locator(`[data-ws-roster-person="${member.participant.participantId}"]`)).toBeVisible();

    await page.locator('[data-adm="group"]').click();
    for (const value of ['members', 'admins', 'approval']) {
      const saved = page.waitForResponse(
        response =>
          response.url().endsWith('/api/workspace/settings') &&
          response.request().method() === 'PUT' &&
          response.ok(),
      );
      const radio = page.locator(`input[name="create-projects-policy"][value="${value}"]`);
      await radio.click();
      expect((await saved).request().postDataJSON()).toMatchObject({ createProjects: value });
      await expect(radio).toBeChecked();
    }
  } else {
    dialog = await open();
    await dialog.getByLabel('成員 ID').fill(member.participant.participantId);
    await dialog.getByRole('button', { name: '加入工作區成員', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('已加入工作區');
    for (const [value] of [
      ['members', '成員可建立'],
      ['admins', '僅管理員'],
      ['approval', '成員需申請'],
    ]) {
      const saved = page.waitForResponse(
        response =>
          response.url().endsWith('/api/workspace/settings') &&
          response.request().method() === 'PUT' &&
          response.ok(),
      );
      const select = dialog.locator('[data-create-policy]');
      await select.selectOption(value);
      await expect(select).toBeEnabled();
      await expect(select).toHaveValue(value);
      expect((await saved).request().postDataJSON()).toMatchObject({ createProjects: value });
    }
  }
  expect((await call(server, owner, '/api/workspace/settings')).createProjects).toBe(original.createProjects);

  await tokenLogin(page, server, member.token, '/hub');
  dialog = await open();
  if (react) {
    await dialog.getByRole('button', { name: /^目前工作區/ }).click();
    const opt = page.getByRole('option', { name: '隔離政策工作區', exact: true });
    if (await opt.isVisible()) {
      await opt.click();
      await dialog.locator(`[data-switch-workspace="${id}"]`).click();
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('aigile-workspace'))).toBe(id);
      dialog = await open();
    }
  } else {
    const memberSwitch = dialog.locator('[data-switch-workspace="' + id + '"]');
    if (await memberSwitch.isVisible()) {
      await memberSwitch.click();
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('aigile-workspace'))).toBe(id);
      dialog = await open();
    }
  }
  if (react) {
    await expect(dialog.locator('[data-go-admin]')).toHaveCount(0);
    await dialog.locator('.modal-x').click();
    await expect(page.locator('.hub-side [data-hub-newproj]')).toContainText(
      /申請建立專案|Request project|Request a project/,
    );
  } else {
    await expect(dialog.getByRole('button', { name: '申請建立專案' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '加入工作區成員' })).toHaveCount(0);
    await expect(dialog.locator('[data-create-policy]')).toBeDisabled();
  }
});
