// 專案的一生：建立、封存、還原、刪除（移入復原區）、復原、到期清除，和清除後留下什麼。
// 用法：node scripts/project-lifecycle-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('project-lifecycle-contract', { peopleCheckMs: '1', projectsCheckMs: '1' });
const { db, docs, call, ok, fails, note, outcomes, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案', AT = '2026-01-01T00:00:00.000Z';
const add = async (table, row) => db.run(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
try {
  const admin = await person('Admin', [A, B]), lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), cross = await person('Cross', [A, B]), second = await person('Second', [A, B]);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  await db.run("UPDATE app_settings SET value = ? WHERE key = 'cross_roles'", JSON.stringify({ add: [cross.id], remove: [], frozen: AT }));
  await db.run('UPDATE participants SET is_admin = 1 WHERE id IN (?, ?)', admin.id, second.id); await db.run("UPDATE app_settings SET value = 'x' WHERE key = 'people_ver'");
  const helper = await ai(amy, 'Helper', [A]);
  const everyone = [amy, lead, helper, null];
  const projects = () => db.all('SELECT name, archived, visibility, workspace_id, created_by, deleted_at IS NOT NULL AS deleted, deleted_by, purge_at, paused_ais, purged_at IS NOT NULL AS purged FROM projects ORDER BY rowid');
  const saved = async what => note(what, { projects: await projects(), people: await db.all('SELECT name, status, projects FROM participants ORDER BY rowid'),
    settings: await db.all("SELECT split_part(key, ':', 1) AS kind, split_part(key, ':', 2) AS id, regexp_replace(value, '[0-9a-f]{8}-[0-9a-f-]{27}', '<uuid>', 'g') AS value FROM app_settings WHERE key ~ '^(slug|pcode|pcodeold|workflow|flowV2|project_leaders)' ORDER BY rowid"),
    claims: await db.all('SELECT kind, value, project_id FROM project_identity_claims ORDER BY rowid'), columns: await db.all('SELECT * FROM project_statuses ORDER BY rowid').then(rows => rows.map(({ rowid: _, ...row }) => row)).catch(error => error.code),
    events: await db.all('SELECT project_id, actor_id, text FROM project_events ORDER BY id'), audit: await db.all('SELECT workspace_id, project, actor_id, action, target_id, detail FROM audit_log ORDER BY seq'),
    notices: await db.all('SELECT p.name, n.kind, n.detail FROM account_notices n JOIN participants p ON p.id = n.participant_id ORDER BY n.rowid, p.rowid') });

  // ---------- 建立 ----------
  const create = (body, who = admin) => call(who, '/api/projects', 'POST', body);
  for (const who of everyone) await create({ name: 'Nope' }, who);
  for (const body of [{}, { name: 'x'.repeat(21) }, { name: 'a,b' }, { name: A }, { name: 'P', visibility: 'x' }, { name: 'P', statuses: 'x' }, { name: 'P', statuses: [] }, { name: 'P', code: 'A' }, { name: 'P', slug: 'a' }, { name: 'P', slug: 'api' }, { name: 'P', flowTemplates: 'x' }, { name: 'P', flowTemplates: ['nope'] }]) await create(body);
  await create({ name: 'Plain' }); await create({ name: '中文專案' }); await create({ name: 'Hidden', visibility: 'private', code: 'hid', slug: 'Hidden-One' }); await create({ name: 'Open', visibility: 'open' });
  for (const body of [{ name: 'Plain' }, { name: 'Other', code: 'HID' }, { name: 'Other', slug: 'hidden-one' }]) await create(body);
  await create({ name: 'Flow', flowTemplates: ['dev-quick'], code: 'FLO' }); await create({ name: 'Flow 2', flowTemplates: [] });
  await saved('created'); outcomes('ok×7 NOT_ADMIN×2 FORBIDDEN INVALID_TOKEN INVALID_REQUEST×3 NAME_TAKEN INVALID_REQUEST×4 INVALID_SLUG×2 INVALID_REQUEST×2 ok×4 NAME_TAKEN CODE_TAKEN SLUG_TAKEN ok×2');
  // 成員也能建；要先申請時，核准的人不會變成負責人
  await db.run("UPDATE workspaces SET create_projects = 'members' WHERE id = 'default'"); await create({ name: 'By Amy' }, amy);
  await db.run("UPDATE workspaces SET create_projects = 'approval' WHERE id = 'default'"); await create({ name: 'No' }, amy);
  const asks = '/api/project-creation-requests', ask = async more => (await call(amy, asks, 'POST', { requestId: `ask-${more.name}`, reason: 'Need it', ...more })).body.id;
  const wanted = await ask({ name: 'Wanted', code: 'WAN', visibility: 'private' }), clash = await ask({ name: 'Clash', slug: 'clash' }), gone = await ask({ name: 'Gone' });
  await create({ name: 'Clash' });
  for (const [request, who] of [[wanted, amy], [wanted, admin], [wanted, admin], [clash, admin]]) await call(who, `${asks}/${request}/approve`, 'POST');
  await db.run("UPDATE workspaces SET create_projects = 'admins' WHERE id = 'default'"); await call(admin, `${asks}/${gone}/approve`, 'POST'); await call(admin, `${asks}?scope=review`);
  await saved('asked for'); outcomes('ok NOT_ADMIN ok×4 NOT_ADMIN ok×2 NAME_TAKEN RECOVERY_CHANGED ok');
  const id = Object.fromEntries((await db.all('SELECT id, name FROM projects')).map(row => [row.name, row.id]));

  // ---------- 封存、還原 ----------
  const act = (project, action, who = admin, body) => call(who, `/api/projects/${project}/${action}`, 'POST', body);
  for (const action of ['archive', 'unarchive', 'delete', 'restore']) { for (const who of everyone) await act(B, action, who); await act('nope', action); }
  const { cardId } = await ok(lead, '/api/cards', 'POST', { project: A, title: 'Open', requestId: 'open', ownerId: amy.id });
  await act(A, 'archive', lead); await db.run("UPDATE cards SET status = '已完成'"); await act(A, 'archive', lead); await act(A, 'archive', lead);
  await call(lead, `/api/cards/${cardId}`); await act(A, 'unarchive', lead); await act(A, 'unarchive', lead);
  await saved('archived and back'); outcomes('NOT_ADMIN×2 FORBIDDEN INVALID_TOKEN NOT_FOUND NOT_ADMIN×2 FORBIDDEN INVALID_TOKEN NOT_FOUND NOT_ADMIN×3 INVALID_TOKEN NOT_FOUND NOT_ADMIN×3 INVALID_TOKEN NOT_FOUND ok HAS_OPEN_CARDS ok×2 CARD_FORBIDDEN ok×2');

  // ---------- 刪除 ----------
  const target = id.Plain, only = await ai(admin, 'Only', [target]), both = await ai(admin, 'Both', [target, A]), off = await ai(admin, 'Off', [target]);
  await ok(admin, `/api/my-ais/${off.id}/disable`, 'POST');
  const card = async (more, project = target) => { const made = await ok(admin, '/api/cards', 'POST', { project, title: `Card ${++count}`, reason: 'why', requestId: `c${count}`, ...more }); return Number(made.legacyId.slice(2)) - 100; };
  let count = 0;
  const plain = await card(), parent = await card(), child = await card(), reviewed = await card(), flowed = await card(), decided = await card(), linked = await card(), batched = await card(), oldBatch = await card(), kept = await card({}, A);
  const message = async (text, project = target) => (await ok(admin, '/api/messages', 'POST', { project, text, requestId: `m${++count}`, recipientIds: [both.id] })).messageId;
  const said = await message('Hello'), approved = await message('Approve?'), elsewhere = await message('Keep', A);
  await db.run('UPDATE cards SET parent_seq = ? WHERE seq = ?', parent, child); await db.run("UPDATE cards SET decision_at = ? WHERE seq = ?", AT, decided);
  await add('card_reviews', { id: 'rev_1', card_seq: reviewed, project: target, ev: 'pass', version: '1', actor_id: admin.id, at: AT });
  await add('card_flows', { card_seq: flowed, flow_id: 'f', revision: 1, snapshot: '{}', set_by: admin.id, at: AT });
  await add('card_msgs', { card_seq: linked, message_id: approved }); await add('approvals', { message_id: approved, action: 'push', repo: '', target: '', participant_id: admin.id, project: target, reply_id: approved, at: AT });
  const keyOf = async seq => { const row = await db.get('SELECT proj_no FROM cards WHERE seq = ?', seq); return `PLAI-${row.proj_no}`; };
  const batch = async (name, cards) => add('batches', { id: `batch_${name}`, project: target, version: 1, status: 'draft', content: JSON.stringify({ cards }), created_by: admin.id, created_at: AT, updated_by: admin.id, updated_at: AT });
  await batch('now', [await keyOf(batched)]); await batch('old', []); await add('batch_versions', { batch_id: 'batch_old', version: 1, status: 'draft', content: JSON.stringify({ cards: [await keyOf(oldBatch)] }), by_id: admin.id, at: AT });
  for (const [name, project] of [['plain', target], ['attached', target], ['kept', A]]) {
    await add('docs', { id: `doc_${name}`, project, name, ext: 'md', mime: 'text/markdown', size: 3, sha256: 'x', uploader_id: admin.id, created_at: AT, updated_at: AT }); await docs.put(`docs/doc_${name}`, new Uint8Array([1]));
    await add('files', { id: `fil_${name}`, uploader_id: admin.id, name, ext: 'txt', mime: 'text/plain', size: 3, sha256: 'x', declared: 1, message_id: project === A ? elsewhere : said, created_at: AT, expires_at: Date.now() + 1e9 });
    await add('kb_chunks', { id: `chunk_${name}`, project, doc_id: `doc_${name}`, idx: 0, content: name, doc_sha256: 'x', created_at: AT });
    await add('doc_folders', { id: `fold_${name}`, project, name, created_at: AT });
    await add('kb_pages', { id: `page_${name}`, project, kind: 'topic', title: name, body: '', status: 'ok', author_id: admin.id, created_at: AT, updated_at: AT });
    await add('skills', { id: `skill_${name}`, project, name, version: 1, files: '[]', sha256: 'x', size: 1, status: 'published', uploaded_by: admin.id, uploaded_at: AT });
    await add('skill_installs', { ai_id: both.id, skill_id: `skill_${name}`, at: AT });
    await add('dms', { id: `dm_${name}`, project, human_id: admin.id, ai_id: both.id, from_id: admin.id, text: name, request_id: name, created_at: AT });
    await add('notifications', { id: `ntf_${name}`, recipient_id: both.id, message_id: `dm_${name}`, status: 'pending', reasons: '["dm"]', created_at: AT });
    await add('join_requests', { id: `join_${name}`, project, participant_id: name === 'attached' ? lead.id : amy.id, created_at: AT });
  }
  await add('card_attachments', { doc_id: 'doc_attached', card_seq: plain });
  await call(admin, `/api/projects/${target}/preference`, 'PUT', { starred: true }); await call(admin, `/api/projects/${target}`, 'PATCH', { description: 'About' });
  // 每張跟專案有關的表各有幾列
  const tables = await db.all("SELECT table_name AS name, column_name AS key FROM information_schema.columns WHERE table_schema = current_schema() AND column_name IN ('project', 'project_id') ORDER BY 1, 2");
  const inventory = async what => {
    const rows = {};
    for (const { name, key } of tables) for (const { project, n } of await db.all(`SELECT ${key} AS project, COUNT(*) AS n FROM ${name} GROUP BY 1`)) if ([target, A, id.Hidden, id.Open].includes(project)) rows[`${name} ${project}`] = Number(n);
    const files = []; for (const name of ['plain', 'attached', 'kept']) files.push([name, !!await docs.get(`docs/doc_${name}`)]);
    note(what, { rows, files, cards: await db.all('SELECT title, reason, status, parent_seq IS NOT NULL AS child FROM cards ORDER BY seq'), docs: await db.all('SELECT id, name, folder_id, sha256, size, deleted_at IS NOT NULL AS deleted FROM docs ORDER BY rowid'),
      messages: await db.all('SELECT text, deleted_at IS NOT NULL AS deleted, purged_at IS NOT NULL AS purged FROM messages ORDER BY seq'), notifications: await db.all('SELECT status, COUNT(*) AS n FROM notifications GROUP BY 1 ORDER BY 1'),
      installs: await db.all('SELECT skill_id FROM skill_installs ORDER BY rowid'), files2: await db.all('SELECT id, expires_at <= ? AS expired, deleted_at IS NOT NULL AS deleted FROM files ORDER BY rowid', Date.now()) });
  };
  const preview = (project, what = 'delete-preview', who = admin) => call(who, `/api/projects/${project}/${what}`);
  await preview(target); await act(target, 'delete', admin, { confirmName: 'Plain' }); // 還沒封存
  await db.run("UPDATE cards SET status = '已完成'"); await ok(admin, `/api/projects/${target}/archive`, 'POST');
  await preview(target); for (const who of everyone) await preview(target, 'delete-preview', who); await preview('nope');
  for (const confirmName of [undefined, 'plain', 'Plain']) await act(target, 'delete', admin, { confirmName }); // 最後一次：還沒重新登入
  await kit.signIn(admin); pushed();
  await inventory('before deleting');
  await ok(admin, `/api/projects/${target}/delete`, 'POST', { confirmName: ' Plain ' });
  await inventory('deleted'); await saved('deleted'); outcomes('ok×19 NOT_ARCHIVED×2 ok×2 NOT_ADMIN×3 INVALID_TOKEN NOT_FOUND INVALID_REQUEST×2 PASSWORD_REQUIRED ok');
  for (const who of [admin, ...everyone]) { await call(who, '/api/projects/deleted'); await call(who, '/api/projects/deleted?expired=1'); await call(who, '/api/project-deletions'); }
  await preview(target); await preview(target, 'purge-preview'); await act(target, 'delete', admin, { confirmName: 'Plain' }); await act(target, 'archive'); await call(only, '/api/me?brief=1'); await call(both, '/api/me?brief=1'); await call(admin, `/api/cards?project=${target}`);

  // ---------- 復原 ----------
  await act(target, 'restore'); await act(target, 'restore'); await act(A, 'restore'); await call(only, '/api/me?brief=1'); await saved('restored'); outcomes('ok×3 NOT_ADMIN×9 INVALID_TOKEN×3 NOT_FOUND RECOVERY_ACTIVE NOT_FOUND×2 INVALID_TOKEN ok INVALID_REQUEST ok NOT_DELETED×2 ok'); await inventory('restored');
  await ok(admin, `/api/projects/${target}/delete`, 'POST', { confirmName: 'Plain' });

  // ---------- 到期清除 ----------
  await kit.runScheduled(); await inventory('not due yet');
  await db.run('UPDATE projects SET purge_at = ? WHERE id = ?', AT, target);
  await act(target, 'restore'); await call(admin, '/api/projects/deleted'); await call(admin, '/api/projects/deleted?expired=1'); await preview(target, 'purge-preview'); await preview(target, 'purge-preview', amy);
  const { delete: erase } = docs; docs.delete = async () => { throw new Error('storage down'); };
  await kit.runScheduled(); await inventory('storage down'); docs.delete = erase;
  await kit.runScheduled(); await inventory('purged'); await saved('purged'); outcomes('ok RECOVERY_EXPIRED ok×3 NOT_ADMIN');
  // 清掉就救不回來，所以留下什麼要寫死：有紀錄用到的卡片、別的專案的東西
  const titles = new Map((await db.all('SELECT seq, title FROM cards')).map(row => [row.seq, row.title]));
  assert.equal(titles.get(plain), '已刪除');
  for (const [what, seq] of Object.entries({ parent, child, reviewed, flowed, decided, linked, batched, oldBatch, kept })) assert.notEqual(titles.get(seq), '已刪除', `卡片要留著：${what}`);
  assert.deepEqual((await db.all('SELECT id, name FROM docs ORDER BY id')).map(row => [row.id, row.name]), [['doc_attached', '已刪除'], ['doc_kept', 'kept']]);
  assert.deepEqual([...docs.map.keys()], ['docs/doc_kept']);
  for (const table of ['kb_chunks', 'kb_pages', 'doc_folders', 'skills', 'dms', 'join_requests']) assert.deepEqual((await db.all(`SELECT DISTINCT project FROM ${table}`)).map(row => row.project), [A], `${table} 只清這個專案的`);
  await kit.runScheduled(); await inventory('purged again');
  await preview(target, 'purge-preview'); await act(target, 'restore'); await call(admin, '/api/projects/deleted?expired=1');
  await create({ name: 'Plain', slug: 'plain' }); // 名稱和網址可以再用

  // 文件很多：一次最多清 100 份
  await ok(admin, `/api/projects/${id.Open}/archive`, 'POST');
  await db.run("INSERT INTO docs (id, project, name, ext, mime, size, sha256, uploader_id, created_at, updated_at) SELECT 'doc_many' || g, ?, 'd' || g, 'md', 'text/markdown', 1, 'x', ?, ?, ? FROM generate_series(1, 100) g", id.Open, admin.id, AT, AT);
  await ok(admin, `/api/projects/${id.Open}/delete`, 'POST', { confirmName: 'Open' }); await db.run('UPDATE projects SET purge_at = ? WHERE id = ?', AT, id.Open);
  for (const round of [1, 2]) { await kit.runScheduled(); note(`many docs, round ${round}`, { projects: await projects(), docs: await db.all('SELECT deleted_at IS NOT NULL AS deleted, COUNT(*) AS n FROM docs WHERE project = ? GROUP BY 1', id.Open) }); }

  // 清前一個專案時，後一個剛好復原又重新刪除：期限重算，文件不能清
  const doc = (name, project) => add('docs', { id: `doc_${name}`, project, name, ext: 'md', mime: 'text/markdown', size: 1, sha256: 'x', uploader_id: admin.id, created_at: AT, updated_at: AT }).then(() => docs.put(`docs/doc_${name}`, new Uint8Array([1])));
  const first = id['中文專案'], later = id['Flow 2'], NEXT = new Date(Date.now() + 1e9).toISOString();
  for (const [project, confirmName, name] of [[first, '中文專案', 'first'], [later, 'Flow 2', 'later']]) { await ok(admin, `/api/projects/${project}/archive`, 'POST'); await doc(name, project); await ok(admin, `/api/projects/${project}/delete`, 'POST', { confirmName }); }
  await db.run('UPDATE projects SET purge_at = ? WHERE id = ?', AT, first); await db.run('UPDATE projects SET purge_at = ? WHERE id = ?', '2026-01-02T00:00:00.000Z', later);
  docs.delete = async key => { await erase(key); if (key === 'docs/doc_first') await db.run('UPDATE projects SET deleted_at = ?, purge_at = ? WHERE id = ?', new Date().toISOString(), NEXT, later); };
  await kit.runScheduled(); docs.delete = erase;
  assert.deepEqual([...docs.map.keys()], ['docs/doc_kept', 'docs/doc_later']); note('deleted again while purging', await projects());

  // 復原期 0 天：刪除當下就清掉。私人專案的通知不發給看不到的管理員
  await ok(admin, '/api/platform/settings', 'PUT', { recoveryDays: 0 });
  await ok(admin, `/api/projects/${id.Hidden}/archive`, 'POST'); await ok(admin, `/api/projects/${id.Hidden}/delete`, 'POST', { confirmName: 'Hidden' });
  await add('app_settings', { key: `pdel:${AT}:old`, value: JSON.stringify({ name: 'Old' }) }); await add('app_settings', { key: 'pdel:broken', value: 'x' }); await call(admin, '/api/project-deletions');
  await saved('at the end'); outcomes('PROJECT_PURGED RECOVERY_EXPIRED ok×12'); await inventory('at the end');
  assert.ok(kept); await fails(404, 'NOT_FOUND', admin, `/api/projects/${id.Hidden}/archive`, 'POST');
  outcomes('NOT_FOUND');
  console.log('project-lifecycle-contract-test：全部通過');
} finally {
  await kit.close();
}
