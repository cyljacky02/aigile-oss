// 示範資料（src/demo*.ts）存了什麼、清掉什麼：撞名、撞代號、原本的設定要留著、只清示範的、做到一半失敗。
// demo-test、demo-en-test 看畫面上的內容，這裡看資料庫。
// 用法：node scripts/demo-contract-test.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', DEMO = '/api/admin/demo', said = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`);
const kit = await contractKit('demo', { peopleCheckMs: '1', projectsCheckMs: '1' }), { db, docs, call, ok, person, ai, note } = kit;
const save = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
const refresh = async () => { await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', 'x'), ('projects_ver', 'x') ON CONFLICT (key) DO UPDATE SET value = app_settings.value || 'x'"); await new Promise(resolve => setTimeout(resolve, 5)); };
const setting = async key => { const text = (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value; try { return JSON.parse(text ?? 'null'); } catch { return text; } };
const TABLES = ['projects', 'project_events', 'participants', 'cards', 'card_log', 'card_msgs', 'messages', 'message_recipients', 'notifications', 'card_reviews', 'review_change_sets', 'review_change_parts', 'doc_folders', 'docs', 'card_attachments', 'app_settings', 'decision_resolutions', 'suggestions', 'ai_state', 'dms'];
const dump = async () => { const found = {}; for (const table of TABLES) found[table] = (await db.all(`SELECT * FROM ${table} ORDER BY rowid`)).filter(row => !/_ver$|_checked/.test(row.key ?? '')); return found; };
const sizes = async () => Object.fromEntries(Object.entries(await dump()).map(([table, rows]) => [table, rows.length]));
const files = () => [...docs.map.keys()].filter(key => key.startsWith('docs/'));

try {
  const boss = await person('Boss', [A]), home = await person('Home', [A]), amy = await person('Amy', [A]), bot = await ai(boss, 'Bot', [A]);
  await db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', home.id); await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [amy.id] })); await refresh();
  for (const method of ['GET', 'POST', 'DELETE']) assert.deepEqual([said(await call(amy, DEMO, method)), said(await call(bot, DEMO, method)), said(await call(null, DEMO, method))], ['403 NOT_ADMIN', '403 FORBIDDEN', '401 INVALID_TOKEN'], method);
  assert.deepEqual([await ok(home, DEMO), said(await call(home, DEMO, 'DELETE'))], [{ loaded: false }, '404 NOT_FOUND']);

  // ---------- 載入 ----------
  await save('review', JSON.stringify({ [A]: { need: 2 } })); await save('join_settings', JSON.stringify({ [A]: { open: true, note: 'n' } })); await refresh();
  await db.run("INSERT INTO messages (id, author_id, text, request_id, project, created_at) VALUES ('elsewhere', ?, 'x', 'demo:elsewhere', ?, 'x')", boss.id, A); const before = await dump(), counts = await sizes();
  const loaded = await ok(boss, DEMO, 'POST'), { projectId: P, extraProjects: [Q] } = loaded; note('loaded', loaded);
  assert.deepEqual(loaded, { loaded: true, projectId: P, projectName: '示範：活動報名網站', extraProjects: [Q], cards: 8, messages: 9, people: ['示範產品負責人', '示範開發助手', '示範設計助手', '示範開發助手'] });
  const mark = await setting('demo_data'); assert.deepEqual(Object.keys(mark), ['project', 'extraProjects', 'projectName', 'people', 'docs', 'addedMe', 'by', 'at']); assert.deepEqual([mark.project, mark.extraProjects, mark.people.length, mark.addedMe, mark.by], [P, [Q], 4, boss.id, boss.id]);
  assert.deepEqual(await ok(home, DEMO), { loaded: true, projectId: P, projectName: '示範：活動報名網站', at: mark.at }); assert.equal(said(await call(home, DEMO, 'POST')), '409 DEMO_LOADED');
  const after = await dump(); note('dump', after); assert.deepEqual(Object.fromEntries(Object.entries(await sizes()).map(([table, n]) => [table, n - counts[table]])), { projects: 2, project_events: 2, participants: 4, cards: 8, card_log: 8, card_msgs: 8, messages: 9, message_recipients: 9, notifications: 4, card_reviews: 4, review_change_sets: 2, review_change_parts: 2, doc_folders: 2, docs: 1, card_attachments: 1, app_settings: 6, decision_resolutions: 0, suggestions: 0, ai_state: 0, dms: 0 });
  assert.deepEqual([await setting(`slug:${P}`), await setting(`pcode:${P}`), await setting(`pnomax:${P}`), await setting(`pnomax:${Q}`), (await setting(`repo:${P}`)).items.length], ['demo', 'DEMO', 7, 1, 2]);
  assert.deepEqual(await setting('review'), { [A]: { need: 2 }, [P]: { cards: 'code', who: 'any', need: 1, differ: 'model', diffUpload: true } }); assert.deepEqual(await setting('join_settings'), { [A]: { open: true, note: 'n' }, [P]: { open: false, note: '' }, [Q]: { open: false, note: '' } });
  const [po, dev, ux, dev2] = mark.people.map(id => after.participants.find(row => row.id === id)); assert.deepEqual([po, dev, ux, dev2].map(row => [row.kind, row.role, row.role_key, row.owner_id, row.token_expires_at, row.status, row.projects]), [['human', 'PO', 'PO', null, 1, 'active', P], ['ai', '程式開發', 'PG', po.id, 1, 'active', P], ['ai', '使用體驗', 'UX', po.id, 1, 'active', P], ['ai', '程式開發', 'PG', po.id, 1, 'active', Q]]); assert.ok(po.created_at > mark.at, '不會變成最早加入的人'); assert.ok(after.participants.slice(-4).every(({ token }) => /^demo_/.test(token)));
  assert.equal((await db.get('SELECT projects FROM participants WHERE id = ?', boss.id)).projects, `${A},${P},${Q}`); assert.ok(after.messages.slice(-9).every(({ request_id }) => request_id.startsWith('demo:')) && after.cards.every(({ request_id }) => request_id.startsWith('demo:')));
  const [saved] = after.docs; assert.deepEqual([files(), saved.size, saved.folder_id.startsWith('card-files:') && saved.folder_id.endsWith(`:${P}`), saved.in_kb], [[`docs/${saved.id}`], docs.map.get(files()[0]).length, true, 0]); assert.equal(saved.sha256, createHash('sha256').update(docs.map.get(files()[0])).digest('hex'));
  assert.deepEqual(after.cards.map(row => [row.project === P ? 'P' : 'Q', row.proj_no, row.status, row.type, row.owner_id === dev.id ? 'dev' : row.owner_id === ux.id ? 'ux' : row.owner_id === dev2.id ? 'dev2' : row.owner_id, row.wait_for_id === boss.id, !!row.done_at, row.decider_id === boss.id].join(' ')), ['P 1 已完成 工作 dev false true false', 'P 2 進行中 工作 dev false false false', 'P 3 待確認 工作 ux true true false', 'P 4 受阻 工作 dev false false false', 'P 5 待處理 工作  false false false', 'P 6 待確認 工作 dev true true false', 'P 7 待確認 決策  true false true', 'Q 1 進行中 工作 dev2 false false false']);

  // ---------- 清掉：真的資料、別人的設定留著 ----------
  await db.run("UPDATE participants SET projects = ? WHERE id = ?", `${P},${A}`, amy.id); await db.run('UPDATE participants SET projects = ? WHERE id = ?', `${P},${Q}`, home.id); const [seq] = after.cards.map(row => row.seq), [message] = after.messages.slice(-9);
  await db.run('INSERT INTO decision_resolutions (message_id, resolved_by, resolved_at) VALUES (?, ?, ?)', message.id, boss.id, 'x'); await db.run("INSERT INTO ai_state (participant_id, state, updated_at) VALUES (?, '{}', 'x'), (?, '{}', 'x')", dev.id, bot.id);
  await db.run("INSERT INTO dms (id, human_id, ai_id, from_id, text, request_id, created_at) VALUES ('d1', ?, ?, 'x', 'x', '1', 'x'), ('d2', ?, ?, 'x', 'x', '2', 'x'), ('d3', ?, ?, 'x', 'x', '3', 'x')", po.id, bot.id, boss.id, dev.id, boss.id, bot.id);
  await db.run("INSERT INTO message_recipients (message_id, participant_id) VALUES ('real', ?), ('real', ?)", dev.id, amy.id); await db.run("INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES ('n1', ?, 'real', '[]', 'x'), ('n2', ?, 'real', '[]', 'x')", dev.id, amy.id); await db.run("INSERT INTO card_msgs (card_seq, message_id) VALUES (?, 'real')", seq);
  await refresh(); const { delete: remove } = docs; docs.delete = async () => { throw new Error('offline'); }; const cleared = await call(home, DEMO, 'DELETE'); docs.delete = remove; assert.deepEqual([cleared.status, cleared.body], [200, { cleared: true, keptProject: false, projectName: '示範：活動報名網站' }], '檔案刪不掉也照樣清');
  const left = await dump(); note('cleared', left); for (const table of ['projects', 'project_events', 'cards', 'card_log', 'card_msgs', 'messages', 'card_reviews', 'review_change_sets', 'review_change_parts', 'doc_folders', 'docs', 'card_attachments', 'decision_resolutions']) assert.deepEqual(left[table], before[table], table);
  assert.deepEqual([left.dms.map(({ id }) => id), left.notifications.map(({ id }) => id), left.message_recipients.filter(row => row.message_id === 'real').map(row => row.participant_id), left.ai_state.map(row => row.participant_id)], [['d3'], ['n2'], [amy.id], [bot.id]]);
  assert.deepEqual([await setting('review'), await setting('join_settings'), await setting('demo_data')], [{ [A]: { need: 2 } }, { [A]: { open: true, note: 'n' } }, null]); assert.deepEqual(left.app_settings.map(({ key }) => key).toSorted(), before.app_settings.map(({ key }) => key).toSorted());
  const projectsOf = async who => (await db.get('SELECT projects FROM participants WHERE id = ?', who.id)).projects; assert.deepEqual([await projectsOf(amy), await projectsOf(home), await projectsOf(boss)], [A, A, A], '只剩示範專案的人，換到第一個專案');

  // ---------- 撞名、撞代號、壞掉的設定 ----------
  const today = new Date().toISOString().slice(5, 10); await db.run("INSERT INTO projects (id, name, archived, created_at) VALUES ('p1', '示範：活動報名網站', 0, 'x'), ('p2', '示範：會員入口網站', 0, 'x'), ('p3', 'Demo: event sign-up site', 1, 'x')"); await db.run("UPDATE participants SET name = '示範開發助手' WHERE id = ?", amy.id); await save('slug:p1', 'demo'); await save('pcode:p1', 'DEMO'); await save('review', '{'); await save('join_settings', 'null'); await refresh();
  const clash = await ok(boss, DEMO, 'POST'); assert.deepEqual([clash.projectName, clash.people], [`示範：活動報名網站（${today}）`, ['示範產品負責人', '示範開發助手2', '示範設計助手', '示範開發助手2']]); assert.equal((await db.get('SELECT name FROM projects WHERE id = ?', clash.extraProjects[0])).name, `示範：會員入口網站（${today}）`); assert.deepEqual([await setting(`slug:${clash.projectId}`), await setting(`pcode:${clash.projectId}`), Object.keys(await setting('review')), Object.keys(await setting('join_settings')).length], [null, null, [clash.projectId], 2]);
  assert.ok((await db.all('SELECT text FROM messages WHERE project = ?', clash.projectId)).some(({ text }) => text.startsWith('[接單] 「報名成功寄確認信」')), '沒有代號就寫標題');
  // 有人留了自己的卡：專案留著；第二個專案另外算
  await db.run("INSERT INTO messages (id, author_id, text, request_id, project, created_at) VALUES ('mine', ?, 'x', 'mine', ?, 'x')", boss.id, clash.extraProjects[0]); const kept = await ok(boss, DEMO, 'DELETE'); assert.deepEqual([kept.keptProject, (await db.all('SELECT id FROM projects WHERE id = ANY(?)', [clash.projectId, ...clash.extraProjects])).map(({ id }) => id), Object.keys(await setting('join_settings'))], [false, clash.extraProjects, clash.extraProjects]); assert.equal(await projectsOf(boss), `${A},${clash.extraProjects[0]}`);
  await db.run("UPDATE projects SET archived = 1 WHERE id = 'p1' OR id = 'p2'"); await db.run("DELETE FROM app_settings WHERE key IN ('slug:p1', 'pcode:p1')"); await refresh();
  const english = await ok(boss, DEMO, 'POST', { lang: 'en' }); assert.equal(english.projectName, 'Demo: event sign-up site', '封存的不算撞名'); note('english', (await dump()).messages.map(({ text }) => text)); await call(boss, '/api/cards', 'POST', { project: english.projectId, title: 'Mine', requestId: 'mine' }); assert.equal((await ok(boss, DEMO, 'DELETE')).keptProject, true); assert.ok(await setting(`pnomax:${english.projectId}`), '留著的專案，設定也留著');
  await save('demo_data', '{'); assert.deepEqual(await ok(boss, DEMO), { loaded: false }, '壞掉的標記當作沒有'); await db.run("DELETE FROM app_settings WHERE key = 'demo_data'");

  // ---------- 內容不是 JSON、做到一半失敗、同時按 ----------
  const quiet = await sizes(), stored = files().length; await db.run("ALTER TABLE card_attachments ADD CONSTRAINT stop_here CHECK (human_only = 9) NOT VALID"); assert.equal(said(await call(boss, DEMO, 'POST')), '500 INTERNAL'); assert.deepEqual([await sizes(), files().length - stored], [quiet, 1], '現況：資料庫什麼都沒留，檔案留著'); await db.run('ALTER TABLE card_attachments DROP CONSTRAINT stop_here');
  const twice = await Promise.all([call(boss, DEMO, 'POST', new TextEncoder().encode('{"lang":')), call(boss, DEMO, 'POST')]); assert.deepEqual(twice.map(said).toSorted(), ['409 DEMO_LOADED', 'ok']);
  await db.run("UPDATE app_settings SET value = ? WHERE key = 'demo_data'", JSON.stringify({ project: twice.find(({ status }) => status === 200).body.projectId, projectName: 'Old' })); assert.deepEqual((await ok(boss, DEMO, 'DELETE')), { cleared: true, keptProject: false, projectName: 'Old' }, '舊版的標記沒有成員、文件清單');
  console.log('demo-contract-test：全部通過');
} finally { await kit.close(); }
