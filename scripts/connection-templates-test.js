import './test-home.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findBrowser, startKit, until } from './browser-kit.js';
import { contractKit } from './contract-kit.mjs';

async function testUpgrade() {
  const outgoing = [];
  const kit = await contractKit('conn-tpl-upgrade', { masterKey: 'fixture-key', flowFetch: async (url, req) => { outgoing.push([url, JSON.parse(req.body)]); return new Response('{}'); } });
  try {
    const pj = '預設專案', base = `/api/projects/${pj}/flow-ext`;
    const admin = await kit.signIn(await kit.person('管理員', [pj]));
    const call = (method, tail, body) => kit.ok(admin, base + tail, method, body);
    const spec = { name: '建置', kind: 'act', url: 'https://ci.example.com/{工作}/run', auth: 'none', body: { mode: 'fields', fields: ['card'] } };
    const tpl = await call('POST', '/templates', spec);
    const config = { name: '建置機', templateId: tpl.id, templateRevision: 1, templateValues: { 工作: '工作 A' } };
    const { created } = await call('POST', '/connections', config);
    await call('PUT', `/templates/${tpl.id}`, { ...spec, revision: 1, url: 'https://ci.example.com/{工作}/new' });
    const draft = { ...config, connId: created, templateRevision: 2 };
    const tested = await call('POST', '/test', draft);
    assert.equal(tested.ok, true);
    assert.equal(outgoing[0][0], 'https://ci.example.com/%E5%B7%A5%E4%BD%9C%20A/new');
    await kit.fails(409, 'TEMPLATE_TEST_REQUIRED', admin, `${base}/connections/${created}`, 'PUT', { ...draft, templateValues: { 工作: '不同工作' }, templateTest: tested.templateTest });
    const updated = await call('PUT', `/connections/${created}`, { ...draft, templateTest: tested.templateTest });
    assert.equal(updated.connections[0].template.revision, 2);
    assert.equal(updated.connections[0].templateUpdated, false);
    assert.equal(outgoing.length, 1, '更新只在按測試時發送');
  } finally { await kit.close(); }
}

await testUpgrade();

