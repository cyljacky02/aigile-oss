// 備份匯出與匯入：管理員在「成員與權限 › 系統」下載整個群組的資料，或在空站匯入
// 規則：
//   - 一個 JSON 檔：成員、專案、訊息、卡片、決策、技能、設定…；選填附件（訊息附件、專案文件）
//   - 不含任何登入用的東西：成員 Token、密碼雜湊、裝置登入、登入碼、邀請與救援連結、AI 接入連結
//   - 匯出、匯入都分批（每次一小段），不超過 Workers 的時間與 D1 的單次限制；網頁負責組成一個檔、再分批送回
//   - 匯入只在空站可用（只有你一位人類、沒有 AI、訊息、卡片、技能、文件）；先預覽數量再確認
//   - 匯入後你的登入（密碼、這台裝置）改掛到備份裡的管理員身上；其他人要你在「邀請」發重設登入連結，AI 要主人重發 Token
import * as cardState from './card-state.js';
import { APP_VERSION, cmpVersion } from './version.js';
import { RESTORED_DOC_PREFIX } from './restore-doc-storage.js';

export const BACKUP_FORMAT = 'aigile-backup';
export const BACKUP_FORMAT_VERSION = 1;
// 匯出的資料表（順序＝匯入順序）。新增資料表時一定要放進 EXPORT_TABLES 或 SKIP_TABLES（backup-test 會檢查）
export const EXPORT_TABLES = ['workspaces', 'projects', 'project_statuses', 'project_templates', 'project_identity_claims', 'project_descriptions', 'project_events', 'audit_log', 'app_settings', 'participants', 'workspace_members', 'project_creation_requests', 'project_preferences', 'ai_state', 'messages', 'message_recipients', 'notifications', 'dms',
  'decision_resolutions', 'cards', 'card_log', 'card_msgs', 'card_links', 'suggestions', 'avatars', 'avatar_proposals',
  'skills', 'skill_allows', 'skill_installs', 'skill_syncs', 'skill_uses', 'join_requests', 'doc_folders', 'docs', 'card_attachments', 'files', 'file_audit', 'file_chunks',
  'kb_chunks', 'kb_pages', 'human_intro_fields', 'human_intro_suggestions', 'human_intro_notices', 'human_intro_profile_notices', 'card_reviews', 'review_change_sets', 'ai_models', 'model_connections', 'cloud_agents', 'approvals', 'card_steps', 'batches', 'batch_versions', 'card_exceptions',
  'card_flows', 'card_step_events', 'card_sizes', 'secretary_work', 'secretary_rules', 'secretary_rule_runs'];
// 不匯出：登入用的（Token、密碼雜湊、裝置、登入碼、邀請、救援連結、登入通知、失敗次數）
// schema_migrations：每個站自己套過哪些資料庫升級，不跟著備份搬
// Review manifests are durable. Keep the expiring source-code cache out of backups.
export const SKIP_TABLES = ['review_change_parts', 'devices', 'invites', 'pair_codes', 'credentials', 'login_fails', 'rescue_links', 'account_notices', 'schema_migrations', 'cloud_runs', 'launchers', 'launcher_pair_codes', 'launcher_regs', 'launcher_jobs', 'launcher_pair_failures', 'launcher_browser_requests', 'launcher_folders', 'launcher_pair_workspaces', 'launcher_folder_removals',
  'flow_runs', 'flow_deliveries', 'directory_identities', 'push_subscriptions', 'chatgpt_grants', 'chatgpt_used_refresh', 'standing_grants', 'standing_dispatches', 'secretary_approvals', 'secretary_requests',
  'secretary_subscriptions', 'secretary_alerts', 'secretary_rule_wakes', 'secretary_deliveries', 'secretary_reads', 'secretary_asks', 'secretary_followups',
  'secretary_backups', 'secretary_takeovers']; // Tracking holds sealed callback secrets and dies with the connection.
  // 目錄身分綁定由新站管理員驗證後重新建立。
