// 資料庫升級機制：以 1.0 的 schema.sql 為基準，migrations/NNN_*.sql 依序套用、記在 schema_migrations
// 1. 全新站：直接建最新結構，現有升級標成已套（不重跑）
// 2. 從 1.0 升到新版：照編號套沒套過的，資料保留
// 3. 重複啟動不重跑
// 4. 升級失敗：整個回復、錯誤訊息寫出檔名與原因、不記錄成已套
// 5. 資料庫比程式新（套過程式沒有的升級）：停下
// 6. 檔名不合規則、編號重複：停下
// 7. Cloudflare 版（scripts/migrate.js）送出的 SQL：只測純函式，不連正式庫
// 8. 程式附的 migrations/ 都合規則；openNodeDb 用的就是這套
// 用法：node scripts/migrations-test.js
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { migrateNode, listMigrations, planMigrations, versionOf, MigrationError } from '../src/migrations.js';
import { d1Steps } from './migrate.js';
import { openNodeDb } from '../src/db-node.js';

const BASE = fs.readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'); // 1.0 的結構
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-mig-'));
const dirOf = (name, files) => { const d = path.join(tmp, name); fs.mkdirSync(d); for (const [f, sql] of Object.entries(files)) fs.writeFileSync(path.join(d, f), sql); return d; };
// 新版：participants 多一欄 nickname、多一張 notes 表（schema.sql 也同步改好）
const M1 = "ALTER TABLE participants ADD COLUMN nickname TEXT NOT NULL DEFAULT '';";
const M2 = 'CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);\nCREATE INDEX IF NOT EXISTS idx_notes_body ON notes (body);';
const NEW = BASE.replace('CREATE TABLE IF NOT EXISTS participants (', "CREATE TABLE IF NOT EXISTS participants (\n  nickname TEXT NOT NULL DEFAULT '',") + '\n' + M2;
assert.notEqual(NEW, BASE, '測試用的新結構有改到');
const good = dirOf('good', { '001_add_nickname.sql': M1, '002_notes.sql': M2 });
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
const hasTable = (db, t) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const applied = db => db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map(r => r.name);