const kit = await startKit('conn-tpl');
try {
  const send = (token, route, method, body) => kit.call(token, route, method, body);
  const ok = async request => {
    const r = await request;
    assert.ok(r.status < 300, JSON.stringify(r));
    return r.body;
  };
  const owner = await ok(send(null, '/api/join', 'POST', { name: '管理員', role: 'PO' }));
  const member = await ok(send(null, '/api/join', 'POST', { name: '一般成員', role: 'QA' }));
  const pj = (await ok(send(owner.token, '/api/projects'))).items[0].id;
  const prefix = '/api/projects/' + encodeURIComponent(pj), ext = prefix + '/flow-ext';
  const templates = ext + '/templates', global = '/api/flow-ext/templates';
  const own = (route, method, body) => send(owner.token, route, method, body);
  await ok(own(`/api/participants/${member.participant.participantId}/projects`, 'PUT', { projects: [pj] }));
  const sample = { name: '建立服務', kind: 'act', url: 'https://ci.example.com/job/{工作}/run',
    auth: 'header', header: 'X-Test-Key', body: { mode: 'json', text: '{"card":"{{card}}"}' } };
  const state = await ok(own(ext));
  assert.deepEqual(state.templates.map(t => t.id), ['slack', 'discord', 'teams', 'n8n', 'webhook']);
  assert.equal((await ok(send(member.token, ext))).templates, undefined);
  assert.equal((await send(member.token, templates, 'POST', sample)).status, 403);
  assert.equal((await send(member.token, global, 'POST', sample)).status, 403);
  for (const bad of [{ url: 'http://ci.example.com/job/{工作}' }, { url: 'https://{主機}/job' }, { header: 'Authorization' },
    { secret: 'sample-data' }, { url: 'https://ci.example.com/job?token=fixture' }, { body: { mode: 'json', text: '{"k":"{{unknown}}"}' } }]) {
    assert.equal((await own(templates, 'POST', { ...sample, ...bad })).status, 400);
  }
  const common = await ok(own(global, 'POST', { ...sample, name: '全平台測試' }));
  assert.equal(common.scope, 'platform');
  assert.equal((await ok(own(global))).items[0].id, common.id);
  const project = await ok(own(templates, 'POST', sample));
  assert.equal(project.revision, 1);
  const conn = { name: 'CI', templateId: project.id, templateRevision: 1, templateValues: { 工作: 'release next' },
    auth: { type: 'header', secret: 'synthetic-key' }, body: { mode: 'fields', fields: [] } };
  assert.equal((await own(ext + '/connections', 'POST', { ...conn, url: 'https://another.example.com' })).status, 400);
  let made = await ok(own(ext + '/connections', 'POST', conn));
  const connId = made.created, find = settings => settings.connections.find(c => c.id === connId);
  assert.deepEqual(find(made).body, sample.body);
  assert.equal(find(made).template.revision, 1);
  assert.equal(find(made).auth.header, sample.header);
  assert.ok(!JSON.stringify(made).includes('synthetic-key'));
  assert.equal((await own(`${templates}/${project.id}`, 'DELETE')).body.error.code, 'TEMPLATE_IN_USE');
  assert.equal((await own(`${templates}/slack`, 'PUT', sample)).status, 404);
  assert.equal((await own(`${ext}/connections/${connId}`, 'PUT', { body: { mode: 'fields', fields: [] } })).status, 400);

  const revised = await ok(own(`${templates}/${project.id}`, 'PUT', { ...sample, revision: 1, url: 'https://ci.example.com/job/{工作}/next' }));
  assert.equal(revised.revision, 2);
  made = await ok(own(ext));
  assert.equal(find(made).template.revision, 1);
  assert.equal(find(made).templateUpdated, true);
  assert.equal(made.templates.find(t => t.id === project.id).usedBy.length, 1);
  assert.equal((await own(`${ext}/connections/${connId}`, 'PUT', { ...conn, templateRevision: 2 })).body.error.code, 'TEMPLATE_TEST_REQUIRED');
  assert.equal((await own(ext + '/connections', 'POST', conn)).body.error.code, 'TEMPLATE_CHANGED');
  const freeHost = await ok(own(ext + '/connections', 'POST', {
    name: '自由網址', templateId: 'webhook', templateRevision: 1, url: 'https://notify.example.com/inbox',
  }));
  assert.equal((await own(`${ext}/connections/${freeHost.created}`, 'PUT', { url: 'http://notify.example.com/inbox' })).body.error.code, 'NEED_HTTPS');

  if (findBrowser()) {
    const { js, cdp, login } = await kit.browser(1280, 900), shots = process.env.PLAT618_SHOTS;
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const has = s => js(`!!document.querySelector(${JSON.stringify(s)})`);
    const click = s => js(`document.querySelector(${JSON.stringify(s)}).click(); true`);
    const visible = s => js(`document.querySelector(${JSON.stringify(s)})?.innerText || ''`);
    const fill = (selector, value) => js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const shot = async name => {
      if (!shots) return;
      await mkdir(shots, { recursive: true });
      const r = await cdp('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(shots, name + '.png'), Buffer.from(r.result.data, 'base64'));
    };
    const page = '/p/' + encodeURIComponent(pj) + '/settings/automation';
    await login(owner.token, page);
    await until(() => has('[data-fa-tab=templates]'), 10000, '範本分頁');
    await click('[data-fa-tab=templates]');
    assert.match(await visible('.fa-template-table'), /全平台測試[\s\S]*建立服務[\s\S]*Slack[\s\S]*Discord[\s\S]*Teams[\s\S]*n8n/);
    await until(() => has(`button[aria-describedby="fa-tpl-used-${project.id}"][disabled]`), 8000, '使用中的範本不能刪除');
    assert.match(await visible(`#fa-tpl-used-${project.id}`), /還有 1 條連線在用/);
    assert.equal(await js('innerWidth'), 1280);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '1280 無橫捲');
    await shot('618-templates-after');
    await shot('618-template-in-use');
    await click(`.fa-acts:has(#fa-tpl-used-${project.id}) button:not([disabled])`);
    await until(() => has('.fa-template-form'), 8000, '範本編輯');
    assert.match(await visible('.fa-template-form'), /網址格式[\s\S]*有 1 條連線使用這個範本/);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '範本編輯 1280 無橫捲');
    await shot('618-template-edit');
    await click('.modal:has(.fa-template-form) button[aria-label="關閉"]');
    await click('[data-fa-tab=conns]');
    await click(`[data-fa-upgrade="${connId}"]`);
    assert.match(await visible('[data-fa-dlg]'), /範本第 1 版 → 第 2 版[\s\S]*原範本 → 新範本/);
    assert.ok(await has('[data-fa-go=save][disabled]'), '換版須測試成功');
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '換新版 1280 無橫捲');
    await shot('618-template-upgrade');
    await click('[data-fa-dfoot] [data-close]');
    await click('[data-fa=new]');
    await click(`[data-fa-template="${project.id}"]`);
    assert.ok(await has('[data-fa-url-preview][readonly]'));
    assert.ok(await has('[data-ff=header][readonly]'));
    assert.ok(await has('[data-fa-go=next][disabled]'));
    await fill('[data-fa-slot]', '平台建置');
    assert.equal(await js("document.querySelector('[data-fa-go=next]').disabled"), false);
    assert.equal(await js("document.querySelector('[data-fa=dtest]').disabled"), false);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '建連線 1280 無橫捲');
    await shot('618-wizard-after');
    await ok(own(prefix + '/flow-v2', 'PUT', { on: true }));
    const wf = prefix + '/workflow';
    const workflow = await ok(own(wf));
    await ok(own(wf, 'PUT', { mode: 'configured', repositories: [], baseRevision: workflow.revision, flows: [{
      id: 'main', name: '測試流程', cardTypes: [], isDefault: true, emergency: false,
      steps: [{ id: 'dev', name: '建置', action: 'custom', scope: 'card', assignee: { kind: 'role', id: 'PO' },
        completion: 'manual', skipWhen: 'never', dependsOn: [], approval: { required: false, allowAuthor: false, count: 1, eligibleIds: [] },
        version: 2, when: 'always', conditions: { before: [], pass: [] } }],
    }] }));
    await login(owner.token, '/p/' + encodeURIComponent(pj) + '/settings/workflow');
    await until(() => has('[data-settings-edit-workflow]'), 10000, '流程設定入口');
    await click('[data-settings-edit-workflow]');
    await until(() => has('[data-testid=wf-view-list]'), 10000, '流程編輯器');
    await click('[data-testid=wf-view-list]');
    await until(() => has('[data-step-id=dev]'), 10000, '流程步驟');
    await click('[data-step-id=dev]');
    await until(() => has('[data-c=connection-template]'), 5000, '從流程建連線');
    await click('[data-c=connection-template]');
    await until(() => has('[data-fa-template=webhook]'), 5000, '流程使用同一個範本對話框');
    assert.equal(await has('[data-fa-template=slack]'), false, '只選能執行自動步驟的範本');
    await click('[data-fa-template=webhook]');
    await fill('[data-ff=url]', 'https://jobs.example.com/run');
    await click('[data-fa-go=next]');
    assert.match(await visible('[data-fa-dlg]'), /目前的步驟[\s\S]*建置/);
    await click('[data-fa-go=next]');
    await click('[data-fa-go=save]');
    const binding = await until(() => js("document.querySelector('[data-auto-connection]')?.dataset.autoConnection"), 8000, '建好後選入自動步驟');
    await js("document.querySelector('[data-auto-connection]').scrollIntoView({ block: 'center' }); true");
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '步驟綁定 1280 無橫捲');
    await shot('618-flow-after');
    await click('[data-testid=workflow-editor-save]');
    await until(() => js("!document.querySelector('[data-testid=workflow-editor-modal]')"), 8000, '儲存流程');
    assert.equal((await ok(own(wf))).flows[0].steps[0].auto.conn, binding);
    await click('[data-settings-edit-workflow]');
    await click('[data-testid=wf-view-list]');
    await click('[data-step-id=dev]');
    await until(() => has(`[data-auto-connection="${binding}"]`), 8000, '重開後保留步驟綁定');
    await login(member.token, page);
    await until(() => has('[data-fa=new][disabled]'), 10000, '一般成員不可新增');
    assert.equal(await has('[data-fa-tab=templates]'), false);
    assert.equal(await js("document.querySelector('[data-fa=new]').title"), '只有管理員能建連線');
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), '一般成員 1280 無橫捲');
    await shot('618-template-member');
  }
  console.log('connection-templates 權限、固定網址、版次、範本清單與建連線介面通過');
} finally {
  await kit.stop();
}
