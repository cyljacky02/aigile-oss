import { expect } from '@playwright/test';
import { call, openApp } from './board-helpers';
import { passwordLogin, react, test } from './server';

test('editing project basics prompts before changing sections and saves to the server', async ({
  page,
  server,
}) => {
  const admin = await server.createAdmin();
  const { id } = await call<{ id: string }>(server, admin, '/api/projects', 'POST', {
    name: 'Settings QA',
    slug: 'settings-qa',
  });
  await openApp(page, server, '/p/settings-qa/settings/basics');
  const description = page.locator('.settings-panel textarea').first();
  const workflow = page.locator('[data-settings-section=workflow]');
  const save = page.locator('[data-settings-save]:visible');
  if (react) {
    await expect(save).toBeDisabled();
  } else {
    await expect(save).toHaveCount(0);
  }
  await description.fill('Review checklist');
  await expect(save).toBeEnabled();
  await workflow.click();

  const warning = page.locator('.confirm-root');
  await expect(warning.locator('.confirm-msg')).not.toBeEmpty();
  await expect(warning.locator('.confirm-msg')).not.toContainText('undefined');
  await warning.locator('button[data-close]:not(.modal-x)').click();
  await expect(page).toHaveURL(/\/settings\/basics$/);
  await expect(description).toHaveValue('Review checklist');

  await save.click();
  await expect
    .poll(async () => {
      const { items } = await call<{ items: { id: string; description: string }[] }>(
        server,
        admin,
        '/api/projects',
      );
      return items.find(project => project.id === id)?.description;
    })
    .toBe('Review checklist');
  if (react) {
    await expect(page.locator('[data-unsaved-empty]')).toBeVisible();
    await expect(save).toBeDisabled();
  } else {
    await expect(save).toHaveCount(0);
  }
  await workflow.click();
  await expect(page).toHaveURL(/\/settings\/workflow$/);
  await expect(warning).toHaveCount(0);
});

test('leaving right after a save does not warn about unsaved changes', async ({ page, server }) => {
  const admin = await server.createAdmin();
  await call(server, admin, '/api/projects', 'POST', { name: 'Settings QA', slug: 'settings-qa' });
  await openApp(page, server, '/p/settings-qa/settings/basics');
  await page.locator('.settings-panel textarea').first().fill('Review checklist');
  // The project list arrives late after the save
  await page.route(
    url => url.pathname === '/api/projects',
    async route => {
      await new Promise(done => setTimeout(done, 3000));
      await route.continue();
    },
  );
  const saved = page.waitForResponse(response => response.request().method() === 'PATCH');
  await page.locator('[data-settings-save]:visible').click();
  await saved;
  await expect(page.locator('[data-unsaved-empty]')).toBeVisible({ timeout: 1000 });
  await page.locator('[data-settings-section=workflow]').click();
  await expect(page).toHaveURL(/\/settings\/workflow$/);
  await expect(page.locator('.confirm-root')).toHaveCount(0);
});

test('mobile settings list routes to a read-only project section and back', async ({ page, server }) => {
  const owner = await server.createAdmin();
  const { id } = await call<{ id: string }>(server, owner, '/api/projects', 'POST', {
    name: 'Mobile settings',
    slug: 'mobile-settings',
  });
  const password = 'view-password-123';
  const viewer = await server.post('/api/join', {
    name: 'SettingsViewer',
    username: 'settings.viewer',
    password,
    passwordAgain: password,
  });
  await call(server, owner, `/api/participants/${viewer.participant.participantId}/projects`, 'PUT', {
    projects: [id],
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(server.url);
  await passwordLogin(page, 'settings.viewer', password);
  await expect(page.getByTestId('app')).toBeVisible();

  const root = '/p/mobile-settings/settings';
  await page.goto(server.url + root);
  const navigation = page.locator('.settings-nav');
  const content = page.locator('.settings-content');
  await expect(navigation).toBeVisible();
  await expect(content).toBeHidden();
  await navigation.locator('[data-settings-section=basics]').click();
  await expect(page).toHaveURL(/\/settings\/basics$/);
  await expect(navigation).toBeHidden();
  await expect(content).toBeVisible();
  await expect(content.locator('.settings-panel')).toContainText('Mobile settings');
  await expect(content.locator('.settings-panel input, .settings-panel textarea')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('.settings-mobile-back').click();
  await expect(page).toHaveURL(url => url.pathname === root);
  await expect(navigation).toBeVisible();
});

test('template and membership changes are staged until saved', async ({ page, server }) => {
  const owner = await server.createAdmin();
  const { id } = await call<{ id: string }>(server, owner, '/api/projects', 'POST', {
    name: 'Staged settings',
    slug: 'staged-settings',
  });
  const member = await server.post('/api/join', { name: 'StagedMember' });
  const memberId = member.participant.participantId;
  await call(server, owner, `/api/participants/${memberId}/projects`, 'PUT', { projects: [id] });

  const root = '/p/staged-settings/settings';
  const templatePath = `/api/projects/${id}/card-templates`;
  const templates = async () =>
    (await call<{ templates: { id: string; enabled?: boolean }[] }>(server, owner, templatePath)).templates;
  const initial = (await templates())[0]!;
  const enabled = async () => (await templates()).find(x => x.id === initial.id)?.enabled !== false;
  const enableBefore = await enabled();

  await openApp(page, server, root + '/templates');
  const save = page.locator('[data-settings-save]:visible');
  await page.locator(`[data-ctpl-toggle="${initial.id}"]`).click();
  await expect(save).toBeVisible();
  expect(await enabled()).toBe(enableBefore);
  await save.click();
  await expect.poll(enabled).toBe(!enableBefore);
  await expect(save).toHaveCount(0);

  await page.locator('[data-settings-section=membership]').click();
  const readOnly = page.locator(`[data-membership-ro="${memberId}"]`);
  const isReadOnly = async () => {
    const projects = await call<{ readOnly: Record<string, string[]> }>(server, owner, '/api/projects');
    return projects.readOnly[id]?.includes(memberId) ?? false;
  };
  await readOnly.click();
  await expect(save).toBeVisible();
  expect(await isReadOnly()).toBe(false);
  await save.click();
  await expect.poll(isReadOnly).toBe(true);
  await expect(save).toHaveCount(0);
});

test('connection settings appear in the directory only when the new workflow is enabled', async ({
  page,
  server,
}) => {
  const owner = await server.createAdmin();
  const base = '/api/projects/' + encodeURIComponent('預設專案') + '/flow-v2';
  await call(server, owner, base, 'PUT', { on: false });
  await openApp(page, server, '/p/main/settings/basics');
  const link = page.locator('.settings-nav [data-settings-section=automation]');
  await expect(link).toHaveCount(0);
  await call(server, owner, base, 'PUT', { on: true });
  await page.reload();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/settings\/automation$/);
  await call(server, owner, base, 'PUT', { on: false });
  await page.goto(server.url + '/p/main/settings/basics');
  await expect(link).toHaveCount(0);
});