const FILE_TABLES = ['docs', 'card_attachments', 'files', 'kb_chunks']; // 不含附件時整張不帶（kb_chunks 是文件內容，沒文件就不帶）
const BLOB_COLS = { avatars: ['data'], avatar_proposals: ['data'], file_chunks: ['data'] };
const DROP_COLS = { participants: ['token', 'token_expires_at'], // 匯入時換新：Token 隨機、已過期
  // 雲端 AI：金鑰用舊站的主密鑰加密，新站解不開，管理員要重貼（狀態回到「還沒測試」）；Token 由雲端 AI 第一次跑時自己重發
  model_connections: ['key_enc', 'key_last4', 'status', 'last_test', 'last_test_at', 'notified_at'], cloud_agents: ['token_enc'] };
// app_settings 不帶的：AI 接入連結（一次性密鑰的雜湊）、程式庫讀取金鑰（用舊站主密鑰加密，新站解不開，要重填）、預設管理員要改帳密的標記、快取用的版本、匯入中的標記、更新檢查的快取、卡片關聯的鎖與還沒送出的「前置卡都完成」通知
const LOCAL_SETTINGS = ['olink:', 'repokeys:', 'must_change_cred:', 'relogin:', 'unblockq:', 'lock:', 'flowExt:', 'flowExtStat:', 'launcherScripts:', 'rescue_scope:'];
const PARENT_PREFIX = 'restore_parent:'; // 匯入中暫存「這張子卡的母卡」
const skipSetting = k => k.startsWith(RESTORED_DOC_PREFIX) || k.startsWith(PARENT_PREFIX) || LOCAL_SETTINGS.some(prefix => k.startsWith(prefix)) ||
  ['people_ver', 'restore_state', 'restore_generation', 'project_claims_activation', 'update_check'].includes(k);
// 每頁幾列：一般 500；大欄位的表少一點（技能一列最多 1 MB、file_chunks 一列 512 KB、頭像是圖片）
const PAGES = { file_chunks: 1, skills: 4, avatar_proposals: 5, avatars: 20, kb_pages: 50 }; // 知識頁一頁最多 2 萬字
const pageOf = t => PAGES[t] || 500;

const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const toU8 = v => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : Array.isArray(v) ? Uint8Array.from(v) : null);
const requestStatus = ['pending', 'approved', 'rejected', 'withdrawn', 'cancelled'];
function validCreationRequest(row) {
  if (!['id', 'workspace_id', 'requester_id', 'request_id', 'name', 'created_at'].every(key => typeof row[key] === 'string' && row[key].trim())
    || (row.status !== undefined && !requestStatus.includes(row.status)) || typeof row.spec !== 'string') return false;
  try {
    const spec = JSON.parse(row.spec);
    return spec !== null && typeof spec === 'object' && !Array.isArray(spec);
  } catch { return false; }
}

// Compare pending requests with the restored data after all rows have arrived.
const restoredRequestIssue = `CASE
  WHEN NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id)
    OR NOT EXISTS (SELECT 1 FROM participants p WHERE p.id = r.requester_id AND p.kind = 'human')
    THEN 'restore_invalid'
  WHEN NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id AND w.create_projects = 'approval')
    THEN 'policy_changed'
  WHEN EXISTS (SELECT 1 FROM participants p WHERE p.id = r.requester_id AND p.status = 'disabled')
    THEN 'account_disabled'
  WHEN NOT EXISTS (SELECT 1 FROM participants p WHERE p.id = r.requester_id AND p.status = 'active' AND (
    (r.workspace_id = 'default' AND p.workspace_id = 'default' AND p.workspace_removed_at IS NULL) OR
    (r.workspace_id <> 'default' AND EXISTS (SELECT 1 FROM workspace_members m
      WHERE m.workspace_id = r.workspace_id AND m.participant_id = p.id AND m.role <> 'removed'))))
    THEN 'workspace_member_removed'
  ELSE NULL END`;

