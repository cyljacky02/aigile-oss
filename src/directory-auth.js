import { outsideTransaction } from './request-transaction.js';

const MAX_AGE = 15 * 60_000;
const CHECK_MS = 60_000;
// 每個目錄登入都要在 MAX_AGE 內重新確認一次。每輪至少處理總數的 1/5，約 5 分鐘輪完一次，留兩倍以上餘裕。
const REFRESH_ROUNDS = 5, REFRESH_MIN = 25, REFRESH_CONCURRENCY = 5;
const ACCOUNT_NAME_MAX = 40;

export function createDirectoryAccess({ directory, db, route, ApiError, invalid, readJson, requireHuman, isPlatformAdmin,
  requireReauth, tokenKey, newToken, nowIso, auditEvent, auditRecord, invalidatePeople, dropPerson, newCode, randId, validateName, together, assertEvent, inTurn }) {
  const enabled = !!directory;
  const unavailable = () => new ApiError(503, 'DIRECTORY_UNAVAILABLE', '公司目錄暫時無法使用');
  const notAdmitted = () => new ApiError(403, 'DIRECTORY_INVITE_REQUIRED', '此公司身分尚未獲准入，請聯絡工作區管理員');
  const autoAdmission = enabled && directory.admission === 'auto';
  const linked = id => db.get('SELECT * FROM directory_identities WHERE participant_id = ?', id);

  async function checkHttp(req) {
    if (!enabled) throw unavailable();
    if (new URL(req.url).protocol !== 'https:' && !directory.allowInsecureHttp) throw new ApiError(403, 'HTTPS_REQUIRED', '公司登入需要 HTTPS');
  }
  async function verifyIdentity(body, req) {
    await checkHttp(req);
    const login = typeof body.username === 'string' ? body.username.trim() : '', password = body.password;
    if (!login || login.length > 256 || typeof password !== 'string' || !password || password.length > 1024) return null;
    try { return await outsideTransaction(() => directory.verify({ login, password })); }
    catch { throw unavailable(); }
  }
  async function inviteRecipient(value, req) {
    await checkHttp(req);
    const login = typeof value === 'string' ? value.trim() : '';
    if (!login || login.length > 256) throw invalid('請提供公司登入名稱');
    let identity;
    try { identity = await outsideTransaction(() => directory.lookupByLogin(login)); } catch { throw unavailable(); }
    if (!identity?.enabled) throw new ApiError(404, 'NOT_FOUND', '找不到啟用的公司身分');
    return { scope: directory.scope, id: identity.id };
  }
  async function verify(body, req, restoreOwner) {
    const identity = await verifyIdentity(body, req);
    if (!identity) return null;
    const known = () => db.get('SELECT * FROM directory_identities WHERE scope = ? AND directory_id = ?', directory.scope, identity.id);
    let row = await known();
    if (!row && autoAdmission && !restoreOwner) {
      await admit(identity, body.username, known);
      row = await known();
    }
    if (!row) throw notAdmitted();
    if (restoreOwner && row.participant_id !== restoreOwner) {
      throw new ApiError(503, 'RESTORE_IN_PROGRESS', '資料還原中，僅匯入的操作者能登入');
    }
    const { changes } = await db.run('UPDATE directory_identities SET confirmed_at = ?, disabled_at = NULL WHERE scope = ? AND directory_id = ?',
      Date.now(), row.scope, row.directory_id);
    if (!changes) throw notAdmitted();
    return db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", row.participant_id);
  }

  // 平台名稱不能有空白或 @；目錄顯示名稱不合規則時退回登入名稱
  function accountName(identity, login) {
    for (const raw of [identity.displayName, login, 'member']) {
      const name = String(raw || '').trim().replace(/[\s@]+/g, '-').slice(0, ACCOUNT_NAME_MAX);
      try { return validateName(name); } catch {}
    }
  }
  // 首登建立帳號：只給預設工作區的一般成員資格，不帶任何專案或管理權
  async function admit(identity, typed, known) {
    const login = String(identity.login || typed).trim().toLowerCase().replace(/^.*\\/, '').replace(/@.*$/, '');
    // 同名的本機帳號可能是同一人，也可能是別人搶註：不自動合併（會變成接管帳號），也不默默建出第二個人
    if (await db.get(`SELECT 1 FROM credentials c JOIN participants p ON p.id = c.participant_id
      WHERE c.username = ? AND p.status = 'active' AND NOT EXISTS (SELECT 1 FROM directory_identities d WHERE d.participant_id = p.id)`, login)) {
      throw new ApiError(409, 'DIRECTORY_LINK_REQUIRED', '已有相同名稱的本機帳號。若是你本人，請先用本機帳密登入，再到個人設定連結公司帳號；不是你的帳號，請管理員發公司邀請給你');
    }
    if (!await db.get("SELECT 1 FROM participants WHERE kind = 'human' AND status = 'active' LIMIT 1")) throw notAdmitted(); // 第一位管理員不能由目錄首登產生
    const base = accountName(identity, login);
    for (let index = 1; index <= 99; index++) {
      const suffix = index === 1 ? '' : '-' + index, name = base.slice(0, ACCOUNT_NAME_MAX - suffix.length) + suffix;
      const taken = "SELECT 1 FROM participants WHERE status = 'active' AND kind <> 'system' AND LOWER(name) = LOWER(?)";
      if (await db.get(taken, name)) continue;
      const id = randId('p'), at = nowIso();
      try {
        await together('default', [
          assertEvent(`NOT EXISTS (SELECT 1 FROM directory_identities WHERE scope = ? AND directory_id = ?) AND NOT EXISTS (${taken})
            AND EXISTS (SELECT 1 FROM participants WHERE kind = 'human' AND status = 'active')`, [directory.scope, identity.id, name],
          auditEvent({ id }, 'directory.admit', id, null, index === 1 ? {} : { sameName: base }, at, 'default')),
          [`INSERT INTO participants (id, kind, name, code, token, workspace_id, created_at, updated_at, last_seen_at, projects)
            VALUES (?,'human',?,?,?,'default',?,?,?,'')`, [id, name, await newCode(), await tokenKey(newToken()), at, at, Date.now()]],
          ['INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
            [directory.scope, identity.id, id, identity.displayName, Date.now()]],
        ]);
        invalidatePeople();
        return;
      } catch (error) {
        if (await known()) return; // 同一人同時登入兩次，另一個請求已建立
        if (!await db.get(taken, name)) throw error;
      }
    }
    throw notAdmitted();
  }
  async function link(actor, participant, identity) {
    const prior = await linked(participant.id);
    if (prior && (prior.directory_id !== identity.id || prior.scope !== directory.scope)) {
      throw new ApiError(409, 'DIRECTORY_ALREADY_LINKED', '這個帳號已有公司身分');
    }
    const result = { ok: true, participantId: participant.id, displayName: identity.displayName };
    try {
      await db.batch([
        ['INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
          [directory.scope, identity.id, participant.id, identity.displayName, Date.now()]],
        ['INSERT INTO audit_log (workspace_id, actor_id, action, target_id, detail, at) VALUES (?, ?, ?, ?, ?, ?)',
          ['default', actor.id, 'directory.link', participant.id, '{}', nowIso()]],
      ]);
    } catch (error) {
      if (error.code !== '23505' && !/unique constraint/i.test(error.message)) throw error;
      const existing = await linked(participant.id);
      if (existing?.directory_id === identity.id && existing.scope === directory.scope) return result;
      throw new ApiError(409, 'DIRECTORY_ALREADY_LINKED', '這個公司身分已經連結');
    }
    return result;
  }

  route('GET', '/api/me/directory-identity', async ({ me }) => {
    requireHuman(me);
    const identity = enabled ? await linked(me.id) : null;
    return { enabled, linked: !!identity, ...(identity ? { displayName: identity.display_name } : {}) };
  });
  route('GET', '/api/platform/directory-identity', async ({ me, req, url }) => {
    requireHuman(me);
    if (!isPlatformAdmin(me)) throw new ApiError(403, 'NOT_ADMIN', '只有平台管理員能查公司身分');
    await requireReauth(me);
    await checkHttp(req);
    const login = (url.searchParams.get('login') || '').trim();
    if (!login || login.length > 256) throw invalid('請提供公司登入名稱');
    let identity;
    try { identity = await outsideTransaction(() => directory.lookupByLogin(login)); } catch { throw unavailable(); }
    if (!identity?.enabled) throw new ApiError(404, 'NOT_FOUND', '找不到啟用的公司身分');
    return { id: identity.id, displayName: identity.displayName };
  });
  route('PUT', '/api/participants/:id/directory-identity', async ({ me, req, params }) => {
    requireHuman(me);
    if (!isPlatformAdmin(me)) throw new ApiError(403, 'NOT_ADMIN', '只有平台管理員能連結公司身分');
    await requireReauth(me);
    await checkHttp(req);
    const { directoryId } = await readJson(req);
    if (typeof directoryId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(directoryId)) throw invalid('請選擇有效的公司身分');
    const participant = await db.get("SELECT id FROM participants WHERE id = ? AND status = 'active' AND kind = 'human'", params.id);
    if (!participant) throw new ApiError(404, 'NOT_FOUND', '找不到成員');
    let identity;
    try { identity = await outsideTransaction(() => directory.lookupById(directoryId)); } catch { throw unavailable(); }
    if (!identity?.enabled) throw new ApiError(404, 'NOT_FOUND', '找不到啟用的公司身分');
    return link(me, participant, identity);
  });

  async function checkActor(actor, provider) {
    if (!enabled && provider !== 'directory') return;
    const reference = await linked(actor.kind === 'ai' ? actor.owner_id : actor.id);
    if (reference?.disabled_at) throw new ApiError(401, 'DIRECTORY_DISABLED', '公司帳號的存取已撤銷');
    if (provider === 'directory' && (!enabled || !reference || reference.scope !== directory.scope || Date.now() - Number(reference.confirmed_at) >= MAX_AGE)) {
      throw new ApiError(401, 'DIRECTORY_REAUTH_REQUIRED', '公司登入須重新確認');
    }
  }
  async function refresh() {
    if (!enabled) return 0;
    const total = Number((await db.get('SELECT COUNT(*) AS n FROM directory_identities WHERE scope = ?', directory.scope)).n);
    const rows = await db.all(`SELECT * FROM directory_identities WHERE scope = ? AND checked_at <= ?
      ORDER BY checked_at, participant_id LIMIT ?`, directory.scope, Date.now() - CHECK_MS, Math.max(REFRESH_MIN, Math.ceil(total / REFRESH_ROUNDS)));
    const queue = [...rows];
    let answered = 0, failed = 0;
    // 目錄整個連不上時提早收工，不逐人等逾時；只有個別查詢失敗則繼續查其他人
    await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, async () => {
      while (queue.length && (answered || failed < REFRESH_CONCURRENCY)) {
        const row = queue.shift();
        const outcome = await inTurn(() => refreshOne(row)); // 各排各的：有一個人查得慢，不擋別人寫入
        if (outcome === 'failed') failed++;
        else if (outcome) answered++;
      }
    }));
    return rows.length - queue.length;
  }
  async function refreshOne(row) {
    const now = Date.now();
    const { changes } = await db.run('UPDATE directory_identities SET checked_at = ? WHERE scope = ? AND directory_id = ? AND checked_at = ?',
      now, row.scope, row.directory_id, row.checked_at);
    if (!changes) return null;
    let result;
    try { result = await outsideTransaction(() => directory.lookupById(row.directory_id)); } catch { return 'failed'; }
    if (result?.enabled) {
      await db.run('UPDATE directory_identities SET confirmed_at = ?, disabled_at = NULL WHERE scope = ? AND directory_id = ?', now, row.scope, row.directory_id);
      return 'enabled';
    }
    if (row.disabled_at) return 'disabled';
    const id = row.participant_id;
    const targets = await db.all("SELECT id FROM participants WHERE id = ? OR (kind = 'ai' AND owner_id = ?) ORDER BY id", id, id);
    const rotates = await Promise.all(targets.map(async p => ['UPDATE participants SET token = ?, token_expires_at = 1 WHERE id = ?',
      [await tokenKey(newToken()), p.id]]));
    await db.batch([
      ['UPDATE directory_identities SET disabled_at = ? WHERE scope = ? AND directory_id = ? AND disabled_at IS NULL', [now, row.scope, row.directory_id]],
      ['UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND revoked_at IS NULL', [now, id]],
      ['UPDATE invites SET revoked_at = ? WHERE participant_id = ? AND revoked_at IS NULL AND used_at IS NULL', [now, id]],
      ['DELETE FROM pair_codes WHERE participant_id = ?', [id]],
      ...rotates,
      auditRecord(auditEvent({ id: null }, 'directory.revoke', id)),
    ]);
    invalidatePeople();
    for (const target of targets) dropPerson(target.id);
    return 'disabled';
  }

  return { enabled, autoAdmission, scope: directory?.scope, link, verify, verifyIdentity, inviteRecipient, linked, checkActor, refresh };
}
