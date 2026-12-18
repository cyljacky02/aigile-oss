import assert from 'node:assert/strict';
import { findBrowser, startKit, until } from './browser-kit.js';

if (!findBrowser()) {
  console.log('board-note-test：略過（找不到 Chrome／Edge）');
  process.exit(0);
}

const kit = await startKit('rp3b-773');
try {
  const { token, participant } = await kit.deviceJoin('測試管理員', 'note-board-owner', { role: 'PO' });
  const create = await kit.call(token, '/api/projects', 'POST', { name: 'Board Fixture' });
  assert.ok(create.status < 300, JSON.stringify(create.body));
  const project = create.body.id;
  const cases = (await kit.call(token, '/api/projects')).body.items;
  const slug = cases.find(item => item.id === project).slug;
  const date = new Date().toISOString();
  kit.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 647)
    INSERT INTO cards (uid, title, status, created_by, project, proj_no, created_at, updated_at, done_at, verified_at)
    SELECT 'fixture_' || i, 'Old ' || i, CASE WHEN i <= 567 THEN '已封存' ELSE '已完成' END, ?, ?, i, ?, ?, ?, ? FROM n`,
    participant.participantId, project, date, date, date, date);
  const { login, js } = await kit.browser(1440, 900);
  await login(token, `/p/${encodeURIComponent(slug)}/work`);
  const click = async selector => {
    const element = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length)`;
    await until(() => js(`!!(${element})`), 12000, selector);
    await js(`(${element}).click(); true`);
  };
  await click('[data-view=B]');
  await until(() => js("!!document.querySelector('.board [data-col]')"), 12000, 'board loaded');
  async function card(title, type) {
    const result = await kit.call(token, '/api/cards', 'POST', { project, title, type, requestId: title });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body;
  }
  const first = await card('New work one', '工作');
  const second = await card('New work two', '工作');
  await click('[data-tb-card-new]');
  // 新增卡片視窗用到才下載：等表單出現再操作
  await until(() => js("!!document.querySelector('[data-testid=new-card-form] input[required]')"), 12000, 'new card form');
  await js(`[...document.querySelectorAll('[data-testid=new-card-form] button')].find(button => button.textContent.trim() === '備忘').click(); true`);
  await js(`(() => {
    const input = document.querySelector('[data-testid=new-card-form] input[required]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'New memo');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await click('[data-testid=new-card-submit]');
  await until(() => js("document.querySelector('#toast')?.textContent.includes('已存到總覽 › 備忘')"), 8000, 'note destination toast');
  const data = (await kit.call(token, '/api/cards?status=open&counts=1')).body;
  const note = data.items.find(card => card.title === 'New memo');
  assert.equal(note?.type, '人類紀錄');
  assert.equal(data.counts.archived, 567);
  assert.equal(data.counts.openByProject[project], 3);
  assert.ok([first, second, note].every(card => data.items.some(item => item.cardId === card.cardId)));
  await until(() => js(`!!document.querySelector('[data-col="待處理"] [data-card="${first.cardId}"]') && !!document.querySelector('[data-col="待處理"] [data-card="${second.cardId}"]')`), 25000, 'live board updates');
  assert.match(await js(`document.querySelector('[data-col="待處理"] [data-card="${note.cardId}"] .pill-tag.grey').textContent`), /備忘/);
  assert.equal(await js(`document.querySelector('.board [data-card="${note.cardId}"]').draggable`), true);
  assert.match(await js("document.querySelector('[data-tb-work-count]').textContent"), /2 張未完成/);
  await click('#toast-act');
  await until(() => js(`!!document.querySelector('[data-card="${note.cardId}"]')`), 10000, 'memo in overview Notes');
  console.log('board-note-test：一般工作卡計數、待處理備忘標籤及總覽連結通過');
} finally {
  await kit.stop();
}