export function registerBackup({ route, db, ApiError, invalid, readJson, readBody, randId, nowIso, requireAdmin, requireHuman, peopleMap, adminOf, storage, docStorage, rawDocStorage, afterRestore }) {
  const adminOnly = async (ctx, me) => { requireHuman(me); await requireAdmin(ctx, me, '備份與匯入'); };
  const columnsOf = async t => (await db.all(`PRAGMA table_info(${t})`)).map(c => c.name);
  // 匯入中只認開始匯入的那位（備份的成員寫進來後，最早的人類會變成管理員，不能再用 requireAdmin 判斷）
  const restoreChanged = () => new ApiError(409, 'RESTORE_CHANGED', '還原回合已變更');
  const emptyTables = ['messages', 'dms', 'cards', 'skills', 'docs'];
  const requirePhase = state => [`INSERT INTO app_settings (key, value) SELECT 'restore_write_guard', NULL
    WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state' AND value = ?)`, [state.record]];
  const reserveRestoreRow = ["UPDATE app_settings SET value = value WHERE key = 'restore_state'", []];
  const restoring = async () => {
    const record = (await db.get("SELECT value FROM app_settings WHERE key = 'restore_state'"))?.value;
    if (!record) return null;
    try {
      const state = JSON.parse(record);
      return state ? { ...state, record } : null;
    } catch { return null; }
  };
  function checkRestoreId(state, restoreId) {
    if (restoreId !== undefined && restoreId !== state.id) throw restoreChanged();
  }
  async function restorer(me) {
    requireHuman(me);
    const state = await restoring();
    if (!state || state.by !== me.id) throw new ApiError(409, 'NOT_RESTORING', '沒有你開始的匯入（先按匯入，restore/begin）');
    return state;
  }
  // 空站：只有你一位人類、沒有 AI、訊息、私訊、卡片、技能、文件（新站自動建的預設專案與設定不算）
  // 只看「有沒有」（每張表讀 1 列），不數全部（D1 照讀到的列數計費）
  async function isEmpty(me) {
    const any = async (t, extra = '', ...a) => !!(await db.get(`SELECT 1 AS x FROM ${t}${extra} LIMIT 1`, ...a));
    const hits = await Promise.all([any('participants', ' WHERE id != ?', me.id), ...emptyTables.map(t => any(t))]);
    return !hits.some(Boolean);
  }
  const fileFilter = (t, withFiles) => (t === 'file_chunks' && !withFiles ? " WHERE file_id LIKE 'skillpack\\_%' ESCAPE '\\'" : ''); // 不含附件時，技能包還是要帶
  const settingOk = r => !skipSetting(r.key);

  // 管理頁打開「系統」時看的：能不能匯入（空站）、是不是匯入到一半
  route('GET', '/api/admin/backup/status', async ({ ctx, me }) => {
    const st = await restoring();
    if (st?.by === me.id) return { empty: true, restoring: true, restoreId: st.id ?? null, backupDigest: st.backupDigest ?? null };
    await adminOnly(ctx, me);
    return { empty: await isEmpty(me), restoring: !!st };
  });
  // ---------- 匯出 ----------
  // 先拿清單（每張表幾列、要不要帶附件），網頁再一張一張分頁拿
  route('GET', '/api/admin/backup', async ({ ctx, me, url }) => {
    await adminOnly(ctx, me);
    const withFiles = url.searchParams.get('files') === '1';
    const tables = [];
    for (const t of EXPORT_TABLES) {
      if (!withFiles && FILE_TABLES.includes(t)) continue;
      const n = (await db.get(`SELECT COUNT(*) AS n FROM ${t}${fileFilter(t, withFiles)}`))?.n || 0;
      tables.push({ name: t, count: n });
    }
    const docs = withFiles && docStorage ? (await db.all('SELECT id FROM docs WHERE deleted_at IS NULL')).map(r => r.id) : [];
    return { format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, appVersion: APP_VERSION, exportedAt: nowIso(), includeFiles: withFiles, tables, docs,
      empty: await isEmpty(me), restoring: !!(await restoring()) };
  });
  // 一張表的一頁：照 rowid 順序；BLOB 欄位轉 { $b64 }；登入用欄位不帶
  route('GET', '/api/admin/backup/rows', async ({ ctx, me, url }) => {
    await adminOnly(ctx, me);
    const q = url.searchParams, t = q.get('table'), withFiles = q.get('files') === '1';
    if (!EXPORT_TABLES.includes(t) || (!withFiles && FILE_TABLES.includes(t))) throw invalid('table 不在可匯出的清單');
    const after = Math.max(0, Number.parseInt(q.get('after') || '0', 10) || 0), limit = pageOf(t);
    const f = fileFilter(t, withFiles);
    const rows = await db.all(`SELECT rowid AS __rowid, * FROM ${t}${f ? f + ' AND' : ' WHERE'} rowid > ? ORDER BY rowid LIMIT ?`, after, limit + 1);
    const more = rows.length > limit, page = rows.slice(0, limit);
    const drop = DROP_COLS[t] || [], blobs = BLOB_COLS[t] || [];
    const out = page.filter(r => t !== 'app_settings' || settingOk(r)).map(r => {
      const o = {};
      for (const [k, v] of Object.entries(r)) {
        if (k === '__rowid' || drop.includes(k)) continue;
        o[k] = blobs.includes(k) && v != null ? { $b64: b64(toU8(v) || new Uint8Array(0)) } : v;
      }
      return o;
    });
    return { table: t, rows: out, next: more ? page[page.length - 1].__rowid : null };
  });
  // 專案文件本體（檔案在 R2 或本機資料夾，不在資料庫）：一次一個，回原始位元組
  route('GET', '/api/admin/backup/doc', async ({ ctx, me, url }) => {
    await adminOnly(ctx, me);
    if (!docStorage) throw new ApiError(503, 'DOCS_DISABLED', '此環境沒有專案文件區');
    const id = url.searchParams.get('id') || '';
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid('id 不對');
    const bytes = await docStorage.get(`docs/${id}`);
    if (!bytes) throw new ApiError(404, 'NOT_FOUND', '這份文件的檔案不見了');
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
  });

  // ---------- 匯入 ----------
  // 開始：確認空站與版本 → 清掉新站自動建的資料 → 把你暫時改名（避免跟備份裡的同名成員撞）
  // 中途失敗可以再按一次（有 restore_state 時允許重來，會再清一次）
  route('POST', '/api/admin/restore/begin', async ({ ctx, me, req }) => {
    const state = await restoring();
    if (state?.by === me.id) requireHuman(me); else await adminOnly(ctx, me); // 中途失敗重來：開始匯入的那位可以再按
    const body = await readJson(req);
    if (body.format !== BACKUP_FORMAT || Number(body.formatVersion) !== BACKUP_FORMAT_VERSION) throw invalid('不是這個平台的備份檔（format／formatVersion 不對）');
    const { backupDigest } = body;
    if (backupDigest !== undefined && (typeof backupDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(backupDigest))) {
      throw invalid('backupDigest 須為備份原始檔的 64 碼 SHA-256');
    }
    if (cmpVersion(body.appVersion, APP_VERSION) > 0) throw new ApiError(400, 'BACKUP_TOO_NEW', `備份是 ${body.appVersion} 版，比這個站（${APP_VERSION}）新；請先把這個站升級到 ${body.appVersion} 以上再匯入`);
    if (String(body.appVersion).split('.')[0] !== APP_VERSION.split('.')[0]) throw new ApiError(400, 'BACKUP_MAJOR', `備份是 ${body.appVersion} 版，跟這個站（${APP_VERSION}）的主版本不同，不能直接匯入`);
    if (!state && !(await isEmpty(me))) throw new ApiError(409, 'NOT_EMPTY', '只有空站能匯入：這個站已經有其他成員、訊息、卡片、技能或文件。請在新架的站匯入。');
    if (state && state.by !== me.id) throw new ApiError(409, 'RESTORE_BY_OTHER', '別的管理員正在匯入');
    const guardEmpty = [`INSERT INTO app_settings (key, value) SELECT 'restore_write_guard', NULL
      WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
      OR EXISTS (SELECT 1 FROM participants WHERE id <> ?) ${emptyTables.map(t => `OR EXISTS (SELECT 1 FROM ${t})`).join(' ')}`, [me.id]];
    const previousObjects = state && rawDocStorage ? await db.all('SELECT value FROM app_settings WHERE key >= ? AND key < ?',
      RESTORED_DOC_PREFIX, RESTORED_DOC_PREFIX.slice(0, -1) + ';') : [];
    const stmts = [
      ["UPDATE workspaces SET revision = revision + 1 WHERE id = 'default'", []],
      reserveRestoreRow, state ? requirePhase(state) : guardEmpty,
      ['DELETE FROM chatgpt_grants', []],
      ['DELETE FROM standing_grants', []],
      ['DELETE FROM standing_dispatches', []],
      ['DELETE FROM secretary_approvals', []],
      ['DELETE FROM secretary_subscriptions', []],
      ['DELETE FROM secretary_alerts', []],
      ['DELETE FROM secretary_rule_wakes', []],
      ['DELETE FROM secretary_deliveries', []],
      ['DELETE FROM secretary_reads', []],
      ['DELETE FROM secretary_asks', []],
      ['DELETE FROM secretary_followups', []],
      ['DELETE FROM secretary_backups', []],
      ['DELETE FROM secretary_takeovers', []],
      ['DELETE FROM chatgpt_used_refresh', []],
      ...EXPORT_TABLES.filter(t => t !== 'participants').map(t => [`DELETE FROM ${t}`, []]),
    ];
    for (const table of ['credentials', 'devices', 'directory_identities', 'pair_codes', 'account_notices']) {
      stmts.push([`DELETE FROM ${table} WHERE participant_id <> ?`, [me.id]]);
    }
    stmts.push(['DELETE FROM participants WHERE id != ?', [me.id]]);
    const { name, code } = state?.by === me.id ? state : me;
    stmts.push(['UPDATE participants SET name = ?, code = ? WHERE id = ?', [`${name}#匯入中${me.id.slice(-6)}`, `R${me.id.slice(-7)}`, me.id]]);
    const restoreId = randId('restore');
    stmts.push(["INSERT INTO app_settings (key, value) VALUES ('restore_state', ?)", [JSON.stringify({
      id: restoreId, by: me.id, at: nowIso(), name, code, appVersion: body.appVersion,
      ...(backupDigest === undefined ? {} : { backupDigest: backupDigest.toLowerCase() }),
    })]]);
    try { await db.batch(stmts, { restoreLock: 'exclusive' }); }
    catch (error) {
      if ((await restoring())?.record !== state?.record) throw restoreChanged();
      if (!state && !await isEmpty(me)) throw new ApiError(409, 'NOT_EMPTY', '只有空站能匯入');
      throw error;
    }
    for (const object of previousObjects) await rawDocStorage.delete(object.value).catch(() => {});
    await afterRestore?.();
    return { ok: true, restoreId };
  });
  // 一批資料列：只收可匯入的表、只寫這個站有的欄位（舊版備份少的欄位用預設值）
  route('POST', '/api/admin/restore/rows', async ({ ctx, me, req }) => {
    const state = await restorer(me);
    const body = await readJson(req, 6 * 1024 * 1024); // file_chunks 一列 512 KB，base64 後約 700 KB
    checkRestoreId(state, body.restoreId);
    const t = body.table;
    if (!EXPORT_TABLES.includes(t)) throw invalid('table 不在可匯入的清單');
    if (!Array.isArray(body.rows) || body.rows.length > 1000) throw invalid('rows 要是陣列，一次最多 1000 列');
    const have = new Set(await columnsOf(t)), drop = DROP_COLS[t] || [], blobs = BLOB_COLS[t] || [];
    const stmts = [];
    for (const r of body.rows) {
      if (!r || typeof r !== 'object') throw invalid('rows 每一列要是物件');
      if (t === 'project_creation_requests' && !validCreationRequest(r)) throw new ApiError(400, 'BACKUP_ROW_INVALID', '備份中的建案申請格式不正確');
      if (t === 'participants' && r.id === me.id) continue; // 你自己（同一個站匯回自己）：保留現在的
      if (t === 'app_settings' && (typeof r.key !== 'string' || skipSetting(r.key))) continue;
      const row = {};
      for (const [k, v] of Object.entries(r)) {
        if (!have.has(k) || drop.includes(k)) continue;
        row[k] = blobs.includes(k) && v && typeof v === 'object' ? unb64(String(v.$b64 || '')) : v;
      }
      if (t === 'participants') Object.assign(row, { token: 'h:rs_' + randId('t') + randId('t'), token_expires_at: 1 }); // 登入一律重發：AI 顯示「Token 已過期」請主人重發；人類的登入碼是沒人拿得到的亂數
      // 母卡可能比子卡晚建（排在後面、甚至在下一批），匯入當下掛上去會違反外鍵：先記下來，結束時再接
      if (t === 'cards' && row.parent_seq != null) {
        stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [PARENT_PREFIX + row.seq, String(row.parent_seq)]]);
        row.parent_seq = null;
      }
      const cols = Object.keys(row);
      if (!cols.length) continue;
      stmts.push(t === 'cards' ? cardState.insert(row, { tail: ' ON CONFLICT DO NOTHING' })
        : [`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})${t === 'app_settings' ? ' ON CONFLICT(key) DO UPDATE SET value = excluded.value' : ' ON CONFLICT DO NOTHING'}`, cols.map(c => row[c])]);
    }
    try {
      for (let i = 0; i < stmts.length; i += 98) await db.batch([reserveRestoreRow, requirePhase(state), ...stmts.slice(i, i + 98)]);
    } catch (error) {
      if ((await restoring())?.record !== state.record) throw restoreChanged();
      throw error;
    }
    return { table: t, inserted: stmts.length };
  });
  // 專案文件本體：資料表的 docs 列先匯入，才收它的檔案
  route('POST', '/api/admin/restore/doc', async ({ ctx, me, req, url }) => {
    const state = await restorer(me);
    checkRestoreId(state, url.searchParams.get('restoreId') ?? undefined);
    if (!rawDocStorage) throw new ApiError(503, 'DOCS_DISABLED', '此環境沒有專案文件區，文件檔案沒辦法匯入');
    const id = url.searchParams.get('id') || '';
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !(await db.get('SELECT 1 AS x FROM docs WHERE id = ?', id))) throw invalid('沒有這份文件的資料列');
    const bytes = await readBody(req, 25 * 1024 * 1024, '單一文件超過 25 MB', 'FILE_TOO_LARGE');
    // Upload to a unique key before publishing the reference in the current restore transaction.
    const key = RESTORED_DOC_PREFIX + id, object = `restore-docs/${randId('blob')}`;
    const previous = (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value ?? '';
    await rawDocStorage.put(object, bytes);
    try {
      await db.batch([reserveRestoreRow, requirePhase(state),
        [`INSERT INTO app_settings (key, value) SELECT 'restore_doc_guard', NULL
          WHERE NOT EXISTS (SELECT 1 FROM docs WHERE id = ? AND deleted_at IS NULL)
            OR COALESCE((SELECT value FROM app_settings WHERE key = ?), '') <> ?`, [id, key, previous]],
        ['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, object]],
      ]);
    } catch (error) {
      await rawDocStorage.delete(object).catch(() => {});
      if ((await restoring())?.record !== state.record
        || (await db.get('SELECT value FROM app_settings WHERE key = ?', key))?.value !== (previous || undefined)) throw restoreChanged();
      throw error;
    }
    if (previous) await rawDocStorage.delete(previous).catch(() => {});
    return { ok: true };
  });
  // 結束：你的登入（密碼、裝置、登入碼、登入通知）改掛到備份裡的管理員身上，刪掉暫時的你；清快取
  route('POST', '/api/admin/restore/finish', async ({ ctx, me, req }) => {
    const state = await restorer(me);
    checkRestoreId(state, (await readJson(req))?.restoreId);
    const rows = await db.all("SELECT * FROM participants WHERE id != ? AND kind = 'human' AND status = 'active'", me.id);
    const target = adminOf(new Map(rows.map(p => [p.id, p])));
    const at = nowIso();
    await db.syncIds?.();
    const stmts = [
      // 鎖定還原回合。稽核的 action 為 NOT NULL，回合若已不同，這批收尾全部回復。
      ["UPDATE app_settings SET value = value WHERE key = 'restore_state'", []],
      [`INSERT INTO audit_log (workspace_id, actor_id, action, target_id, detail, at)
        VALUES ('default', ?, CASE WHEN EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state' AND value = ?)
          THEN 'backup.restore' ELSE NULL END, ?, '{"cancelledRequests":' ||
            CAST((SELECT COUNT(*) FROM project_creation_requests r WHERE r.status = 'pending' AND (${restoredRequestIssue}) IS NOT NULL) AS TEXT) || '}', ?)`,
      [target?.id ?? me.id, state.record, state.id ?? null, at]],
      [`UPDATE project_creation_requests AS r SET status = 'cancelled', decided_reason = ${restoredRequestIssue}, decided_at = ?
        WHERE r.status = 'pending' AND (${restoredRequestIssue}) IS NOT NULL`, [at]],
      // 卡片都匯完了，接回母子關係；備份裡沒有的母卡就不接
      [`UPDATE cards SET parent_seq = (SELECT p.seq FROM cards p, app_settings s WHERE s.key = '${PARENT_PREFIX}' || cards.seq AND p.seq = CAST(s.value AS INTEGER))
        WHERE EXISTS (SELECT 1 FROM app_settings s WHERE s.key = '${PARENT_PREFIX}' || cards.seq)`, []],
      ["DELETE FROM app_settings WHERE key >= 'restore_parent:' AND key < 'restore_parent;'", []],
      ["DELETE FROM app_settings WHERE key = 'restore_state'", []],
      ["INSERT INTO app_settings (key, value) VALUES ('restore_generation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [state.id || randId('restore')]],
      ["INSERT INTO workspaces (id) VALUES ('default') ON CONFLICT (id) DO NOTHING", []],
      ["UPDATE files SET workspace_id = COALESCE((SELECT workspace_id FROM messages WHERE id = files.message_id), workspace_id) WHERE message_id IS NOT NULL", []],
      [`UPDATE file_audit SET workspace_id = COALESCE((SELECT workspace_id FROM files WHERE id = file_audit.file_id),
        (SELECT p.workspace_id FROM docs d JOIN projects p ON p.id = d.project WHERE d.id = file_audit.file_id), workspace_id) WHERE file_id IS NOT NULL`, []],
    ];
    if (target) {
      for (const t of ['credentials', 'devices', 'account_notices', 'directory_identities']) stmts.push([`UPDATE ${t} SET participant_id = ? WHERE participant_id = ?`, [target.id, me.id]]);
      stmts.push(['DELETE FROM participants WHERE id = ?', [me.id]]);
      stmts.push(['UPDATE participants SET token = ?, token_expires_at = ? WHERE id = ?', [me.token, me.token_expires_at || 0, target.id]]); // 你現在的登入碼也跟著過去（不是備份裡的）
      stmts.push(["UPDATE participants SET is_admin = 1, platform_role = 'admin' WHERE id = ?", [target.id]]);
      // 其他人類的登入不在備份裡：標「要重設登入」，成員頁與總覽寫出來（他用重設連結登入、或你發了重設連結就清掉）
      stmts.push(['UPDATE participants SET last_seen_at = 0, standby_at = 0 WHERE id != ?', [target.id]]); // 在線、待命是舊站的狀態：這個站還沒人見過他們（不然進不來的人會顯示在線、AI 顯示待命）
      for (const p of rows) if (p.id !== target.id) stmts.push(["INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", ['relogin:' + p.id, nowIso()]]);
    } else { // 備份裡沒有人類：你照舊當管理員，名字改回來
      stmts.push(['UPDATE participants SET name = ?, code = ? WHERE id = ?', [state.name, state.code, me.id]]);
    }
    try { await db.batch(stmts); }
    catch (error) {
      if ((await restoring())?.record !== state.record) throw restoreChanged();
      throw error;
    }
    await db.syncIds?.(); // Postgres：匯入時明寫了流水號，自動編號要接到最大號後面（SQLite／D1 會自己接，沒有這個方法）
    await afterRestore?.();
    const people = await peopleMap(ctx);
    const humans = [...people.values()].filter(p => p.kind === 'human').length, ais = [...people.values()].filter(p => p.kind === 'ai').length;
    return { ok: true, admin: target ? { participantId: target.id, name: target.name } : { participantId: me.id, name: state.name }, humans, ais };
  });
  return { restoring };
}
