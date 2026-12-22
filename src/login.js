// 人類登入：邀請連結、裝置、8 位數配對碼、登入碼。
// 「怎麼證明你是誰」是可替換的一層：PROVIDERS 每一種方式只負責把憑證換成「是哪位成員」，
// 成功後一律由 issueDevice 發這台裝置的登入（dv_ 開頭，資料庫只存雜湊）。之後要接公司 SSO（OIDC／SAML），
// 加一個 provider（例如 sso: { verify }）就好，裝置清單、登出、重設登入都不用改。
// AI 的 Token 不經過這裡，維持原樣。
// 再加帳號密碼（人類自己設）與主機救援連結（只救管理員，只能在主機用 npm run admin-rescue 產生）。
import { hashPassword, verifyPassword, normUsername, validUsername, USERNAME_RULE, PASSWORD_MIN, PASSWORD_MAX } from './password.js';

// 邀請連結有效時間可選（預設 24 小時）；照舊只能用一次
export const INVITE_TTLS = { '15m': 15 * 60_000, '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 };
const INVITE_TTL_DEFAULT = '24h';
const PAIR_TTL_MS = 5 * 60_000;        // 配對碼 5 分鐘
const INVITE_LIST_MS = 7 * 86_400_000; // 邀請清單顯示最近 7 天
const DEVICE_PREFIX = 'dv_';
const LOCK_FAILS = 5;                  // 同一個帳號連錯 5 次
const LOCK_MS = 15 * 60_000;           // 鎖 15 分鐘
const NOTICE_MS = 30 * 86_400_000;     // 安全通知留 30 天
const PWD_DEVICE = '帳號密碼登入';
const RESCUE_DEVICE = '救援登入';
const REAUTH_MS = 10 * 60_000;

// 由 User-Agent 推出「瀏覽器 · 系統」，只用來在「我的裝置」辨認
export function deviceLabel(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '其他';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} · ${os}` : b;
}
// 「帳號密碼登入 · Safari（iPhone）」
export function deviceLabelAs(prefix, ua = '') {
  const [b, os] = deviceLabel(ua).split(' · ');
  return `${prefix} · ${b}${os ? `（${os}）` : ''}`;
}

import { RESCUE_SCOPE_SQL } from './restore-write-guard.js';

export function registerLogin(d) {
  const { route, db, ApiError, invalid, readJson, randId, newToken, tokenKey, randomBytes, sha256, nowIso, iso, peopleMap, invalidatePeople, readRole, setInitialRoles, setInitialReadOnly,
    adminOf, requireAdmin, requireHuman, validateName, assertNameFree, newCode, PROJECTS, nameOf, createMessage, publicParticipant,
    groupName, humanTtlMs, directoryEnabled, directoryVerify, directoryAdmission, workspaceOf, platformAdmin, inviteBatch, inviteProjectSettings, withWorkspaceWrite, restoreSession,
    failLimit = 10, captcha = { on: false } } = d;

  // ---------- 嘗試失敗的限流（配對碼是短數字，要擋猜測） ----------
  const fails = new Map();
  const WINDOW = 10 * 60_000;
  const ipOf = req => req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
  function guard(req) {
    const now = Date.now();
    // 只看這個 IP（不再有「全站失敗太多次全部封鎖」：別人亂試會讓所有人都登不進來）
    const f = fails.get(ipOf(req));
    if (f && now - f.start < WINDOW && f.n >= failLimit) {
      throw new ApiError(429, 'TOO_MANY_ATTEMPTS', '嘗試太多次，請 10 分鐘後再試', { retryAfter: Math.ceil((f.start + WINDOW - now) / 1000) });
    }
  }
  // 同一個 IP 在時間窗內失敗幾次（人機驗證：失敗 captcha.after 次後要驗證）
  const failCount = req => { const f = fails.get(ipOf(req)); return f && Date.now() - f.start < WINDOW ? f.n : 0; };
  const needCaptcha = req => captcha.on && failCount(req) >= captcha.after;
  function failed(req) {
    const now = Date.now();
    const key = ipOf(req), f = fails.get(key);
    if (!f || now - f.start >= WINDOW) fails.set(key, { start: now, n: 1 }); else f.n++;
    if (fails.size > 5000) for (const [k, v] of fails) if (now - v.start >= WINDOW) fails.delete(k); // 過期的清掉，不讓它一直長
  }

  // ---------- 裝置 ----------
  async function prepareDevice(participantId, req, label = deviceLabel(req.headers.get('user-agent') || ''), provider = 'local') {
    const token = DEVICE_PREFIX + newToken();
    const now = Date.now();
    return { token, statements: [
      ['DELETE FROM app_settings WHERE key = ?', ['relogin:' + participantId]],
      ['INSERT INTO devices (id, participant_id, token_hash, label, created_at, last_used_at, expires_at, login_provider) VALUES (?,?,?,?,?,?,?,?)',
        [randId('dev'), participantId, await sha256(token), label, now, now, now + humanTtlMs, provider]],
    ] };
  }
  async function issueDevice(participantId, req, label, provider) {
    const device = await prepareDevice(participantId, req, label, provider);
    await db.batch(device.statements);
    return device.token;
  }

  // ---------- 帳號密碼 ----------
  const credOf = pid => db.get('SELECT * FROM credentials WHERE participant_id = ?', pid);
  const credView = c => (c ? { set: true, username: c.username, updatedAt: iso(c.updated_at) } : { set: false, username: null, updatedAt: null });
  const taken = () => new ApiError(409, 'USERNAME_TAKEN', '這個帳號已經有人用了，換一個。', { field: 'username' });
  const locked = until => new ApiError(429, 'ACCOUNT_LOCKED', '輸錯太多次，請 15 分鐘後再試。', { retryAfter: Math.ceil((until - Date.now()) / 1000) });
  // 錯誤帶 field（username／password／passwordAgain），網頁把訊息顯示在那一格下面
  const fieldErr = (field, msg) => new ApiError(400, 'INVALID_REQUEST', msg, { field });
  function readUsername(raw) {
    const u = normUsername(raw);
    if (!validUsername(u)) throw fieldErr('username', USERNAME_RULE);
    return u;
  }
  function readPassword(raw, again) {
    const p = typeof raw === 'string' ? raw : '';
    if (p.length < PASSWORD_MIN) throw fieldErr('password', `密碼至少 ${PASSWORD_MIN} 碼`);
    if (p.length > PASSWORD_MAX) throw fieldErr('password', `密碼最多 ${PASSWORD_MAX} 碼`);
    if (again !== undefined && again !== p) throw fieldErr('passwordAgain', '兩次輸入的密碼不一樣');
    return p;
  }
  // 新帳號（自己註冊、邀請連結）：admin 保留給預設管理員，不給新註冊的人用
  async function newCred(body, pid = null) {
    const username = readUsername(body.username);
    if (username === 'admin') throw fieldErr('username', '「admin」是保留帳號，換一個');
    const password = readPassword(body.password, body.passwordAgain ?? body.password);
    await assertUsernameFree(username, pid);
    return { username, password };
  }
  async function assertUsernameFree(u, pid) {
    const row = await db.get('SELECT participant_id FROM credentials WHERE username = ?', u);
    if (row && row.participant_id !== pid) throw taken();
  }
  async function saveCred(pid, username, password) {
    const now = Date.now();
    const hash = password ? await hashPassword(password) : null;
    try {
      if (hash) await db.run('INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?,?,?,?) ON CONFLICT(participant_id) DO UPDATE SET username = excluded.username, pwd_hash = excluded.pwd_hash, updated_at = excluded.updated_at', pid, username, hash, now);
      else await db.run('UPDATE credentials SET username = ?, updated_at = ? WHERE participant_id = ?', username, now, pid);
    } catch (e) { if (/UNIQUE/i.test(e.message)) throw taken(); throw e; }
  }
  // 同帳號連錯 5 次鎖 15 分鐘；不存在的帳號一樣記、一樣鎖，不透露有沒有這個帳號
  const clearFails = u => db.run('DELETE FROM login_fails WHERE username = ?', u);
  // 先佔用一次嘗試（一條 SQL 完成，多個請求同時來也不會漏算），回傳這是第幾次；超過次數就鎖，不再拿去驗密碼
  async function reserveAttempt(u) {
    const now = Date.now();
    const r = await db.get(`INSERT INTO login_fails (username, count, last_at, locked_until) VALUES (?, 1, ?, 0)
      ON CONFLICT(username) DO UPDATE SET
        count = CASE WHEN login_fails.locked_until = 0 AND login_fails.last_at >= ? THEN login_fails.count + 1 ELSE 1 END,
        locked_until = CASE WHEN login_fails.locked_until > ? THEN login_fails.locked_until ELSE 0 END,
        last_at = excluded.last_at
      RETURNING count, locked_until`, u, now, now - LOCK_MS, now);
    if (Math.random() < 0.05) await db.run('DELETE FROM login_fails WHERE last_at < ? AND locked_until < ?', now - 86_400_000, now); // 偶爾清掉一天前的紀錄
    if (r.locked_until > now) throw locked(r.locked_until);
    if (r.count > LOCK_FAILS) { const until = now + LOCK_MS; await db.run('UPDATE login_fails SET locked_until = ? WHERE username = ?', until, u); throw locked(until); }
    return r.count;
  }
  // 驗失敗：這是第 5 次就鎖 15 分鐘
  async function failAttempt(u, count) {
    if (count < LOCK_FAILS) return;
    const until = Date.now() + LOCK_MS;
    await db.run('UPDATE login_fails SET locked_until = ? WHERE username = ?', until, u);
    throw locked(until);
  }
  // 改密碼、救援登入後：其他裝置全部登出、登入碼換新、還沒用的配對碼作廢（被偷走的登入不能繼續用）
  async function signOutOthers(pid, keepDeviceId) {
    const now = Date.now();
    const r = await db.run('UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND revoked_at IS NULL AND id != ?', now, pid, keepDeviceId || '');
    await db.run('UPDATE participants SET token = ?, updated_at = ? WHERE id = ?', await tokenKey(newToken()), nowIso(), pid);
    await db.run('DELETE FROM pair_codes WHERE participant_id = ? AND used_at IS NULL', pid);
    invalidatePeople();
    return r.changes;
  }
  // 配對碼猜錯次數記在 DB（多份程式共用；記憶體限流各算各的擋不住）。
  // 猜錯的請求對不到哪一組碼，所以全站 5 分鐘內錯 5 次就把還沒用的配對碼全部作廢，要配對的人重新產生即可。
  // 鍵用 #pair：帳號只能有英數 . _ -，不會撞到真的帳號。
  const PAIR_FAIL_KEY = '#pair', PAIR_FAIL_MAX = 5;
  // 查碼之前先佔用一次嘗試（一條 SQL 完成，同時送來的請求各拿到不同的次數），超過上限的連查都不查
  async function reservePairAttempt() {
    const now = Date.now();
    const r = await db.get(`INSERT INTO login_fails (username, count, last_at, locked_until) VALUES (?, 1, ?, 0)
      ON CONFLICT(username) DO UPDATE SET
        count = CASE WHEN login_fails.last_at > ? THEN login_fails.count + 1 ELSE 1 END,
        last_at = excluded.last_at
      RETURNING count`, PAIR_FAIL_KEY, now, now - PAIR_TTL_MS);
    return r.count;
  }
  // 猜滿了：作廢和歸零要一起做，歸零後進來的請求才不會對到舊的碼
  function voidPairCodes() {
    const now = Date.now();
    return db.batch([
      ['UPDATE pair_codes SET expires_at = ? WHERE used_at IS NULL AND expires_at > ?', [now, now]],
      ['DELETE FROM login_fails WHERE username = ?', [PAIR_FAIL_KEY]],
    ]);
  }
  // 配對成功的那一次不算猜錯，還回去（不整個歸零：不然拿自己的碼配一次就能重新開始猜）
  const releasePairAttempt = () => db.run('UPDATE login_fails SET count = count - 1 WHERE username = ? AND count > 0', PAIR_FAIL_KEY);
  let dummyHash = null; // 帳號不存在時也算一次雜湊，花的時間一樣
  const dummy = async () => (dummyHash ||= await hashPassword(newToken()));

  // 只給本人看的安全通知（不發群組訊息，AI 看不到）
  const notice = (pid, kind, detail) => db.run('INSERT INTO account_notices (id, participant_id, kind, detail, created_at) VALUES (?,?,?,?,?)', randId('ntc'), pid, kind, String(detail || '').slice(0, 200), Date.now());

  route('GET', '/api/me/password', async ({ me }) => { requireHuman(me); return credView(await credOf(me.id)); });
  // 第一次設：帳號＋新密碼；之後改帳號或密碼都要先填目前密碼。改密碼後，其他用帳號密碼登入的裝置一起登出（這台不登出）
  route('PUT', '/api/me/password', async ({ me, req }) => {
    requireHuman(me);
    const body = await readJson(req);
    const cur = await credOf(me.id);
    const username = readUsername(body.username ?? cur?.username);
    const wantNew = body.newPassword !== undefined && body.newPassword !== null && body.newPassword !== '';
    const password = wantNew ? readPassword(body.newPassword, body.newPasswordAgain) : null;
    if (!cur && !password) throw invalid(`第一次設定請輸入新密碼（至少 ${PASSWORD_MIN} 碼）`);
    const dev = me.deviceId ? await db.get('SELECT label, created_at FROM devices WHERE id = ?', me.deviceId) : null;
    const viaRescue = !!dev && String(dev.label).startsWith(RESCUE_DEVICE + ' · ') && Date.now() - dev.created_at < 30 * 60_000; // 救援就是忘了密碼
    if (cur && !viaRescue) {
      const n = await reserveAttempt(cur.username);
      if (!(await verifyPassword(String(body.currentPassword ?? ''), cur.pwd_hash))) {
        await failAttempt(cur.username, n);
        throw new ApiError(400, 'WRONG_PASSWORD', '目前密碼不對');
      }
      await clearFails(cur.username);
    }
    if (cur) {
      if (!password && username === cur.username) throw invalid('沒有要改的內容');
    }
    await assertUsernameFree(username, me.id);
    await saveCred(me.id, username, password);
    let loggedOut = 0;
    if (cur && password) loggedOut = await signOutOthers(me.id, me.deviceId); // 這台不登出
    return { ...credView(await credOf(me.id)), loggedOut };
  });
  // 已登入但忘了目前密碼：用這台「人類登入的裝置」直接設新密碼，不驗舊的。
  // 只給裝置登入（AI Token、直接拿登入碼呼叫的都擋）；每人每小時最多 3 次；成功後其他裝置全部登出、登入碼換新，並留安全通知
  const FORGOT_MAX = 3, FORGOT_MS = 3600_000;
  route('POST', '/api/me/password/forgot', async ({ me, req }) => {
    requireHuman(me);
    if (!me.deviceId) throw new ApiError(403, 'DEVICE_REQUIRED', '要在已登入的瀏覽器裡操作（用登入碼直接呼叫 API 不行）');
    const cur = await credOf(me.id);
    if (!cur) throw invalid('還沒設過帳號密碼，直接設定就好，不用目前密碼');
    const body = await readJson(req);
    const password = readPassword(body.newPassword, body.newPasswordAgain);
    const key = '#forgot:' + me.id, now = Date.now(); // # 開頭不會撞到真的帳號
    const r = await db.get('SELECT count, last_at FROM login_fails WHERE username = ?', key);
    const inWindow = !!r && now - r.last_at < FORGOT_MS; // last_at 記這一小時的起點
    if (inWindow && r.count >= FORGOT_MAX) throw new ApiError(429, 'TOO_MANY_RESETS', `一小時內最多 ${FORGOT_MAX} 次，請過一陣子再試`);
    await db.run('INSERT INTO login_fails (username, count, last_at, locked_until) VALUES (?,?,?,0) ON CONFLICT(username) DO UPDATE SET count = excluded.count, last_at = excluded.last_at',
      key, inWindow ? r.count + 1 : 1, inWindow ? r.last_at : now);
    await saveCred(me.id, cur.username, password);
    await clearFails(cur.username); // 帳號原本因為猜錯被鎖的話一起解開
    const loggedOut = await signOutOthers(me.id, me.deviceId);
    const dev = await db.get('SELECT label FROM devices WHERE id = ?', me.deviceId);
    await notice(me.id, 'password_reset', dev?.label || '');
    return { ...credView(await credOf(me.id)), loggedOut };
  });
  route('GET', '/api/me/notices', async ({ me }) => {
    requireHuman(me);
    const rows = await db.all('SELECT * FROM account_notices WHERE participant_id = ? AND read_at IS NULL AND created_at > ? ORDER BY created_at DESC LIMIT 50', me.id, Date.now() - NOTICE_MS);
    return { items: rows.map(r => ({ id: r.id, kind: r.kind, detail: r.detail, createdAt: iso(r.created_at) })) };
  });
  route('POST', '/api/me/notices/read', async ({ me, req }) => {
    requireHuman(me);
    const ids = (await readJson(req)).ids;
    if (!Array.isArray(ids) || ids.length > 100) throw invalid('ids 需為陣列（最多 100 個）');
    for (const id of ids) await db.run('UPDATE account_notices SET read_at = ? WHERE id = ? AND participant_id = ? AND read_at IS NULL', Date.now(), String(id), me.id);
    return { ok: true };
  });
  // authenticate 用：把 Bearer 換成成員；回傳 { p, dev }，找不到回 null
  // 一次查完（每次查詢都可能要跨洲來回）：裝置＋成員 JOIN；AI 的所屬人類狀態一起帶回（owner_status）
  // 登入碼／AI Token：資料庫只存雜湊（h: 開頭），比對雜湊。還沒轉成雜湊的舊資料（原文）也認，認到就順手轉
  const PERSON_SQL = 'SELECT p.*, o.status AS owner_status FROM participants p LEFT JOIN participants o ON o.id = p.owner_id WHERE p.token = ?';
  async function byToken(token) {
    const key = await tokenKey(token), row = await db.get(PERSON_SQL, key);
    if (row || token.startsWith('h:')) return row || null; // 拿雜湊本身來登入不算數
    const old = await db.get(PERSON_SQL + " AND p.token NOT LIKE 'h:%'", token);
    if (old) { await db.run('UPDATE participants SET token = ? WHERE id = ? AND token = ?', key, old.id, token); old.token = key; }
    return old || null;
  }
  async function resolve(token) {
    if (!token.startsWith(DEVICE_PREFIX)) return { p: await byToken(token), dev: null };
    const row = await db.get('SELECT p.*, d.id AS dv_id, d.revoked_at AS dv_revoked, d.expires_at AS dv_expires, d.last_used_at AS dv_last, d.login_provider AS dv_provider FROM devices d LEFT JOIN participants p ON p.id = d.participant_id WHERE d.token_hash = ?', await sha256(token));
    if (!row || row.dv_revoked) throw new ApiError(401, 'INVALID_TOKEN', '這台裝置已登出，請重新配對或用登入碼登入');
    if (row.dv_expires < Date.now()) throw new ApiError(401, 'TOKEN_EXPIRED', '這台裝置太久沒使用，登入已過期，請重新配對');
    const { dv_id, dv_revoked, dv_expires, dv_last, dv_provider, ...p } = row;
    return { p: p.id ? p : null, dev: { id: dv_id, last_used_at: dv_last, provider: dv_provider } };
  }
  // 使用中自動展延；每 20 秒最多寫一次（回傳要執行的語句，讓呼叫端跟其他更新一起送）
  function touchStmt(dev, now = Date.now(), gap = 20_000) { // 間隔跟在線時間一致
    if (now - dev.last_used_at < gap) return null;
    return ['UPDATE devices SET last_used_at = ?, expires_at = ? WHERE id = ?', [now, now + humanTtlMs, dev.id]];
  }
  async function touch(dev, now = Date.now()) { const s = touchStmt(dev, now); if (s) await db.run(s[0], ...s[1]); }

  // ---------- 邀請 ----------
  const listOf = s => String(s || '').split(',').map(x => x.trim()).filter(x => PROJECTS.includes(x));
  const inviteStatus = (iv, now = Date.now()) => (iv.used_at ? '已使用' : iv.revoked_at ? '已取消' : iv.expires_at <= now ? '已過期' : '有效');
  const admissionOf = iv => iv.admission ? JSON.parse(iv.admission) : null;
  const presetsOf = iv => admissionOf(iv)?.presets ?? listOf(iv.projects).map(project => ({
    project, role: roOf(iv.role).includes(project) ? 'viewer' : 'member', title: rolesOf(iv.role)?.[project] ?? roleText(iv.role),
  }));
  const kindOf = iv => admissionOf(iv)?.directory ? 'directory' : admissionOf(iv)?.rejoinId ? 'rejoin' : iv.participant_id ? 'reset' : 'new';
  const inviteView = (iv, people) => ({
    id: iv.id, kind: kindOf(iv), name: iv.name, role: roleText(iv.role), roles: rolesOf(iv.role), readOnly: roOf(iv.role), projects: listOf(iv.projects), presets: presetsOf(iv),
    status: inviteStatus(iv), createdAt: iso(iv.created_at), expiresAt: iso(iv.expires_at), usedAt: iso(iv.used_at),
    ttl: Object.keys(INVITE_TTLS).find(k => INVITE_TTLS[k] === iv.expires_at - iv.created_at) || null,
    usedByName: iv.used_by ? people.get(iv.used_by)?.name ?? null : null, createdByName: people.get(iv.created_by)?.name ?? null,
  });
  const inviteUrl = (base, token) => `${base}/invite/${token}`;
  // 邀請的角色欄存 { 專案: 角色 } 的 JSON；舊資料是單一字串
  function rolesOf(raw) { const s = String(raw || ''); if (!s.startsWith('{')) return null; try { const r = JSON.parse(s); delete r.__ro; return r; } catch { return null; } }
  // 邀請時勾的唯讀專案也存在角色欄的 JSON（__ro）
  function roOf(raw) { const s = String(raw || ''); if (!s.startsWith('{')) return []; try { return JSON.parse(s).__ro || []; } catch { return []; } }
  const roleText = raw => { const r = rolesOf(raw); return r ? Object.entries(r).map(([k, v]) => `${nameOf(k)} ${v}`).join('、') : String(raw || ''); };
  function readInviteProjects(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw invalid('projects 需為陣列，例如 ["預設專案"]');
    const list = [...new Set(raw.map(x => String(x).trim()))];
    if (list.some(x => !PROJECTS.includes(x))) throw invalid(`projects 只能是（專案編號）：${PROJECTS.join('、')}`);
    return PROJECTS.filter(x => list.includes(x));
  }
  const notOffered = () => invalid('請選擇這個工作區的專案，每個專案只能選一次');
  // 發邀請的人不屬於的私人專案，視同不存在；否則管理員能用邀請把別的帳號放進去
  async function assertInvitable(me, projects) {
    const own = String(me.projects || '').split(',').map(id => id.trim());
    const outside = projects.filter(id => !own.includes(id));
    if (outside.length && await db.get("SELECT 1 FROM projects WHERE visibility = 'private' AND id IN (SELECT value FROM json_each(?))", JSON.stringify(outside))) throw notOffered();
  }
  async function readPresets(body, workspace) {
    const options = await db.all('SELECT id FROM projects WHERE workspace_id = ? AND archived = 0 AND deleted_at IS NULL', workspace);
    const ids = new Set(options.map(row => row.id)), presets = new Map();
    if (body.projects != null && !Array.isArray(body.projects)) throw invalid('projects 需為陣列');
    for (const value of body.projects || []) {
      const entry = typeof value === 'string' ? { project: value.trim() } : value;
      const project = entry?.project;
      if (typeof project !== 'string' || !ids.has(project) || presets.has(project)) throw notOffered();
      const role = entry.role ?? (body.readOnly?.includes(project) ? 'viewer' : 'member');
      if (!['member', 'viewer', 'admin'].includes(role)) throw invalid('專案角色須為 member、viewer 或 admin');
      presets.set(project, { project, role, title: readRole(entry.title ?? body.roles?.[project] ?? body.role) });
    }
    for (const project of [...Object.keys(body.roles || {}), ...(Array.isArray(body.readOnly) ? body.readOnly : [])]) {
      if (!presets.has(project)) throw invalid('設定角色的專案必須先勾選');
    }
    return [...presets.values()];
  }
  const collision = `SELECT 1 FROM participants p LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.participant_id = p.id
      WHERE p.id <> ? AND p.status = 'active' AND p.kind <> 'system'
      AND (LOWER(p.name) = LOWER(?) OR (m.role <> 'removed' AND LOWER(m.display_name) = LOWER(?))) LIMIT 1`;
  function nameCollision(name, workspace, exceptId = '') {
    return db.get(collision, workspace, exceptId, name, name);
  }
  async function assertAdmissionName(name, workspace, exceptId) {
    if (!await nameCollision(name, workspace, exceptId)) return;
    let suggestion;
    for (let index = 2; index <= 99; index++) {
      const suffix = '-' + index, candidate = name.slice(0, 40 - suffix.length) + suffix;
      if (!await nameCollision(candidate, workspace, exceptId)) { suggestion = candidate; break; }
    }
    throw new ApiError(409, 'NAME_TAKEN', `「${name}」已有人使用，請換一個名稱`, { field: 'name', suggestion });
  }
  async function removedMember(workspace, name) {
    if (workspace === 'default') return db.get(`SELECT id FROM participants WHERE workspace_id = 'default'
      AND kind = 'human' AND status = 'active' AND workspace_removed_at IS NOT NULL AND LOWER(name) = LOWER(?)`, name);
    return db.get(`SELECT p.id FROM participants p JOIN workspace_members m ON p.id = m.participant_id
      WHERE m.workspace_id = ? AND m.role = 'removed' AND p.kind = 'human' AND p.status = 'active'
      AND LOWER(COALESCE(m.display_name, p.name)) = LOWER(?)`, workspace, name);
  }
  async function validInvite(token) {
    if (!token || typeof token !== 'string') return null;
    const iv = await db.get('SELECT * FROM invites WHERE token_hash = ?', await sha256(token));
    return iv && inviteStatus(iv) === '有效' ? iv : null;
  }
  // ttl 沒帶＝預設；帶了要是 15m／1h／24h／7d
  function readTtl(raw, fallback = INVITE_TTLS[INVITE_TTL_DEFAULT]) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (!Object.hasOwn(INVITE_TTLS, raw)) throw invalid(`ttl 只能是 ${Object.keys(INVITE_TTLS).join('、')}`);
    return INVITE_TTLS[raw];
  }
  async function newInviteToken(ivId, ttlMs, resetBy) {
    const token = newToken(), now = Date.now();
    const { changes } = await db.run(`UPDATE invites SET token_hash = ?, created_at = ?, expires_at = ?, revoked_at = NULL
      ${resetBy ? ', created_by = ?' : ''} WHERE id = ? AND used_at IS NULL`,
      await sha256(token), now, now + ttlMs, ...(resetBy ? [resetBy] : []), ivId);
    if (!changes) throw new ApiError(400, 'INVITE_USED', '這個邀請已經用過了');
    return token;
  }
  async function inviteOut(ctx, base, id, token) {
    const iv = await db.get('SELECT * FROM invites WHERE id = ?', id);
    return { invite: inviteView(iv, await peopleMap(ctx)), token, url: inviteUrl(base, token) };
  }

  route('POST', '/api/invites', async ({ me, ctx, req, base }) => {
    requireHuman(me);
    await requireAdmin(ctx, me, '邀請新成員');
    const body = await readJson(req);
    const name = validateName(body.name);
    const workspace = workspaceOf(me), removed = await removedMember(workspace, name);
    if (workspace !== 'default' || removed || body.directoryLogin != null || (Array.isArray(body.projects) && body.projects.some(p => typeof p === 'object'))) {
      const directory = body.directoryLogin == null ? null : await directoryAdmission.inviteRecipient(body.directoryLogin, req);
      if (removed && !directory) await assertAdmissionName(name, workspace, removed.id);
      else if (!directory) await assertAdmissionName(name, workspace);
      const presets = await readPresets(body, workspace), ttlMs = readTtl(body.ttl);
      await assertInvitable(me, presets.map(p => p.project));
      const id = randId('inv'), token = newToken(), now = Date.now();
      const invitation = { presets, ...(directory ? { directory } : removed ? { rejoinId: removed.id } : {}) };
      const params = [workspace, name, now];
      const available = `NOT EXISTS (SELECT 1 FROM invites WHERE workspace_id = ? AND LOWER(name) = LOWER(?)
        AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?)`;
      if (!await db.get('SELECT 1 WHERE ' + available, ...params)) throw new ApiError(409, 'INVITE_EXISTS', `已經有給「${name}」的有效邀請`);
      await inviteBatch(me, workspace, id, 'workspace.invite_create', { condition: available, args: params }, [
        ['INSERT INTO invites (id, token_hash, name, role, projects, created_by, created_at, expires_at, workspace_id, admission) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [id, await sha256(token), name, JSON.stringify(Object.fromEntries(presets.map(p => [p.project, p.title]))),
            presets.map(p => p.project).join(','), me.id, now, now + ttlMs, workspace, JSON.stringify(invitation)]],
      ], true);
      return { __status: 201, ...(await inviteOut(ctx, base, id, token)) };
    }
    const projects = readInviteProjects(body.projects);
    await assertInvitable(me, projects);
    await assertNameFree(name, { projects });
    const now = Date.now();
    const invs = await db.all("SELECT id, projects FROM invites WHERE workspace_id = 'default' AND name = ? COLLATE NOCASE AND participant_id IS NULL AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?", name, now);
    const dup = invs.find(x => { const xp = listOf(x.projects); return !xp.length || !projects.length || projects.some(pj => xp.includes(pj)); });
    if (dup) throw new ApiError(409, 'INVITE_EXISTS', `已經有給「${name}」的有效邀請，可以在「邀請」清單重新產生`);
    const ttlMs = readTtl(body.ttl);
    // roles＝{ 專案: 角色 }（勾的每個專案各一個）；舊的 role 字串照舊收
    let role;
    if (body.roles && typeof body.roles === 'object' && !Array.isArray(body.roles)) {
      const r = {};
      for (const [k, v] of Object.entries(body.roles)) { if (!projects.includes(k)) throw invalid(`「${nameOf(k)}」沒有勾選，不能設角色`); const x = readRole(v); if (x) r[k] = x; }
      role = Object.keys(r).length ? JSON.stringify(r) : '';
    } else {
      role = String(body.role ?? '').trim();
      if (role.length > 30) throw invalid('角色最多 30 字');
    }
    if (Array.isArray(body.readOnly) && body.readOnly.length) {
      const ro = [...new Set(body.readOnly.map(String))];
      const out = ro.filter(x => !projects.includes(x));
      if (out.length) throw invalid(`唯讀的專案要先勾選：${out.map(nameOf).join('、')}`);
      role = JSON.stringify({ ...(rolesOf(role) || {}), __ro: ro });
    }
    const id = randId('inv'), token = newToken();
    await db.run('INSERT INTO invites (id, token_hash, name, role, projects, participant_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, await sha256(token), name, role, projects.join(','), null, me.id, now, now + ttlMs);
    return { __status: 201, ...(await inviteOut(ctx, base, id, token)) };
  });
  route('GET', '/api/invites', async ({ me, ctx, url }) => {
    await requireAdmin(ctx, me, '查看邀請');
    const rows = await db.all('SELECT * FROM invites WHERE workspace_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 100', workspaceOf(me), Date.now() - INVITE_LIST_MS);
    const people = await peopleMap(ctx);
    return { items: rows.filter(iv => url.searchParams.get('status') !== 'pending' || (!iv.participant_id && inviteStatus(iv) === '有效')).map(iv => inviteView(iv, people)) };
  });
  async function myInvite(ctx, me, id) {
    await requireAdmin(ctx, me, '管理邀請');
    const iv = await db.get('SELECT * FROM invites WHERE id = ? AND workspace_id = ?', id, workspaceOf(me));
    if (!iv) throw new ApiError(404, 'NOT_FOUND', '找不到這個邀請');
    if (iv.participant_id) await requireResetTarget(me, iv.participant_id);
    return iv;
  }
  // 重新產生／重發：同樣內容換新連結，舊連結立刻失效，重新計時（沒帶 ttl 就沿用原本的有效時間）
  route('POST', '/api/invites/:id/regenerate', async ({ me, ctx, params, base, req }) => {
    const iv = await myInvite(ctx, me, params.id);
    const prevTtl = Object.values(INVITE_TTLS).find(v => v === iv.expires_at - iv.created_at) || INVITE_TTLS[INVITE_TTL_DEFAULT];
    const ttlMs = readTtl((await readJson(req).catch(() => ({}))).ttl, prevTtl);
    if (iv.used_at) throw new ApiError(400, 'INVITE_USED', `${iv.name} 已經用這個邀請加入，不需要重發`);
    if (!iv.participant_id && !iv.admission) {
      await assertNameFree(iv.name, { projects: listOf(iv.projects) });
    }
    return inviteOut(ctx, base, iv.id, await newInviteToken(iv.id, ttlMs, iv.participant_id && me.id));
  });
  route('POST', '/api/invites/:id/cancel', async ({ me, ctx, params }) => {
    const iv = await myInvite(ctx, me, params.id);
    if (iv.used_at) throw new ApiError(400, 'INVITE_USED', '這個邀請已經用過了');
    if (!iv.revoked_at) {
      const { changes } = await db.run('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL', Date.now(), iv.id);
      if (!changes) throw new ApiError(400, 'INVITE_USED', '這個邀請已經用過了');
    }
    return { invite: inviteView(await db.get('SELECT * FROM invites WHERE id = ?', iv.id), await peopleMap(ctx)) };
  });

  // 被邀請的人打開連結：有效就給畫面要的資料；失效一律同一句，不分原因
  route('POST', '/api/auth/invite/peek', async ({ req, ctx }) => {
    guard(req);
    const body = await readJson(req);
    const iv = await validInvite(body.token);
    const people = await peopleMap(ctx);
    const admin = adminOf(people);
    if (!iv) { failed(req); return { valid: false }; } // 失效連結不回管理員姓名
    const workspace = await inviteWorkspace(iv), kind = kindOf(iv);
    if (!workspace) return { valid: false };
    if (iv.participant_id) {
      const access = resetAccess(workspace.id, iv.created_by, iv.participant_id);
      if (!await db.get(access.sql, ...access.args)) return { valid: false };
    }
    const presets = presetsOf(iv);
    return { valid: true, kind, inviterName: people.get(iv.created_by)?.name || (workspace.id === 'default' ? admin?.name ?? null : null),
      groupName: workspace.name, workspace, name: iv.participant_id && workspace.id === 'default' ? people.get(iv.participant_id)?.name ?? iv.name : iv.name,
      role: roleText(iv.role), projects: presets.map(({ project }) => ({ id: project, name: nameOf(project) })),
      presets: presets.map(preset => ({ ...preset, name: nameOf(preset.project) })),
      ...(kind === 'directory' ? { directorySession: !!await inviteDirectorySession(req, admissionOf(iv).directory) } : {}),
      expiresAt: iso(iv.expires_at) };
  }, { open: true });

  // 重設影響整個帳號。工作區管理員只可復原本區獨有的本機帳號。
  // 名冊、發行與兌換共用同一條件，避免發行後加入別區仍能用原連結接管。
  function resetAccess(workspace, actorId, targetId) {
    const home = workspace === 'default';
    const inScope = alias => home ? `${alias}.workspace_id = 'default' AND ${alias}.workspace_removed_at IS NULL`
      : `EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.participant_id = ${alias}.id AND m.role <> 'removed')`;
    const activeHumans = "FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL";
    // 舊備份尚未標記管理員時，沿用 adminOf 的首位有效人類規則。
    const manager = home ? `(a.is_admin = 1 OR (NOT EXISTS (SELECT 1 ${activeHumans} AND is_admin = 1)
      AND a.id = (SELECT id ${activeHumans} ORDER BY created_at, id LIMIT 1)))`
      : `EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.participant_id = a.id AND m.role = 'admin')`;
    const sql = `SELECT p.id FROM participants p JOIN participants a ON a.id = ?
      WHERE a.kind = 'human' AND a.status = 'active' AND ${inScope('a')}
      AND p.kind = 'human' AND p.status = 'active' AND p.id <> a.id AND ${inScope('p')}
      AND NOT EXISTS (SELECT 1 FROM directory_identities d WHERE d.participant_id = p.id)
      AND (a.platform_role = 'admin' OR (${manager} AND COALESCE(p.platform_role, '') <> 'admin' AND p.workspace_id = ?
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.participant_id = p.id AND m.workspace_id <> ? AND m.role <> 'removed')))
      ${targetId ? 'AND p.id = ?' : ''}`;
    const args = [actorId, ...(home ? [] : [workspace, workspace, workspace]), workspace, workspace, ...(targetId ? [targetId] : [])];
    return { sql, args, condition: `EXISTS (${sql})` };
  }
  async function resettableIds(me) {
    const { sql, args } = resetAccess(workspaceOf(me), me.id);
    return new Set((await db.all(sql, ...args)).map(row => row.id));
  }
  async function requireResetTarget(me, id) {
    const workspace = workspaceOf(me);
    const t = workspace === 'default'
      ? await db.get("SELECT id, name FROM participants WHERE id = ? AND workspace_id = 'default' AND workspace_removed_at IS NULL AND kind = 'human' AND status = 'active'", id)
      : await db.get(`SELECT p.id, COALESCE(m.display_name, p.name) AS name FROM workspace_members m JOIN participants p ON p.id = m.participant_id
        WHERE m.workspace_id = ? AND m.role <> 'removed' AND p.id = ? AND p.kind = 'human' AND p.status = 'active'`, workspace, id);
    if (!t) throw new ApiError(404, 'NOT_FOUND', '找不到這位人類成員');
    if (t.id === me.id) throw new ApiError(400, 'RESET_SELF', '要換自己的登入碼，請到「API 資訊與登入碼」按「換一組登入碼」');
    const check = resetAccess(workspace, me.id, id);
    if (!await db.get(check.sql, ...check.args)) throw new ApiError(403, 'NOT_ADMIN', '請聯絡平台管理員協助重設登入。公司帳號請洽公司資訊人員。');
    return { t, check };
  }
  route('POST', '/api/participants/:id/reset-login', async ({ me, ctx, params, base, req }) => {
    requireHuman(me);
    if (!platformAdmin(me)) await requireAdmin(ctx, me, '重設成員登入');
    const ttlMs = readTtl((await readJson(req).catch(() => ({}))).ttl);
    const workspace = workspaceOf(me), { t, check } = await requireResetTarget(me, params.id);
    const now = Date.now(), id = randId('inv'), token = newToken();
    await inviteBatch(me, workspace, id, 'workspace.login_reset', check, [
      ['UPDATE participants SET token = ?, updated_at = ? WHERE id = ?', [await tokenKey(newToken()), nowIso(), t.id]],
      ['UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND revoked_at IS NULL', [now, t.id]],
      ['DELETE FROM pair_codes WHERE participant_id = ?', [t.id]],
      ['DELETE FROM app_settings WHERE key = ?', ['relogin:' + t.id]], // 匯入後要重設登入：已經發連結了
      ['DELETE FROM credentials WHERE participant_id = ?', [t.id]], // 密碼一起清掉，用新邀請連結重設
      ['UPDATE invites SET revoked_at = ? WHERE participant_id = ? AND used_at IS NULL AND revoked_at IS NULL', [now, t.id]],
      ['INSERT INTO invites (id, token_hash, name, role, projects, participant_id, created_by, created_at, expires_at, workspace_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [id, await sha256(token), t.name, '', '', t.id, me.id, now, now + ttlMs, workspace]],
    ], false);
    invalidatePeople();
    return inviteOut({}, base, id, token);
  });

  // ---------- 登入碼（長期保留） ----------
  // 登入碼只存雜湊，看不到原本的：要用就產生一組新的（舊的立刻失效；已登入的裝置不受影響），原文只在這次回應。
  // 產生時留安全通知給本人；同一台裝置一天只記一次（編號含裝置與日期，重複寫入會被忽略）
  route('GET', '/api/me/login-code', async ({ me }) => {
    requireHuman(me);
    throw new ApiError(410, 'CODE_NOT_STORED', '平台不保存登入碼原文；要用請產生一組新的（POST /api/me/login-code，舊的會失效）。');
  });
  async function newLoginCode(me) {
    const code = newToken();
    invalidatePeople();
    await db.run('UPDATE participants SET token = ?, updated_at = ? WHERE id = ?', await tokenKey(code), nowIso(), me.id);
    const dev = me.deviceId ? await db.get('SELECT label FROM devices WHERE id = ?', me.deviceId) : null;
    const label = dev?.label || (me.authKind === 'code' ? '用登入碼登入的裝置' : '不明裝置');
    const id = `ntc_code_${me.deviceId || me.id}_${Math.floor(Date.now() / 86_400_000)}`;
    await db.run('INSERT OR IGNORE INTO account_notices (id, participant_id, kind, detail, created_at) VALUES (?,?,?,?,?)', id, me.id, 'login_code_read', label.slice(0, 200), Date.now())
      .catch(e => console.error('notice failed:', e.message));
    return { code };
  }
  route('POST', '/api/me/login-code', async ({ me }) => { requireHuman(me); return newLoginCode(me); });
  route('POST', '/api/me/rotate-code', async ({ me }) => { requireHuman(me); return newLoginCode(me); }); // 舊名稱照收

  // ---------- 我的裝置與配對碼 ----------
  route('GET', '/api/devices', async ({ me }) => {
    requireHuman(me);
    const rows = await db.all('SELECT * FROM devices WHERE participant_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_used_at DESC', me.id, Date.now());
    return { items: rows.map(r => ({ id: r.id, label: r.label, createdAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at), current: r.id === me.deviceId })) };
  });
  route('POST', '/api/devices/:id/logout', async ({ me, params }) => {
    requireHuman(me);
    const r = await db.run('UPDATE devices SET revoked_at = ? WHERE id = ? AND participant_id = ? AND revoked_at IS NULL', Date.now(), params.id, me.id);
    if (!r.changes) throw new ApiError(404, 'NOT_FOUND', '找不到這台裝置');
    return { ok: true, current: params.id === me.deviceId };
  });
  route('POST', '/api/devices/pair-code', async ({ me }) => {
    requireHuman(me);
    const now = Date.now();
    await db.run('DELETE FROM pair_codes WHERE participant_id = ? OR expires_at < ?', me.id, now - 86_400_000);
    for (;;) {
      const n = new DataView(randomBytes(4).buffer).getUint32(0) % 100_000_000;
      const code = String(n).padStart(8, '0');
      if (await db.get('SELECT 1 AS x FROM pair_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?', code, now)) continue;
      await db.run('INSERT INTO pair_codes (code, participant_id, created_at, expires_at) VALUES (?,?,?,?) ON CONFLICT(code) DO UPDATE SET participant_id = excluded.participant_id, created_at = excluded.created_at, expires_at = excluded.expires_at, used_at = NULL', code, me.id, now, now + PAIR_TTL_MS);
      return { code, expiresAt: iso(now + PAIR_TTL_MS) };
    }
  });
  // 網頁登出：只登出這台
  route('POST', '/api/auth/logout', async ({ me }) => {
    if (me.deviceId) await db.run('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), me.deviceId);
    return { ok: true };
  });

  // ---------- 身分來源（可替換的一層） ----------
  const gone = (msg = '這個邀請連結已失效') => new ApiError(400, 'INVITE_INVALID', msg);
  async function inviteWorkspace(iv) {
    const workspace = await db.get('SELECT id, name FROM workspaces WHERE id = ?', iv.workspace_id || 'default');
    return workspace?.id === 'default' ? { ...workspace, name: await groupName() } : workspace;
  }
  async function inviteDirectorySession(req, recipient) {
    const token = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return null;
    try {
      const { p, dev } = await resolve(token);
      if (p?.status !== 'active' || p.kind !== 'human' || dev?.provider !== 'directory') return null;
      await directoryAdmission.checkActor(p, dev.provider);
      const identity = await directoryAdmission.linked(p.id);
      return identity?.scope === recipient.scope && identity.directory_id === recipient.id ? p : null;
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }
  async function acceptWorkspaceInvite(iv, body, ctx, req) {
    const workspace = await inviteWorkspace(iv);
    if (!workspace) throw gone();
    return withWorkspaceWrite(workspace.id, () => acceptWorkspaceInviteIn(workspace, iv, body, ctx, req));
  }
  async function acceptWorkspaceInviteIn(workspace, iv, body, ctx, req) {
    const ws = workspace.id, home = ws === 'default', { presets, directory, rejoinId } = admissionOf(iv);
    let actor = null, identity = null;
    if (directory) {
      if (directory.scope !== directoryAdmission.scope) throw gone();
      if (body.directorySession === true) {
        actor = await inviteDirectorySession(req, directory);
      } else {
        identity = await directoryAdmission.verifyIdentity(body, req);
        if (!identity) {
          failed(req);
          throw new ApiError(400, 'LOGIN_FAILED', FAIL_MSG.directory, { captchaRequired: needCaptcha(req) });
        }
        if (identity.id === directory.id) actor = await db.get(`SELECT p.* FROM directory_identities d
          JOIN participants p ON p.id = d.participant_id WHERE d.scope = ? AND d.directory_id = ?`, directory.scope, identity.id);
      }
      if (body.directorySession === true ? !actor : identity.id !== directory.id) {
        throw new ApiError(403, 'INVITE_WRONG_RECIPIENT', '請使用受邀的公司帳號接受邀請');
      }
    } else if (rejoinId || body.account === true) {
      actor = body.code ? await PROVIDERS.code.verify(body) : await PROVIDERS.password.verify(body);
      if (!actor || (rejoinId && actor.id !== rejoinId)) {
        failed(req);
        throw new ApiError(400, 'LOGIN_FAILED', '請使用原本的帳號密碼或登入碼接受邀請', { captchaRequired: needCaptcha(req) });
      }
      await directoryAdmission.checkActor(actor, 'local');
    }
    if (actor && (actor.status !== 'active' || actor.kind !== 'human')) throw new ApiError(403, 'ACCOUNT_DISABLED', '這個帳號無法接受邀請');
    const existing = actor && (home
      ? (actor.workspace_id === 'default' ? { role: actor.workspace_removed_at ? 'removed' : 'member' } : null)
      : await db.get('SELECT role, display_name FROM workspace_members WHERE workspace_id = ? AND participant_id = ?', ws, actor.id));
    if (existing && existing.role !== 'removed') throw new ApiError(409, 'ALREADY_MEMBER', '此帳號已是工作區成員');
    if ((rejoinId && !existing) || (home && actor && !existing)) throw gone();
    const name = home && actor ? actor.name : validateName(body.name || existing?.display_name || actor?.name || iv.name);
    await assertAdmissionName(name, ws, actor?.id ?? '');
    const anyPassword = [body.username, body.password, body.passwordAgain].some(value => value != null && value !== '');
    const cred = !directory && !actor && anyPassword ? await newCred(body) : null;
    const id = actor?.id || randId('p'), selected = presets.map(p => p.project);
    const projects = [...new Set([...(actor?.projects || '').split(',').filter(Boolean), ...selected])].join(',');
    const at = nowIso(), device = await prepareDevice(id, req, undefined, directory ? 'directory' : 'local');
    const preferences = await inviteProjectSettings(id, presets);
    const conditions = ['EXISTS (SELECT 1 FROM invites WHERE id = ? AND token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?)',
      `NOT EXISTS (${collision})`];
    const args = [iv.id, iv.token_hash, Date.now(), ws, actor?.id ?? '', name, name];
    if (selected.length) {
      conditions.push(`(SELECT COUNT(*) FROM projects WHERE workspace_id = ? AND archived = 0 AND deleted_at IS NULL
        AND id IN (${selected.map(() => '?').join(',')})) = ?`);
      args.push(ws, ...selected, selected.length);
    }
    if (actor) {
      conditions.push(`EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active' AND projects = ?${home ? ' AND workspace_removed_at IS NOT NULL' : ''})`);
      args.push(actor.id, actor.projects);
    }
    if (!home) {
      conditions.push("NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND participant_id = ? AND role <> 'removed')");
      args.push(ws, id);
    }
    const statements = [
      ['UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?', [Date.now(), id, iv.id]],
      actor ? [`UPDATE participants SET projects = ?, updated_at = ?, version = version + 1${home ? ', workspace_removed_at = NULL' : ''} WHERE id = ?`,
        [projects, at, id]]
        : [`INSERT INTO participants (id, kind, name, code, token, workspace_id, created_at, updated_at, last_seen_at, projects)
          VALUES (?,'human',?,?,?,?,?,?,?,?)`, [id, name, await newCode(), await tokenKey(newToken()), ws, at, at, Date.now(), projects]],
      ...(!home ? [[`INSERT INTO workspace_members (workspace_id, participant_id, role, display_name) VALUES (?,?,'member',?)
        ON CONFLICT(workspace_id, participant_id) DO UPDATE SET role = 'member', display_name = excluded.display_name`, [ws, id, name]]] : []),
      ...preferences.statements,
      ...device.statements,
    ];
    if (cred) statements.push(['INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?,?,?,?)',
      [id, cred.username, await hashPassword(cred.password), Date.now()]]);
    if (directory && actor) {
      conditions.push(`EXISTS (SELECT 1 FROM directory_identities WHERE participant_id = ? AND scope = ? AND directory_id = ?${identity ? '' : ' AND disabled_at IS NULL'})`);
      args.push(id, directory.scope, directory.id);
      if (identity) statements.push(['UPDATE directory_identities SET confirmed_at = ?, disabled_at = NULL WHERE participant_id = ?', [Date.now(), id]]);
    } else if (directory) {
      statements.push(['INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
        [directory.scope, directory.id, id, identity.displayName, Date.now()]]);
    }
    try {
      await inviteBatch(actor, ws, iv.id, 'workspace.invite_accept',
        { condition: [...conditions, ...preferences.conditions].join(' AND '), args: [...args, ...preferences.args] },
        statements, false, id);
    } catch (error) {
      if (cred && (error.code === '23505' || /unique constraint/i.test(error.message))) await assertUsernameFree(cred.username, id);
      if (error.status === 409) {
        if (!await validInvite(body.token)) throw gone();
        await assertAdmissionName(name, ws, actor?.id ?? '');
      }
      throw error;
    }
    invalidatePeople();
    ctx.people = null;
    const person = (await peopleMap(ctx)).get(id);
    return { participant: { ...person, name, selectedWorkspaceId: ws }, token: device.token, workspace };
  }
  const PROVIDERS = {
    // 邀請連結：新成員加入，或「重設登入」後回到原本的身分
    invite: {
      label: '邀請連結',
      async verify(body, ctx, req) {
        const iv = await validInvite(body.token);
        if (!iv) return null;
        if (iv.admission) return acceptWorkspaceInvite(iv, body, ctx, req);
        const now = Date.now();
        let pid = iv.participant_id, name = iv.name, created = false;
        const proj = listOf(iv.projects);
        if (!pid) {
          name = validateName(body.name ?? iv.name);
          await assertNameFree(name, { projects: proj });
        } else {
          const t = await db.get("SELECT * FROM participants WHERE id = ? AND status = 'active'", pid);
          if (!t) throw gone();
          name = t.name;
        }
        // 選填帳號密碼；三格都空＝不設，填了就要都對（在佔用邀請前檢查，錯了連結還能用）
        const any = [body.username, body.password, body.passwordAgain].some(x => x !== undefined && x !== null && x !== '');
        let cred = null;
        if (any) {
          cred = await newCred(body, pid);
        }
        // 先佔用（一次性）：同時按兩次只有一次成功
        const access = pid && resetAccess(iv.workspace_id || 'default', iv.created_by, pid);
        const r = await db.run(`UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND token_hash = ?
          ${access ? 'AND ' + access.condition : ''}`, now, iv.id, now, iv.token_hash, ...(access?.args || []));
        if (!r.changes) throw gone();
        if (!pid) {
          pid = randId('p');
          const ts = nowIso();
          invalidatePeople();
          const roles = rolesOf(iv.role);
          try {
            await db.run(`INSERT INTO participants (id, kind, name, role, code, token, token_expires_at, created_at, updated_at, last_seen_at, projects)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`, pid, 'human', name, roles ? Object.values(roles)[0] || '' : iv.role || '', await newCode(), await tokenKey(newToken()), 0, ts, ts, now, proj.join(','));
            await assertNameFree(name, { exceptId: pid, projects: proj });
          } catch (e) {
            // 檢查名稱到建人之間，名稱在同專案被別人用掉 → 刪掉剛建的列並把邀請還回去，換個名稱就能重試
            await db.run('DELETE FROM participants WHERE id = ?', pid).catch(() => {});
            await db.run('UPDATE invites SET used_at = NULL WHERE id = ? AND used_at = ? AND used_by IS NULL', iv.id, now);
            invalidatePeople();
            await assertNameFree(name, { projects: proj });
            throw e;
          }
          await setInitialRoles(pid, roles || Object.fromEntries(proj.map(pj => [pj, iv.role || ''])));
          if (roOf(iv.role).length) await setInitialReadOnly(pid, roOf(iv.role));
          created = true;
        }
        await db.run('UPDATE invites SET used_by = ? WHERE id = ?', pid, iv.id);
        if (cred) await saveCred(pid, cred.username, cred.password);
        // 通知邀請的管理員「X 已加入」
        invalidatePeople();
        const c2 = {};
        const people = await peopleMap(c2);
        const p = people.get(pid), inviter = people.get(iv.created_by);
        // 非預設工作區沒有跨專案的 all 頻道，復原帳號也未必有共用專案。
        if (inviter && inviter.status === 'active' && (!iv.participant_id || iv.workspace_id === 'default')) {
          const text = created
            ? `[通知] ${name} 已加入（${[roleText(iv.role), proj.length ? '專案：' + proj.map(nameOf).join('、') : '還沒有專案'].filter(Boolean).join('，')}）`
            : `[通知] ${name} 已用新的邀請連結重新登入`;
          await createMessage(c2, p, { text, requestId: `invite_${iv.id}_${now}`, recipientIds: [inviter.id], project: proj.length === 1 ? proj[0] : 'all' }, { systemNotice: true }).catch(e => console.error('join notice failed:', e.message));
        }
        Object.assign(ctx, c2);
        if (iv.participant_id && iv.workspace_id && iv.workspace_id !== 'default') {
          return { participant: { ...p, name: iv.name, selectedWorkspaceId: iv.workspace_id },
            token: await issueDevice(pid, req), workspace: await inviteWorkspace(iv) };
        }
        return p;
      },
    },
    // 8 位數配對碼：已登入的裝置產生，5 分鐘、一次性
    pair: {
      label: '裝置配對',
      async verify(body) {
        const code = String(body.code ?? '').replace(/\D/g, '');
        if (code.length !== 8) return null;
        const attempt = await reservePairAttempt();
        if (attempt > PAIR_FAIL_MAX) { await voidPairCodes(); return null; }
        const now = Date.now();
        const row = await db.get('SELECT * FROM pair_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?', code, now);
        if (!row) {
          if (attempt >= PAIR_FAIL_MAX) await voidPairCodes();
          return null;
        }
        // 查到之後、用掉之前可能剛好被作廢，用掉的時候再看一次期限
        const used = Date.now();
        const r = await db.run('UPDATE pair_codes SET used_at = ? WHERE code = ? AND used_at IS NULL AND expires_at > ?', used, code, used);
        if (!r.changes) return null;
        await releasePairAttempt();
        return db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", row.participant_id);
      },
    },
    // 登入碼：長期保留、不設期限；換一組或被重設登入後舊的失效
    code: {
      label: '登入碼',
      async verify(body) {
        const code = String(body.code ?? '').trim();
        if (!code || code.startsWith(DEVICE_PREFIX)) return null;
        const p = await byToken(code);
        if (!p || p.status !== 'active') return null;
        if (p && p.kind !== 'human') throw new ApiError(400, 'AI_TOKEN', '這是 AI 的 Token，只能給 AI 透過 API 使用，不能登入網頁。請貼你本人的登入碼。');
        return p;
      },
    },
    // 帳號密碼：錯誤只說「帳號或密碼不對」；鎖住時密碼對也不放行
    password: {
      label: '帳號密碼',
      device: PWD_DEVICE,
      notice: 'password_login',
      async verify(body) {
        const u = normUsername(body.username);
        const pw = typeof body.password === 'string' ? body.password : '';
        if (!validUsername(u) || !pw || pw.length > PASSWORD_MAX) { await verifyPassword('x', await dummy()); return null; }
        const n = await reserveAttempt(u); // 先算次數再驗（鎖住或超過次數會直接丟 429）
        const c = await db.get('SELECT * FROM credentials WHERE username = ?', u);
        const ok = await verifyPassword(pw, c?.pwd_hash || await dummy());
        const p = ok && c ? await db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", c.participant_id) : null;
        if (!p) { await failAttempt(u, n); return null; }
        await clearFails(u);
        return p;
      },
    },
    // 主機救援連結：一次性、15 分鐘、只給管理員
    rescue: {
      label: '主機救援連結',
      device: RESCUE_DEVICE,
      notice: 'rescue_login',
      async verify(body, ctx, req) {
        if (!body.token || typeof body.token !== 'string') return null;
        const now = Date.now();
        const row = await db.get('SELECT * FROM rescue_links WHERE token_hash = ?', await sha256(body.token));
        if (!row || row.used_at || row.expires_at <= now) return null;
        const restoring = await restoreSession();
        if (restoring?.by ? restoring.by !== row.participant_id : !adminOf.ids(await peopleMap(ctx)).has(row.participant_id)) return null;
        const r = await db.run(`UPDATE rescue_links SET used_at = ?, used_device = ? WHERE id = ? AND used_at IS NULL
          AND COALESCE((SELECT value FROM app_settings WHERE key = ?), 'generation:') = ${RESCUE_SCOPE_SQL}`,
        now, deviceLabelAs(RESCUE_DEVICE, req.headers.get('user-agent') || ''), row.id, 'rescue_scope:' + row.id);
        if (!r.changes) return null;
        return db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", row.participant_id);
      },
    },
  };
  const FAIL_MSG = {
    password: '帳號或密碼不對。',
    rescue: '這個救援連結已失效（15 分鐘、只能用一次）。請聯絡管理員。',
    invite: '這個邀請連結已失效',
    pair: '配對碼不對或已過期，請在已登入的裝置重新產生',
    code: '登入碼無效。請確認是從同一個網站（網址相同）複製的。',
    directory: '公司帳號或密碼不對。',
  };
  async function reauthCredential(me) {
    if (me.loginProvider === 'directory') return null;
    const credential = await credOf(me.id);
    if (!credential) throw new ApiError(403, 'PASSWORD_REQUIRED', '請先設定登入密碼');
    return credential;
  }
  function requireReauthDevice(me) {
    if (!me.deviceId) throw new ApiError(403, 'DEVICE_REQUIRED', '請在已登入的瀏覽器再次驗證');
  }
  async function requireReauth(me) {
    requireHuman(me);
    await reauthCredential(me);
    requireReauthDevice(me);
    const now = Date.now();
    if (!(await db.get(`SELECT 1 FROM devices WHERE id = ? AND participant_id = ? AND revoked_at IS NULL
      AND expires_at > ? AND reauth_at > ?`, me.deviceId, me.id, now, now - REAUTH_MS))) {
      throw new ApiError(403, 'REAUTH_REQUIRED', '請先在這台裝置再次驗證身分');
    }
  }
  route('POST', '/api/auth/reauth', async ({ me, ctx, req }) => {
    requireHuman(me);
    const cred = await reauthCredential(me);
    requireReauthDevice(me);
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const actor = me.loginProvider === 'directory'
      ? await directoryVerify(body, req)
      : await PROVIDERS.password.verify({ username: cred.username, password: body.password }, ctx, req);
    if (actor?.id !== me.id) {
      failed(req);
      throw new ApiError(400, 'WRONG_PASSWORD', FAIL_MSG.password, { captchaRequired: needCaptcha(req) });
    }
    const now = Date.now();
    const { changes } = await db.run('UPDATE devices SET reauth_at = ? WHERE id = ? AND participant_id = ? AND revoked_at IS NULL AND expires_at > ?',
      now, me.deviceId, me.id, now);
    if (!changes) throw new ApiError(403, 'DEVICE_REQUIRED', '裝置登入已失效');
    return { ok: true, reauthUntil: iso(now + REAUTH_MS) };
  });
  // 本機帳號自行連結公司身分：兩邊的密碼都要驗過，所以不需要管理員代辦
  route('POST', '/api/me/directory-identity', async ({ me, req }) => {
    requireHuman(me);
    if (!directoryEnabled) throw new ApiError(404, 'NOT_FOUND', '沒有啟用公司登入');
    await requireReauth(me);
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const identity = await directoryAdmission.verifyIdentity(body, req);
    if (!identity) {
      failed(req);
      throw new ApiError(400, 'LOGIN_FAILED', FAIL_MSG.directory, { captchaRequired: needCaptcha(req) });
    }
    return directoryAdmission.link(me, { id: me.id }, identity);
  });
  route('POST', '/api/auth/:method', async ({ req, params, ctx }) => {
    const restoring = await restoreSession();
    const suspended = () => new ApiError(503, 'RESTORE_IN_PROGRESS', '資料還原中，僅匯入的操作者能登入');
    if (restoring && !['password', 'directory', 'rescue'].includes(params.method)) throw suspended();
    const prov = Object.hasOwn(PROVIDERS, params.method) ? PROVIDERS[params.method]
      : params.method === 'directory' && directoryEnabled ? { verify: (body, _ctx, request) => directoryVerify(body, request, restoring?.by), device: '公司登入' } : null;
    if (!prov) throw new ApiError(404, 'NOT_FOUND', '沒有這種登入方式');
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const verified = await prov.verify(body, ctx, req);
    if (params.method === 'invite' && verified?.workspace) {
      return { token: verified.token, participant: publicParticipant(verified.participant, await peopleMap(ctx)), workspace: verified.workspace };
    }
    const p = verified;
    if (!p) { failed(req); throw new ApiError(400, params.method === 'invite' ? 'INVITE_INVALID' : params.method === 'rescue' ? 'RESCUE_INVALID' : 'LOGIN_FAILED', FAIL_MSG[params.method], { captchaRequired: needCaptcha(req) }); }
    if (restoring && p.id !== restoring.by) throw suspended();
    if (params.method === 'rescue') await signOutOthers(p.id, null); // 救援＝帳號可能被別人拿走：先把別人的登入全部收掉
    const label = prov.device ? deviceLabelAs(prov.device, req.headers.get('user-agent') || '') : undefined;
    const token = await issueDevice(p.id, req, label, params.method === 'directory' ? 'directory' : 'local');
    if (prov.notice) await notice(p.id, prov.notice, label).catch(e => console.error('notice failed:', e.message));
    return { token, participant: publicParticipant(p, await peopleMap(ctx)) };
  }, { open: true });

  return { resettableIds, resolve, touch, touchStmt, methods: Object.keys(PROVIDERS), newCred, saveCred, requireReauth };
}