try {
  // 1. 全新站
  {
    const db = new DatabaseSync(path.join(tmp, 'fresh.db'));
    const r = migrateNode(db, { schema: NEW, dir: good });
    assert.deepEqual(r, { fresh: true, applied: [], version: 2 });
    assert.ok(cols(db, 'participants').includes('nickname') && hasTable(db, 'notes'), '用最新結構建表');
    assert.deepEqual(applied(db), ['001_add_nickname.sql', '002_notes.sql'], '現有升級標成已套');
    assert.deepEqual(migrateNode(db, { schema: NEW, dir: good }).applied, [], '再啟動不重跑');
    db.close();
  }
  // 2. 從 1.0 升到新版（1.0 的站沒有 schema_migrations 表）
  {
    const db = new DatabaseSync(path.join(tmp, 'v1.db'));
    db.exec(BASE);
    db.prepare("INSERT INTO participants (id, kind, name, role, code, token, created_at, updated_at) VALUES ('p1', 'human', '林志明', 'PO', 'c1', 't1', '2026-01-01', '2026-01-01')").run();
    assert.ok(!hasTable(db, 'schema_migrations'));
    const r = migrateNode(db, { schema: NEW, dir: good });
    assert.deepEqual(r, { fresh: false, applied: ['001_add_nickname.sql', '002_notes.sql'], version: 2 });
    assert.ok(cols(db, 'participants').includes('nickname') && hasTable(db, 'notes'));
    assert.equal(db.prepare("SELECT name FROM participants WHERE id = 'p1'").get().name, '林志明', '資料保留');
    // 3. 重複啟動不重跑（ALTER 再跑一次會報欄位重複，沒報錯＝沒重跑）
    assert.deepEqual(migrateNode(db, { schema: NEW, dir: good }).applied, []);
    // 只多一個新升級：只套那一個
    const more = dirOf('more', { '001_add_nickname.sql': M1, '002_notes.sql': M2, '003_notes_pinned.sql': 'ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;' });
    assert.deepEqual(migrateNode(db, { schema: NEW, dir: more }), { fresh: false, applied: ['003_notes_pinned.sql'], version: 3 });
    // 5. 資料庫比程式新：拿回舊的升級清單啟動 → 停下
    assert.throws(() => migrateNode(db, { schema: NEW, dir: good }), e => e instanceof MigrationError && /003_notes_pinned\.sql/.test(e.message) && /新版程式/.test(e.message));
    db.close();
  }
  // 4. 升級失敗：整個回復（同一個檔前面成功的也回復）、不記錄、訊息清楚
  {
    const db = new DatabaseSync(path.join(tmp, 'bad.db'));
    db.exec(BASE);
    const bad = dirOf('bad', { '001_add_nickname.sql': M1, '002_broken.sql': 'CREATE TABLE half (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;' });
    assert.throws(() => migrateNode(db, { schema: NEW, dir: bad }), e => e instanceof MigrationError && /migrations\/002_broken\.sql/.test(e.message) && /no_such_table/.test(e.message) && /回復/.test(e.message));
    assert.deepEqual(applied(db), ['001_add_nickname.sql'], '只記成功的');
    assert.ok(!hasTable(db, 'half'), '失敗的檔裡前面成功的語句也回復');
    assert.ok(cols(db, 'participants').includes('nickname'), '前一個升級照樣保留');
    db.close();
  }
  // 6. 檔名與編號
  assert.throws(() => listMigrations(dirOf('badname', { 'add_x.sql': 'SELECT 1;' })), /名稱不對/);
  assert.throws(() => listMigrations(dirOf('dup', { '001_a.sql': 'SELECT 1;', '001_b.sql': 'SELECT 1;' })), /編號重複/);
  assert.deepEqual(listMigrations(path.join(tmp, 'none')), [], '沒有資料夾＝沒有升級');
  assert.equal(versionOf(['001_a.sql', '010_b.sql']), 10);
  assert.deepEqual(planMigrations({ fresh: false, applied: ['001_a.sql'], files: [{ name: '001_a.sql' }, { name: '002_b.sql' }] }).apply.map(f => f.name), ['002_b.sql']);

  // 7. Cloudflare 版送出的 SQL
  const files = listMigrations(good);
  const f1 = d1Steps({ fresh: true, applied: [], files, schema: NEW, now: 'T' });
  assert.equal(f1.version, 2);
  assert.ok(f1.steps.some(s => /CREATE TABLE IF NOT EXISTS participants/.test(s.sql)), '全新 D1：建表');
  assert.ok(f1.steps.some(s => /INSERT OR IGNORE INTO schema_migrations .*'001_add_nickname\.sql'.*'002_notes\.sql'/.test(s.sql)), '全新 D1：標記已套');
  assert.ok(!f1.steps.some(s => /ALTER TABLE/.test(s.sql)), '全新 D1：不跑 ALTER');
  const o1 = d1Steps({ fresh: false, applied: ['001_add_nickname.sql'], files, schema: NEW, now: 'T' });
  assert.deepEqual(o1.steps.map(s => s.label), ['確認升級紀錄表', '套用 migrations/002_notes.sql', '補新的表與索引']);
  assert.match(o1.steps[1].sql, /CREATE TABLE IF NOT EXISTS notes .*; INSERT INTO schema_migrations \(name, applied_at\) VALUES \('002_notes\.sql', 'T'\)$/, '升級與記錄同一批');
  assert.ok(!/--/.test(o1.steps.at(-1).sql), 'SQL 註解拿掉（接成一行才不會吃掉後面）');
  assert.throws(() => d1Steps({ fresh: false, applied: ['009_future.sql'], files, schema: NEW }), /009_future\.sql/);
  const src = fs.readFileSync(new URL('./migrate.js', import.meta.url), 'utf8');
  assert.ok(/fileURLToPath\(import\.meta\.url\) === fs\.realpathSync\(process\.argv\[1\]\)/.test(src), '被 import 時不連 wrangler');

  // 8. 程式附的升級檔、openNodeDb
  const builtinDir = fileURLToPath(new URL('../migrations/', import.meta.url));
  const builtin = listMigrations(builtinDir);
  const odb = openNodeDb(path.join(tmp, 'open.db'), { legacyProjects: false });
  assert.ok(await odb.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"), 'openNodeDb 走升級機制');
  odb.close();
  // 舊自架站有資料時，流程與母卡的升級依序套用，既有資料仍可讀。
  // Reconstruct the schema before workflows, parent links and project governance.
  const withoutColumns = (source, name, columns) => source.replace(
    new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`),
    table => table.split('\n').filter(line => !columns.some(column => line.trim().startsWith(column + ' '))).join('\n').replace(/,\n\);$/, '\n);'));
  let priorSchema = BASE.replaceAll('\r\n', '\n').split('-- 新版流程每張卡的快照、步驟事件與大小紀錄。')[0]
    .replace('  parent_seq INTEGER REFERENCES cards(seq),', '')
    .replace('  is_release INTEGER NOT NULL DEFAULT 0,', '')
    .replace('  release_card_seq INTEGER REFERENCES cards(seq) ON DELETE SET NULL,', '')
    .replace(/^CREATE INDEX IF NOT EXISTS idx_cards_release[^;]+;\n/gm, '')
    .replace('CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards (parent_seq);', '')
    .replaceAll("  workspace_id TEXT NOT NULL DEFAULT 'default',\n", '')
    .replace("  platform_role TEXT NOT NULL DEFAULT 'none',\n", '')
    .replace('  status_id INTEGER,\n', '')
    .replace(/CREATE TABLE IF NOT EXISTS project_statuses \([\s\S]*?WHERE retired_at IS NULL;\s*/, '')
    .replace(/CREATE INDEX IF NOT EXISTS idx_(?:messages_purge|messages_clear|projects_recovery|projects_purge_due) [^;]+;\n/g, '');
  priorSchema = priorSchema.replace(/^CREATE INDEX IF NOT EXISTS idx_file_audit_workspace_at[^;]+;\n/m, '');
  priorSchema = priorSchema.replace(/^CREATE INDEX IF NOT EXISTS idx_invites_workspace_created[^;]+;\n/m, '');
  priorSchema = priorSchema.replace(/^CREATE VIEW IF NOT EXISTS pending_response_messages[^;]+;\n/m, '');
  priorSchema = withoutColumns(priorSchema, 'projects', ['visibility', 'board_revision', 'deleted_at', 'deleted_by', 'purge_at', 'paused_ais', 'purged_at']);
  priorSchema = withoutColumns(priorSchema, 'workspaces', ['recovery_days_override', 'secretary_enabled', 'external_sharing']);
  priorSchema = withoutColumns(priorSchema, 'messages', ['deleted_at', 'deleted_by', 'purge_at', 'clear_id', 'purged_at', 'human_text']);
  priorSchema = withoutColumns(priorSchema, 'devices', ['reauth_at', 'login_provider']);
  priorSchema = withoutColumns(priorSchema, 'participants', ['workspace_removed_at', 'is_external']);
  priorSchema = withoutColumns(priorSchema, 'invites', ['workspace_id', 'admission']);
  priorSchema = withoutColumns(priorSchema, 'secretary_rule_runs', ['wake_round']);
  priorSchema = withoutColumns(priorSchema, 'cloud_runs', ['takeover_id']);
  assert.notEqual(priorSchema, BASE);
  const previous = dirOf('previous-flow-schema', Object.fromEntries(builtin.filter(f => Number(f.name.slice(0, 3)) < 27).map(f => [f.name, f.sql])));
  const historicalKey = 'pdel:2026-01-01T00:00:00.000Z:archived-fixture';
  const historicalAt = '2026-01-01T00:00:00.000Z';
  const historicalValue = JSON.stringify({ projectId: 'archived-fixture', name: 'Old archive', by: 'fixture-user', at: historicalAt, counts: { cards: 3 } });
  const historicalAudit = { actor_id: 'fixture-user', target_id: 'archived-fixture', at: historicalAt, detail: '{}' };
  const legacyAudit = "SELECT actor_id, target_id, at, detail FROM audit_log WHERE action = 'project.legacy_purge'";
  const legacy = new DatabaseSync(path.join(tmp, 'before-flow.db'));
  try {
    migrateNode(legacy, { schema: priorSchema, dir: previous });
    legacy.exec("INSERT INTO projects (id, name, created_at) VALUES ('fixture', '原本的專案', '2026-01-01')");
    legacy.prepare('INSERT INTO messages (id, author_id, text, project, reply_from, created_at) VALUES (?,?,?,?,?,?)')
      .run('migration-msg', 'old-ai', '舊版的待回覆訊息', 'fixture', '["p_one"]', historicalAt);
    legacy.prepare('INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES (?,?,?,?,?)')
      .run('migration-notif', 'p_one', 'migration-msg', '["mention"]', historicalAt);
    legacy.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(historicalKey, historicalValue);
    legacy.prepare('INSERT INTO cards (uid, title, project, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(
      'old-board-card', '原本的卡', 'fixture', '進行中', 'fixture-user', '2026-01-01', '2026-01-01');
    assert.ok(!hasTable(legacy, 'card_flows'));
    const parentColumn = () => legacy.prepare("SELECT name FROM pragma_table_info('cards') WHERE name = 'parent_seq'").get();
    assert.equal(parentColumn(), undefined);
    assert.deepEqual(migrateNode(legacy, { schema: BASE, dir: builtinDir }).applied,
      ['027_flow_v2.sql', '028_flow_runs.sql', '029_flow_deliveries.sql', '030_card_parents.sql',
        '031_project_statuses.sql', '032_members_access.sql', '033_access_defaults_and_templates.sql',
        '034_audit_log.sql', '035_device_reauth.sql', '036_message_recovery.sql', '037_project_recovery.sql', '038_workspace_delete_policy.sql',
        '039_project_creation_requests.sql', '040_project_identity_claims.sql', '041_directory_identities.sql', '042_account_review_actors.sql',
        '043_workspace_attachments.sql', '044_workspace_admission.sql', '045_recovery_purge.sql', '046_clear_stale_flow_asks.sql', '047_shared_skills.sql', '048_push_subscriptions.sql',
        '049_pending_response_messages.sql', '050_card_releases.sql', '051_external_agents.sql', '052_chatgpt_oauth.sql', '053_chatgpt_refresh.sql', '054_secretary_policy.sql', '055_external_sharing.sql', '056_chatgpt_test_events.sql', '057_secretary_activity.sql', '058_standing_grants.sql', '059_secretary_approvals.sql', '060_secretary_rules.sql', '061_secretary_requests.sql', '062_secretary_tracking.sql', '063_secretary_shared_tasks.sql', '064_secretary_coordination.sql', '065_standing_dispatches.sql', '066_secretary_followups.sql', '067_secretary_backup.sql', '068_secretary_callback_health.sql', '069_message_human_text.sql']);
    assert.ok(hasTable(legacy, 'secretary_approvals'));
    assert.equal(parentColumn().name, 'parent_seq');
    // 069: authorship of earlier messages is unknown, so they count as composed by Aigile.
    assert.equal(legacy.prepare("SELECT human_text FROM messages WHERE id = 'migration-msg'").get().human_text, null);
    assert.equal(legacy.prepare("SELECT recipient_id FROM pending_response_messages WHERE notification_id = 'migration-notif'").get().recipient_id, 'p_one');
    legacy.prepare("UPDATE notifications SET status = 'acked' WHERE id = 'migration-notif'").run();
    assert.equal(legacy.prepare("SELECT 1 FROM pending_response_messages WHERE notification_id = 'migration-notif'").get(), undefined);
    assert.ok(['card_flows', 'card_step_events', 'card_sizes', 'flow_runs', 'flow_deliveries'].every(t => hasTable(legacy, t)));
    assert.equal(legacy.prepare("SELECT name FROM projects WHERE id = 'fixture'").get().name, '原本的專案');
    assert.deepEqual({ ...legacy.prepare("SELECT workspace_id, visibility FROM projects WHERE id = 'fixture'").get() },
      { workspace_id: 'default', visibility: 'review' });
    assert.deepEqual({ ...legacy.prepare("SELECT status, status_id FROM cards WHERE uid = 'old-board-card'").get() },
      { status: '進行中', status_id: null });
    assert.equal(legacy.prepare('SELECT value FROM app_settings WHERE key = ?').get(historicalKey).value, historicalValue);
    assert.deepEqual(legacy.prepare(legacyAudit).all().map(row => ({ ...row })), [historicalAudit]);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'flow_deliver_%'").get().n, 3);
    assert.deepEqual(migrateNode(legacy, { schema: BASE, dir: builtinDir }).applied, []);
  } finally {
    legacy.close();
  }
  // Upgrade a deployed version without changing its existing functional hierarchy.
  const releaseFixture = `
    INSERT INTO cards (seq, uid, title, project, created_by, created_at, updated_at) VALUES
      (101, 'release', '2.0.11', 'fixture', 'user', '2026-01-01', '2026-01-01'),
      (102, 'lookalike', '2.0.11', 'fixture', 'user', '2026-01-01', '2026-01-01'),
      (103, 'child', 'Existing child', 'fixture', 'user', '2026-01-01', '2026-01-01');
    UPDATE cards SET parent_seq = 101 WHERE seq = 103;
    INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at)
      VALUES (101, 'ad36885d-ba6b-4660-90d9-1a9d1f5a1055', 1, '{}', 'user', '2026-01-01');
  `;
  const releaseSelection = 'SELECT seq, parent_seq, is_release, release_card_seq FROM cards WHERE seq >= 101 ORDER BY seq';
  const backfilled = [
    { seq: 101, parent_seq: null, is_release: 1, release_card_seq: null },
    { seq: 102, parent_seq: null, is_release: 0, release_card_seq: null },
    { seq: 103, parent_seq: 101, is_release: 0, release_card_seq: 101 },
  ];
  // Builtin migrations up to `last`, with their PostgreSQL overrides, so an upgrade can stop at any version.
  const migrationsThrough = (name, last) => {
    const dir = dirOf(name, Object.fromEntries(builtin.filter(f => Number(f.name.slice(0, 3)) <= last).map(f => [f.name, f.sql])));
    fs.mkdirSync(path.join(dir, 'pg'));
    for (const file of builtin.filter(f => Number(f.name.slice(0, 3)) <= last)) {
      const override = path.join(builtinDir, 'pg', file.name);
      if (fs.existsSync(override)) fs.copyFileSync(override, path.join(dir, 'pg', file.name));
    }
    return dir;
  };
  // The schema before 050: the secretary tables come from their own migrations, not from schema.sql.
  const beforeReleaseDir = migrationsThrough('before-release', 49);
  const beforeRelease = withoutColumns(withoutColumns(withoutColumns(withoutColumns(BASE, 'workspaces', ['secretary_enabled', 'external_sharing']), 'participants', ['is_external']), 'cloud_runs', ['takeover_id']), 'messages', ['human_text'])
    .replace(/CREATE TABLE IF NOT EXISTS secretary_work[^;]+;/, '')
    .replace(/CREATE TABLE IF NOT EXISTS secretary_rule(s|_runs)[^;]+;/g, '')
    .replace(/CREATE (UNIQUE )?INDEX IF NOT EXISTS idx_rule(s|_runs)_[a-z]+ ON secretary_rule[^;]+;/g, '')
    .replace(/CREATE INDEX IF NOT EXISTS idx_audit_target[^;]+;/, '')
    .replace(/CREATE TABLE IF NOT EXISTS chatgpt_grants[^;]+;/, '')
    .replace(/CREATE TABLE IF NOT EXISTS secretary_(subscriptions|alerts)[^;]+;/g, '')
    .replace(/CREATE (UNIQUE )?INDEX IF NOT EXISTS idx_secretary_(subscriptions|alerts)_[a-z]+ ON [^;]+;/g, '')
    .replace(/CREATE TABLE IF NOT EXISTS secretary_(deliveries|reads|followups)[^;]+;/g, '')
    .replace(/CREATE INDEX IF NOT EXISTS idx_secretary_(deliveries|followups)_[a-z]+ ON [^;]+;/g, '')
    .replace('  is_release INTEGER NOT NULL DEFAULT 0,', '')
    .replace('  release_card_seq INTEGER REFERENCES cards(seq) ON DELETE SET NULL,', '')
    .replace(/^CREATE INDEX IF NOT EXISTS idx_cards_release[^;]+;\n/gm, '');
  {
    const sqlite = new DatabaseSync(':memory:');
    try {
      migrateNode(sqlite, { schema: beforeRelease, dir: beforeReleaseDir });
      sqlite.exec(releaseFixture);
      assert.deepEqual(migrateNode(sqlite, { schema: BASE, dir: builtinDir }).applied, ['050_card_releases.sql', '051_external_agents.sql', '052_chatgpt_oauth.sql', '053_chatgpt_refresh.sql', '054_secretary_policy.sql', '055_external_sharing.sql', '056_chatgpt_test_events.sql', '057_secretary_activity.sql', '058_standing_grants.sql', '059_secretary_approvals.sql', '060_secretary_rules.sql', '061_secretary_requests.sql', '062_secretary_tracking.sql', '063_secretary_shared_tasks.sql', '064_secretary_coordination.sql', '065_standing_dispatches.sql', '066_secretary_followups.sql', '067_secretary_backup.sql', '068_secretary_callback_health.sql', '069_message_human_text.sql']);
      assert.ok(hasTable(sqlite, 'secretary_work'));
      assert.ok(hasTable(sqlite, 'secretary_rules') && hasTable(sqlite, 'secretary_rule_runs'));
      assert.deepEqual(sqlite.prepare(releaseSelection).all().map(row => ({ ...row })), backfilled);
    } finally {
      sqlite.close();
    }
  }
  // Secretary data written before 063 and 066 survives the upgrade, and the rows those migrations
  // back-fill hold what the program reads afterwards: one delivery per live subscription of the same
  // agent and owner for each accepted reminder, one 'legacy' read per earlier read, and the first
  // acceptance copied from the acceptance already recorded.
  const through062 = migrationsThrough('through-062', 62);
  const through065 = migrationsThrough('through-065', 65);
  const secretaryFixture = `
    INSERT INTO secretary_subscriptions (id, grant_hash, workspace_id, agent_id, owner_id, event, projects, work, sealed, started_at, renewed_at, expires_at, ended_at) VALUES
      ('sub-live', 'grant-1', 'ws-1', 'ai-1', 'owner-1', 'blocked', '["p1"]', '[]', 'sealed-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1767312000000, NULL),
      ('sub-ended', 'grant-2', 'ws-1', 'ai-1', 'owner-1', 'blocked', '["p1"]', '[]', 'sealed-2', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1767312000000, '2026-01-01T06:00:00.000Z'),
      ('sub-other-owner', 'grant-3', 'ws-1', 'ai-1', 'owner-2', 'blocked', '["p1"]', '[]', 'sealed-3', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1767312000000, NULL);
    INSERT INTO secretary_alerts (id, workspace_id, agent_id, owner_id, project, card_uid, card_number, blocked_since, detected_at, event_id, attempts, sent_at, accepted_at, last_status, read_at) VALUES
      ('alert-accepted', 'ws-1', 'ai-1', 'owner-1', 'p1', 'card-1', 'P1-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', 'event-a', 2, '2026-01-01T00:11:00.000Z', '2026-01-01T00:11:05.000Z', 202, '2026-01-01T00:20:00.000Z'),
      ('alert-open', 'ws-1', 'ai-1', 'owner-1', 'p1', 'card-2', 'P1-2', '2026-01-01T00:00:00.000Z', '2026-01-01T00:12:00.000Z', 'event-b', 1, '2026-01-01T00:12:30.000Z', NULL, 500, NULL),
      ('alert-read', 'ws-1', 'ai-1', 'owner-1', 'p1', 'card-3', 'P1-3', '2026-01-01T00:00:00.000Z', '2026-01-01T00:13:00.000Z', NULL, 0, NULL, NULL, NULL, '2026-01-01T00:30:00.000Z');
    INSERT INTO secretary_rules (id, workspace_id, agent_id, owner_id, project, name, trigger_spec, timezone, action, notify, timeout_minutes, on_timeout, status, source, created_at, updated_at, active_since) VALUES
      ('rule-1', 'ws-1', 'ai-1', 'owner-1', 'p1', 'Morning check', '{"daily":"09:00"}', 'Asia/Taipei', 'check', '["agent"]', 30, 'notify', 'active', 'owner', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO secretary_rule_runs (id, rule_id, slot, slot_at, state, due_at, created_at) VALUES
      ('run-accepted', 'rule-1', '2026-01-01T09:00', '2026-01-01T01:00:00.000Z', 'pending', '2026-01-01T01:30:00.000Z', '2026-01-01T01:00:00.000Z'),
      ('run-open', 'rule-1', '2026-01-02T09:00', '2026-01-02T01:00:00.000Z', 'pending', '2026-01-02T01:30:00.000Z', '2026-01-02T01:00:00.000Z');
    INSERT INTO secretary_rule_wakes (run_id, event_id, attempts, sent_at, accepted_at, last_status) VALUES
      ('run-accepted', 'event-r', 1, '2026-01-01T01:00:01.000Z', '2026-01-01T01:00:02.000Z', 202),
      ('run-open', 'event-s', 3, '2026-01-02T01:00:01.000Z', NULL, 503);
  `;
  // Rows the program wrote between 063 and 066: one delivery still waiting, one accepted.
  const deliveriesBefore066 = `
    INSERT INTO secretary_deliveries (subscription_id, item_id, kind, event_id, attempts, sent_at, accepted_at, last_status) VALUES
      ('sub-live', 'alert-open', 'alert', 'event-c', 1, '2026-01-01T02:00:00.000Z', NULL, NULL),
      ('sub-live', 'run-open', 'rule_run', 'event-d', 1, '2026-01-02T02:00:00.000Z', '2026-01-02T02:00:03.000Z', 202);
  `;
  async function checkSecretaryBackfill({ migrate, exec, all }) {
    await migrate(beforeRelease, beforeReleaseDir);
    assert.deepEqual(await migrate(beforeRelease, through062), ['050_card_releases.sql', '051_external_agents.sql', '052_chatgpt_oauth.sql', '053_chatgpt_refresh.sql', '054_secretary_policy.sql', '055_external_sharing.sql', '056_chatgpt_test_events.sql', '057_secretary_activity.sql', '058_standing_grants.sql', '059_secretary_approvals.sql', '060_secretary_rules.sql', '061_secretary_requests.sql', '062_secretary_tracking.sql']);
    await exec(secretaryFixture);
    assert.deepEqual(await migrate(beforeRelease, through065), ['063_secretary_shared_tasks.sql', '064_secretary_coordination.sql', '065_standing_dispatches.sql']);
    assert.deepEqual(await all('SELECT subscription_id, item_id, kind, event_id, attempts, sent_at, accepted_at, last_status FROM secretary_deliveries ORDER BY subscription_id, item_id'), [
      { subscription_id: 'sub-live', item_id: 'alert-accepted', kind: 'alert', event_id: 'event-a', attempts: 2, sent_at: '2026-01-01T00:11:00.000Z', accepted_at: '2026-01-01T00:11:05.000Z', last_status: 202 },
      { subscription_id: 'sub-live', item_id: 'run-accepted', kind: 'rule_run', event_id: 'event-r', attempts: 1, sent_at: '2026-01-01T01:00:01.000Z', accepted_at: '2026-01-01T01:00:02.000Z', last_status: 202 },
    ], '063: accepted reminders count as delivered to live subscriptions of the same agent and owner only');
    assert.deepEqual(await all('SELECT item_id, position, surface, read_at FROM secretary_reads ORDER BY item_id'), [
      { item_id: 'alert-accepted', position: 'legacy', surface: 'unknown', read_at: '2026-01-01T00:20:00.000Z' },
      { item_id: 'alert-read', position: 'legacy', surface: 'unknown', read_at: '2026-01-01T00:30:00.000Z' },
    ], '063: earlier reads keep one legacy position');
    assert.deepEqual(await all('SELECT id, surface FROM secretary_subscriptions ORDER BY id'), [
      { id: 'sub-ended', surface: 'unknown' }, { id: 'sub-live', surface: 'unknown' }, { id: 'sub-other-owner', surface: 'unknown' },
    ]);
    const openTask = { task_state: 'pending', task_version: 0, task_surface: null, task_position: null, task_note: null, task_at: null, claim_until: null };
    assert.deepEqual(await all('SELECT id, accepted_at, read_at, task_state, task_version, task_surface, task_position, task_note, task_at, claim_until FROM secretary_alerts ORDER BY id'), [
      { id: 'alert-accepted', accepted_at: '2026-01-01T00:11:05.000Z', read_at: '2026-01-01T00:20:00.000Z', ...openTask },
      { id: 'alert-open', accepted_at: null, read_at: null, ...openTask },
      { id: 'alert-read', accepted_at: null, read_at: '2026-01-01T00:30:00.000Z', ...openTask },
    ], '063: existing reminders become open shared tasks');
    await exec(deliveriesBefore066);
    assert.deepEqual(await migrate(BASE, builtinDir), ['066_secretary_followups.sql', '067_secretary_backup.sql', '068_secretary_callback_health.sql', '069_message_human_text.sql']);
    assert.deepEqual(await all('SELECT DISTINCT retry_at FROM secretary_deliveries'), [{ retry_at: null }], '068: existing deliveries have no retry wait');
    assert.deepEqual(await all('SELECT subscription_id, item_id, accepted_at, first_accepted_at, wake_round FROM secretary_deliveries ORDER BY subscription_id, item_id'), [
      { subscription_id: 'sub-live', item_id: 'alert-accepted', accepted_at: '2026-01-01T00:11:05.000Z', first_accepted_at: '2026-01-01T00:11:05.000Z', wake_round: 0 },
      { subscription_id: 'sub-live', item_id: 'alert-open', accepted_at: null, first_accepted_at: null, wake_round: 0 },
      { subscription_id: 'sub-live', item_id: 'run-accepted', accepted_at: '2026-01-01T01:00:02.000Z', first_accepted_at: '2026-01-01T01:00:02.000Z', wake_round: 0 },
      { subscription_id: 'sub-live', item_id: 'run-open', accepted_at: '2026-01-02T02:00:03.000Z', first_accepted_at: '2026-01-02T02:00:03.000Z', wake_round: 0 },
    ], '066: the first acceptance is the acceptance already recorded');
    assert.deepEqual(await all('SELECT id, wake_round FROM secretary_alerts ORDER BY id'), [
      { id: 'alert-accepted', wake_round: 0 }, { id: 'alert-open', wake_round: 0 }, { id: 'alert-read', wake_round: 0 },
    ]);
    assert.deepEqual(await all('SELECT id, state, wake_round FROM secretary_rule_runs ORDER BY id'), [
      { id: 'run-accepted', state: 'pending', wake_round: 0 }, { id: 'run-open', state: 'pending', wake_round: 0 },
    ]);
    assert.deepEqual(await all('SELECT run_id, accepted_at FROM secretary_rule_wakes ORDER BY run_id'), [
      { run_id: 'run-accepted', accepted_at: '2026-01-01T01:00:02.000Z' }, { run_id: 'run-open', accepted_at: null },
    ], 'old wake records stay');
    assert.deepEqual(await all('SELECT item_id FROM secretary_followups'), []);
    assert.deepEqual(await migrate(BASE, builtinDir), [], 'restart does not repeat the back-fill');
    assert.equal((await all('SELECT item_id FROM secretary_deliveries')).length, 4);
  }
  {
    const sqlite = new DatabaseSync(':memory:');
    try {
      await checkSecretaryBackfill({
        migrate: (schema, dir) => migrateNode(sqlite, { schema, dir }).applied,
        exec: sql => sqlite.exec(sql),
        all: sql => sqlite.prepare(sql).all().map(row => ({ ...row })),
      });
    } finally {
      sqlite.close();
    }
  }
  if (process.env.AIGILE_TEST_PG_URL) {
    const { assertTestPgUrl, migratePg, testSchemaFor } = await import('../src/db-pg.js');
    const { default: pg } = await import('pg');
    const connectionString = assertTestPgUrl(process.env.AIGILE_TEST_PG_URL);
    const schemaName = testSchemaFor(path.join(tmp, 'before-governance'));
    const pgPool = new pg.Pool({ connectionString, max: 1 });
    try {
      await pgPool.query(`CREATE SCHEMA ${schemaName}`);
      await pgPool.query(`SET search_path TO ${schemaName}`);
      await migratePg(pgPool, { schema: priorSchema, dir: previous });
      const through030 = path.join(tmp, 'through-030');
      fs.mkdirSync(path.join(through030, 'pg'), { recursive: true });
      for (const file of builtin.filter(f => Number(f.name.slice(0, 3)) <= 30)) {
        fs.writeFileSync(path.join(through030, file.name), file.sql);
        const override = path.join(builtinDir, 'pg', file.name);
        if (fs.existsSync(override)) fs.copyFileSync(override, path.join(through030, 'pg', file.name));
      }
      assert.equal((await migratePg(pgPool, { schema: priorSchema, dir: through030 })).version, 30);
      await pgPool.query("INSERT INTO projects (id, name, created_at) VALUES ('fixture', 'Existing project', '2026-01-01')");
      await pgPool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [historicalKey, historicalValue]);
      const parent = await pgPool.query("INSERT INTO cards (uid, title, project, created_by, created_at, updated_at) VALUES ('parent', 'Parent card', 'fixture', 'fixture-user', '2026-01-01', '2026-01-01') RETURNING seq");
      await pgPool.query("INSERT INTO cards (uid, title, project, parent_seq, status, created_by, created_at, updated_at) VALUES ('child', 'Child card', 'fixture', $1, $2, 'fixture-user', '2026-01-01', '2026-01-01')", [parent.rows[0].seq, '進行中']);
      await pgPool.query(releaseFixture.replace("'child', 'Existing child'", "'release-child', 'Existing child'"));
      const upgraded = await migratePg(pgPool, { schema: BASE, dir: builtinDir });
      assert.deepEqual((await pgPool.query(releaseSelection)).rows, backfilled);
      assert.deepEqual(upgraded.applied, builtin.filter(f => Number(f.name.slice(0, 3)) > 30).map(f => f.name));
      assert.deepEqual((await pgPool.query("SELECT name, workspace_id, visibility FROM projects WHERE id = 'fixture'")).rows[0],
        { name: 'Existing project', workspace_id: 'default', visibility: 'review' });
      assert.deepEqual((await pgPool.query("SELECT parent_seq, status, status_id FROM cards WHERE uid = 'child'")).rows[0],
        { parent_seq: parent.rows[0].seq, status: '進行中', status_id: null });
      assert.equal((await pgPool.query('SELECT value FROM app_settings WHERE key = $1', [historicalKey])).rows[0].value, historicalValue);
      assert.deepEqual((await pgPool.query(legacyAudit)).rows, [historicalAudit]);
      assert.deepEqual((await migratePg(pgPool, { schema: BASE, dir: builtinDir })).applied, []);
      console.log(`PostgreSQL 030→${upgraded.version}: ${upgraded.applied.length} migrations, project and parent card kept`);
    } finally {
      await pgPool.end();
    }
    const { typesFor } = await import('../src/db-pg-core.js');
    const secretaryPool = new pg.Pool({ connectionString, max: 1, types: typesFor(pg) });
    try {
      const secretarySchema = testSchemaFor(path.join(tmp, 'secretary-backfill'));
      await secretaryPool.query(`CREATE SCHEMA ${secretarySchema}`);
      await secretaryPool.query(`SET search_path TO ${secretarySchema}`);
      await checkSecretaryBackfill({
        migrate: async (schema, dir) => (await migratePg(secretaryPool, { schema, dir })).applied,
        exec: sql => secretaryPool.query(sql),
        all: async sql => (await secretaryPool.query(sql)).rows,
      });
      console.log('PostgreSQL 062→067: secretary reminders, reads and deliveries kept and back-filled');
    } finally {
      await secretaryPool.end();
    }
  }
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts['cf:db:migrate'], /scripts\/migrate\.js/);
  assert.match(pkg.scripts.deploy, /scripts\/migrate\.js/, 'deploy 先套升級');
  console.log('migrations-test：全部通過');
} catch (e) {
  console.error('migrations-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
