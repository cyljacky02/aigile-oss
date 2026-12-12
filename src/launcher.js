import { toolDef } from './agent-tools.js';
// AI 啟動器：配對碼、已配對電腦、本機白名單同步（唯讀展示）與遠端啟動紀錄／派工
// 安全設計：
//   - 資料夾與 AI 白名單只能在該電腦本機登記（launcher_regs 僅供網頁顯示；啟動器永遠只信任本機白名單）
//   - 只有 AI 所屬的人類本人能按「啟動」（管理員也不得代按）
//   - 一次性碼由網頁發給登入的人、8 碼、10 分鐘有效、單次使用、不含 AI Token；一次性碼與裝置金鑰都只存 SHA-256

const PAIR_TTL_MS = 10 * 60_000;
const ONLINE_WINDOW_MS = 90_000;
const JOB_TIMEOUT_MS = 30_000;
const JOB_MAX_POLL_AGE_MS = 60_000;
const LOG_LIMIT = 20;
const WRAP_MS = 2 * 60_000; // 停止視窗：請 AI 收尾最多等這麼久，到了只問人、不自動強關

const MACHINE_RE = /^[0-9a-f]{64}$/; // 電腦識別的雜湊（啟動器算好才送，平台沒有原值）
const OTP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const OTP_RE = /^[A-HJKMNP-Z2-9]{8}$/;
const randOtp = () => [...crypto.getRandomValues(new Uint8Array(8))].map(n => OTP_ALPHABET[n % OTP_ALPHABET.length]).join('');

const safeDetails = new Set(['illegal_request', 'illegal_action', 'illegal_payload', 'folder not registered',
  'folder missing', 'window_still_open', 'launcher_update_required', 'tool not allowed', 'spawn_failed', 'awaiting_local_confirmation', 'local_confirmed', 'local_consent_required', 'consent_denied', 'dialog_unavailable', 'confirmation_timeout', 'request_expired', 'folder_changed', '電腦沒回應', '電腦已停用', '電腦不在線']);
const safeDetail = value => safeDetails.has(value) ? value : value ? 'launch_failed' : '';

export function registerLauncher({ assertToolOn, launchTransport, localLauncherPackage = false, launcherSetupText, route, db, ApiError, invalid, readJson, randId, newToken, sha256, requireHuman, requireAdmin, peopleMap, agentDir, writeDm = null, projectsOf = () => [], savedAt = async () => 0, live = null, notifyLauncher = null, flowRuns = null }) {
  const isLauncherOnline = (row, now = Date.now()) => !!row && !row.revoked_at && (row.last_seen_at || 0) > 0 && now - row.last_seen_at < ONLINE_WINDOW_MS;

  async function expireOldJobs(ownerId = null, now = Date.now()) {
    const cutoff = now - JOB_TIMEOUT_MS;
    if (ownerId) {
      await db.run(
        "UPDATE launcher_jobs SET status = 'timeout', detail = '電腦沒回應', updated_at = ?, finished_at = ? WHERE owner_id = ? AND ((status = 'pending' AND ((detail = 'awaiting_local_confirmation' AND updated_at < ?) OR (detail = 'local_confirmed' AND updated_at < ?) OR (detail NOT IN ('awaiting_local_confirmation','local_confirmed') AND created_at < ?))) OR (status = 'opened' AND setup_claimed_at IS NULL AND created_at < ?))",
        now, now, ownerId, cutoff - 90_000, cutoff, cutoff, cutoff,
      );
    }
  }

  async function requireLauncher(req) {
    const auth = req.headers.get('authorization') || '';
    const m = /^Bearer\s+(\S+)/i.exec(auth.trim());
    const tok = m ? m[1] : '';
    if (!tok.startsWith('lk_')) throw new ApiError(401, 'UNAUTHORIZED', '缺少啟動器裝置金鑰');
    const row = await db.get('SELECT * FROM launchers WHERE token_hash = ?', await sha256(tok));
    if (!row || row.revoked_at) throw new ApiError(401, 'LAUNCHER_DISABLED', '這台電腦的啟動器已停用或找不到，請重新配對');
    const now = Date.now();
    // 已配對的電腦補上識別：之後設定檔不見、重新配對也認得是同一台
    const machine = req.headers.get('x-aigile-machine') || '';
    if (MACHINE_RE.test(machine) && row.machine_hash !== machine) await db.run('UPDATE launchers SET machine_hash = ? WHERE id = ?', machine, row.id);
    if (now - (row.last_seen_at || 0) > 15_000) {
      await db.run('UPDATE launchers SET last_seen_at = ? WHERE id = ?', now, row.id);
      row.last_seen_at = now;
    }
    return row;
  }

  async function pairGuard(req, now) {
    const ipKey = 'launcher-pair:' + await sha256(req.headers.get('cf-connecting-ip') || 'local');
    const globalKey = 'launcher-pair:global';
    async function checkLock() {
      const lock = await db.get('SELECT MAX(locked_until) AS until FROM login_fails WHERE username IN (?, ?)', ipKey, globalKey);
      const retryAfter = Math.ceil(((lock?.until || 0) - now) / 1000);
      if (retryAfter > 0) throw new ApiError(429, 'PAIR_RATE_LIMIT', `請在 ${retryAfter} 秒後再試`, { retryAfter });
    }
    async function rejectCode() {
      await checkLock();
      const lockSql = `INSERT INTO login_fails (username, count, last_at, locked_until)
        SELECT ?, COUNT(*), ?, ? FROM launcher_pair_failures WHERE failed_at > ? AND (CAST(? AS TEXT) IS NULL OR ip_key = ?)
        HAVING COUNT(*) >= ?
        ON CONFLICT(username) DO UPDATE SET count = excluded.count, last_at = excluded.last_at,
          locked_until = excluded.locked_until WHERE login_fails.locked_until <= excluded.last_at`;
      await db.batch([
        ['DELETE FROM launcher_pair_failures WHERE failed_at <= ?', [now - PAIR_TTL_MS]],
        ['INSERT INTO launcher_pair_failures (ip_key, failed_at) VALUES (?, ?)', [ipKey, now]],
        [lockSql, [ipKey, now, now + PAIR_TTL_MS, now - PAIR_TTL_MS, ipKey, ipKey, 5]],
        [lockSql, [globalKey, now, now + PAIR_TTL_MS, now - PAIR_TTL_MS, null, null, 51]],
      ]);
      await checkLock();
      throw new ApiError(400, 'INVALID_PAIR_CODE', '配對碼不存在、已使用或已過期');
    }
    return { ipKey, globalKey, checkLock, rejectCode };
  }

  async function launcherStateFor(me, ctx) {
    const now = Date.now();
    // 一次並行查完；啟動紀錄只掃一遍（以前分四次查，其中「關過的視窗」逐筆比對）。結果要的才留欄位
    const [people, allComputers, regs, folderRows, jobs] = await Promise.all([
      peopleMap(ctx),
      db.all('SELECT * FROM launchers WHERE owner_id = ? ORDER BY created_at DESC', me.id),
      db.all('SELECT r.* FROM launcher_regs r JOIN launchers l ON l.id = r.launcher_id WHERE l.owner_id = ? AND l.revoked_at IS NULL ORDER BY r.updated_at DESC', me.id),
      db.all(`SELECT f.launcher_id, f.folder, f.generation, (SELECT r.id FROM launcher_folder_removals r WHERE r.launcher_id=f.launcher_id AND r.folder=f.folder AND r.generation=f.generation AND r.completed_at IS NULL) AS removal_id
        FROM launcher_folders f JOIN launchers l ON l.id = f.launcher_id WHERE l.owner_id = ? AND l.revoked_at IS NULL ORDER BY f.folder`, me.id),
      db.all('SELECT id, ai_id, launcher_id, agent, folder, tool, status, detail, created_at, updated_at, finished_at, setup_claimed_at, stop_hash, stop_requested_at, window_closed_at, wrap_requested_at, wrap_until, wrap_done_at, wrap_saved FROM launcher_jobs WHERE owner_id = ? ORDER BY created_at DESC', me.id),
    ]);
    const [capabilityRows, upgradeRows, versionRows] = await Promise.all([
      Promise.all(allComputers.map(c => db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-caps:' + c.id))),
      Promise.all(allComputers.map(c => db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-upgrade:' + c.id))),
      Promise.all(allComputers.map(c => db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-version:' + c.id))),
    ]);
    const capabilitiesById = new Map(allComputers.map((c, i) => [c.id, (capabilityRows[i]?.value || '').split(',').filter(Boolean)]));
    const upgradeById = new Map(allComputers.map((c, i) => { try { return [c.id, JSON.parse(upgradeRows[i]?.value || 'null')]; } catch { return [c.id, null]; } }));
    const versionById = new Map(allComputers.map((c, i) => [c.id, versionRows[i]?.value || null]));
    const computers = allComputers.filter(c => c.revoked_at == null), compName = new Map(allComputers.map(c => [c.id, c.name])); // 紀錄上的電腦名稱，停用過的也要
    const waitingJob = j => j.status === 'pending' || (j.status === 'opened' && j.setup_claimed_at == null);
    const late = jobs.filter(j => waitingJob(j) && (j.status === 'pending' && j.detail === 'awaiting_local_confirmation' ? j.updated_at < now - 120000 : j.status === 'pending' && j.detail === 'local_confirmed' ? j.updated_at < now - JOB_TIMEOUT_MS : j.created_at < now - JOB_TIMEOUT_MS));
    if (late.length) { await expireOldJobs(me.id, now); for (const j of late) Object.assign(j, { status: 'timeout', detail: '電腦沒回應', finished_at: now }); }
    const myAis = [...people.values()].filter(p => p.kind === 'ai' && !p.is_external && p.owner_id === me.id && p.status !== 'deleted');
    const aiMap = new Map(myAis.map(a => [a.id, a]));

    const regByAi = new Map();
    const aisByLauncher = new Map();
    for (const r of regs) {
      const ai = aiMap.get(r.ai_id);
      if (!ai) continue;
      if (!regByAi.has(r.ai_id)) regByAi.set(r.ai_id, r);
      const list = aisByLauncher.get(r.launcher_id) || [];
      list.push({ aiId: ai.id, name: ai.name, agent: r.agent, folder: r.folder, tool: r.tool });
      aisByLauncher.set(r.launcher_id, list);
    }

    const lastUsed = new Map(), lastRun = new Map(); // 資料夾上次開過、這隻 AI 最近一次啟動（含等候中）
    for (const j of jobs) {
      if (j.status !== 'opened' && j.status !== 'pending') continue;
      if (!lastRun.has(j.ai_id)) lastRun.set(j.ai_id, j.created_at);
      const k = j.launcher_id + '\n' + j.folder;
      if (j.status === 'opened' && !lastUsed.has(k)) lastUsed.set(k, j.created_at);
    }
    const folders = folderRows.map(f => ({ ...f, last_used: lastUsed.get(f.launcher_id + '\n' + f.folder) || null }));
    const openWindows = jobs.filter(j => j.status === 'opened' && j.window_closed_at == null);
    for (const [id, entries] of aisByLauncher) for (const entry of entries) {
      const sessions = openWindows.filter(w => w.launcher_id === id && w.folder === entry.folder && w.ai_id === entry.aiId);
      entry.running = sessions.length > 0;
      entry.canStop = sessions.length > 0 && sessions.every(w => !!w.stop_hash);
      entry.sessionIds = sessions.map(w => w.id);
    }
    const compMap = new Map(computers.map(c => [c.id, c]));
    const pendingRows = jobs.filter(waitingJob);
    const pendingByAi = new Map();
    for (const j of pendingRows) if (!pendingByAi.has(j.ai_id)) pendingByAi.set(j.ai_id, { id: j.id, launcherId: j.launcher_id, folder: j.folder, tool: j.tool, status: j.status, detail: safeDetail(j.detail), createdAt: new Date(j.created_at).toISOString(), updatedAt: new Date(j.updated_at).toISOString() });

    const closed = jobs.filter(j => j.window_closed_at != null && !(lastRun.get(j.ai_id) > j.created_at));
    // 最近一次是從網頁停的：停好了、有沒有收尾（收到 AI 的收尾回報才算）
    const stopped = new Map();
    for (const j of closed) if (j.wrap_requested_at && j.window_closed_at > (stopped.get(j.ai_id)?.window_closed_at || 0)) stopped.set(j.ai_id, j);
    for (const [launcherId, rows] of aisByLauncher) for (const item of rows) {
      item.windowClosed = closed.some(j => j.ai_id === item.aiId && j.folder === item.folder && j.launcher_id === launcherId);
    }
    const ais = {};
    for (const ai of myAis) {
      const sessions = openWindows.filter(w => w.ai_id === ai.id && isLauncherOnline(compMap.get(w.launcher_id), now));
      const r = regByAi.get(ai.id);
      const comp = r ? compMap.get(r.launcher_id) : null;
      ais[ai.id] = {
        registered: !!r && !!comp,
        launcherId: comp?.id || null,
        launcherName: comp?.name || '',
        launcherOnline: comp ? isLauncherOnline(comp, now) : false,
        launcherLastSeenAt: comp?.last_seen_at ? new Date(comp.last_seen_at).toISOString() : null,
        upgradeFailure: comp && upgradeById.get(comp.id)?.error !== 'ok' ? upgradeById.get(comp.id) : null,
        folder: r?.folder || '',
        tool: r?.tool || '',
        agent: r?.agent || agentDir(ai),
        pendingJob: pendingByAi.get(ai.id) || null,
        // 視窗還開著、而且那台電腦的啟動器在線，才算「已在執行」（重開機後舊視窗不算）
        running: sessions.length > 0,
        ...stopStateOf(ai.id, compMap, openWindows, stopped, now),
        lastClosed: lastClosedOf(ai.id, jobs),
        computerRemoved: !r && jobs.some(j => j.ai_id === ai.id && !compMap.has(j.launcher_id)),
        runningSince: sessions.length ? new Date(Math.min(...sessions.map(w => w.created_at))).toISOString() : null,
      };
    }

    const logRows = jobs.slice(0, LOG_LIMIT);
    const logs = logRows.map(j => ({
      id: j.id,
      aiId: j.ai_id,
      aiName: people.get(j.ai_id)?.name || j.agent,
      launcherId: j.launcher_id,
      launcherName: compName.get(j.launcher_id) || '電腦',
      status: j.status,
      detail: safeDetail(j.detail),
      createdAt: new Date(j.created_at).toISOString(),
      finishedAt: j.finished_at ? new Date(j.finished_at).toISOString() : null,
      setupClaimed: !!j.setup_claimed_at,
      windowClosed: !!j.window_closed_at,
      connected: !!j.setup_claimed_at && !j.window_closed_at && (people.get(j.ai_id)?.last_seen_at || 0) > j.created_at,
    }));

    return {
      localLauncherPackage,
      launchers: computers.map(c => ({
        id: c.id,
        name: c.name,
        platform: c.platform,
        capabilities: capabilitiesById.get(c.id) || [],
        launcherVersion: versionById.get(c.id) || upgradeById.get(c.id)?.current || null,
        upgradeFailure: upgradeById.get(c.id)?.error === 'ok' ? null : upgradeById.get(c.id),
        online: isLauncherOnline(c, now),
        lastSeenAt: c.last_seen_at ? new Date(c.last_seen_at).toISOString() : null,
        createdAt: new Date(c.created_at).toISOString(),
        ais: aisByLauncher.get(c.id) || [],
        openSessions: openWindows.filter(w => w.launcher_id === c.id).map(w => ({
          sessionId: w.id, aiId: w.ai_id, folder: w.folder, name: people.get(w.ai_id)?.name || w.ai_id,
        })),
        folderUsage: folders.filter(f => f.launcher_id === c.id).map(f => ({folder:f.folder,generation:f.generation,removalId:f.removal_id,lastUsedAt:f.last_used ? new Date(f.last_used).toISOString() : null})),
        folders: folders.filter(f => f.launcher_id === c.id).map(f => f.folder),
      })),
      ais,
      logs,
    };
  }

  // 最後關掉的視窗。short＝開不到 3 分鐘就關；byWeb＝從網頁停的
  function lastClosedOf(aiId, jobs) {
    const j = jobs.filter(x => x.ai_id === aiId && x.window_closed_at != null).sort((a, b) => b.window_closed_at - a.window_closed_at)[0];
    return j ? { at: new Date(j.window_closed_at).toISOString(), createdAt: new Date(j.created_at).toISOString(), short: j.window_closed_at - j.created_at < 3 * 60_000, byWeb: j.wrap_requested_at != null } : null;
  }

  // 停止視窗的現況：只看還開著的視窗；電腦離線時也列得出來（可以排著）。舊版啟動器開的沒有 stop_hash，網頁停不了
  function stopStateOf(aiId, compMap, openWindows, stopped, now) {
    const online = w => isLauncherOnline(compMap.get(w.launcher_id), now);
    const mine = openWindows.filter(w => w.ai_id === aiId && compMap.has(w.launcher_id));
    const live = mine.filter(online), list = live.length ? live : mine.filter(w => w.stop_hash);
    if (!list.length) {
      const j = stopped.get(aiId);
      return { window: null, stopped: j ? { at: new Date(j.window_closed_at).toISOString(), wrapped: j.wrap_done_at != null, saved: j.wrap_saved === 1 } : null };
    }
    const w = list[0], comp = compMap.get(w.launcher_id), until = list.map(x => x.wrap_until).filter(Boolean);
    return { stopped: null, window: {
      jobIds: list.map(x => x.id), launcherName: comp.name, folder: w.folder, tool: w.tool, online: online(w),
      windows: list.map(x => ({ launcherName: compMap.get(x.launcher_id).name, folder: x.folder })),
      canStop: list.every(x => !!x.stop_hash),
      stopping: list.some(x => x.wrap_requested_at != null),
      now: list.some(x => x.stop_requested_at != null && x.wrap_done_at == null), // 已經按了立刻關
      done: list.every(x => x.wrap_done_at != null),
      until: until.length ? new Date(Math.max(...until)).toISOString() : null,
    } };
  }

  // 收尾：視窗自己連上來（同一個 job）才請 AI 收尾、開始倒數；離線排著的，連上之前不動
  async function startWrap(job, now = Date.now()) {
    const got = await db.get('UPDATE launcher_jobs SET wrap_started_at = ?, wrap_until = ? WHERE id = ? AND wrap_requested_at IS NOT NULL AND wrap_started_at IS NULL AND stop_requested_at IS NULL RETURNING ai_id, owner_id', now, now + WRAP_MS, job);
    if (!got || !writeDm) return;
    const ai = await db.get('SELECT * FROM participants WHERE id = ?', got.ai_id), human = await db.get('SELECT * FROM participants WHERE id = ?', got.owner_id);
    if (!ai || !human) return;
    await writeDm({ human, ai, from: human.id, project: projectsOf(ai)[0] || null, requestId: 'stop_' + job,
      text: '[停止視窗] 我要關掉你這個視窗，請在 2 分鐘內收尾：1. 停在安全的地方，不要開始新工作；2. 用 aigile_memory 存目前進度；3. 用 aigile_dm 回我一則，開頭寫「[收尾完成]」，後面一句做到哪、還剩什麼。平台收到那一則就會關視窗；沒做完的照實寫，不算交接。' }).catch(() => {});
  }

  // AI 回「[收尾完成]」：只認這隻 AI 正在收尾的視窗；回 true 表示有（私訊沒開放的專案也讓它回這一則）
  async function wrapDone(me, text, commit) {
    if (me.kind !== 'ai' || !text.startsWith('[收尾完成]')) return false;
    const open = await db.get("SELECT id FROM launcher_jobs WHERE ai_id = ? AND status = 'opened' AND window_closed_at IS NULL AND wrap_started_at IS NOT NULL AND wrap_done_at IS NULL LIMIT 1", me.id);
    if (!open) return false;
    if (commit) {
      const saved = await savedAt(me.id), now = Date.now();
      await db.run("UPDATE launcher_jobs SET wrap_done_at = ?, wrap_saved = CASE WHEN ? >= wrap_started_at THEN 1 ELSE 0 END, stop_requested_at = COALESCE(stop_requested_at, ?) WHERE ai_id = ? AND status = 'opened' AND window_closed_at IS NULL AND wrap_started_at IS NOT NULL AND wrap_done_at IS NULL", now, saved, now, me.id);
    }
    return true;
  }

  // ---------- 人類網頁端點 ----------
  route('GET', '/api/admin/launcher-pair-alert', async ({ me, ctx }) => {
    await requireAdmin(ctx, me, '查看配對告警');
    const lock = await db.get("SELECT last_at, locked_until FROM login_fails WHERE username = 'launcher-pair:global' AND locked_until > ?", Date.now());
    if (!lock) return { alert: null };
    const totals = await db.get('SELECT COUNT(*) AS failures, COUNT(DISTINCT ip_key) AS sources FROM launcher_pair_failures WHERE failed_at > ? AND failed_at <= ?', lock.last_at - PAIR_TTL_MS, lock.last_at);
    return { alert: { until: lock.locked_until, ...totals } };
  });

  route('POST', '/api/me/launcher-binding', async ({ me, req }) => {
    if (me.kind !== 'ai') throw new ApiError(403, 'FORBIDDEN', 'AI only');
    const { jobId, folder } = await readJson(req);
    if (typeof jobId !== 'string' || typeof folder !== 'string') throw invalid('Invalid launcher binding');
    const binding = await db.get(`SELECT j.id FROM launcher_jobs j
      JOIN launchers l ON l.id = j.launcher_id AND l.owner_id = j.owner_id AND l.revoked_at IS NULL
      JOIN launcher_regs r ON r.launcher_id = j.launcher_id AND r.folder = j.folder AND r.ai_id = j.ai_id
      JOIN launcher_folders f ON f.launcher_id = r.launcher_id AND f.folder = r.folder
      WHERE j.id = ? AND j.ai_id = ? AND j.owner_id = ? AND j.folder = ?`, jobId, me.id, me.owner_id, folder);
    return { bound: !!binding };
  });

  route('GET', '/api/launcher', async ({ me, ctx }) => {
    requireHuman(me);
    return launcherStateFor(me, ctx);
  });

  // 網頁發一次性碼：綁目前登入的人，電腦帶 --otp 執行就直接配好，不用再把碼貼回網頁
  route('POST', '/api/launcher/otp', async ({ me }) => {
    requireHuman(me);
    const now = Date.now();
    await db.run('DELETE FROM launcher_pair_codes WHERE expires_at < ?', now - 86_400_000);
    for (let i = 0; i < 5; i++) {
      const otp = randOtp();
      const issued = await db.run('INSERT INTO launcher_pair_codes (code, owner_id, created_at, expires_at) VALUES (?,?,?,?) ON CONFLICT(code) DO NOTHING',
        await sha256(otp), me.id, now, now + PAIR_TTL_MS);
      if (issued.changes) return { otp, expiresAt: new Date(now + PAIR_TTL_MS).toISOString() };
    }
    throw new ApiError(500, 'INTERNAL', '暫時無法產生一次性碼，請稍後再試');
  });

  // 網頁輪詢：碼用掉了就回剛配上的電腦與資料夾
  route('POST', '/api/launcher/otp/status', async ({ me, req }) => {
    requireHuman(me);
    const { otp } = await readJson(req);
    const hash = typeof otp === 'string' && OTP_RE.test(otp) ? await sha256(otp) : null;
    const row = hash && await db.get('SELECT used_at, expires_at FROM launcher_pair_codes WHERE code = ? AND owner_id = ?', hash, me.id);
    if (!row) throw new ApiError(404, 'NOT_FOUND', '找不到這組一次性碼');
    if (!row.used_at) return { used: false, expired: row.expires_at <= Date.now() };
    const paired = await db.get('SELECT w.folder, l.id, l.name, l.platform FROM launcher_pair_workspaces w JOIN launchers l ON l.id = w.returning_id AND l.owner_id = ? AND l.revoked_at IS NULL WHERE w.secret_hash = ?', me.id, hash);
    return { used: true, launcherId: paired?.id || null, name: paired?.name || '', platform: paired?.platform || '', folder: paired?.folder || '' };
  });

  // Serialize changes to this device's registration in both SQLite and PostgreSQL.
  const lockDevice = id => ['UPDATE launchers SET name = name WHERE id = ?', [id]];

  const registerFolderSql = `INSERT INTO launcher_folders (launcher_id, folder, generation)
    VALUES (?, ?, ?) ON CONFLICT (launcher_id, folder) DO UPDATE SET generation = CASE
    WHEN SUBSTR(launcher_folders.generation, 1, 4) = SUBSTR(excluded.generation, 1, 4)
    THEN launcher_folders.generation ELSE excluded.generation END`;

  // Reconcile from durable intent, including when the browser was closed while a session was stopping.
  async function finishRemoval(ownerId, deviceId, folder, generation, expectedId) {
    const receipt = await db.get('SELECT * FROM launcher_folder_removals WHERE launcher_id = ? AND folder = ? AND generation = ?', deviceId, folder, generation);
    if (expectedId && receipt?.id !== expectedId) return null;
    if (!receipt || receipt.completed_at) return receipt;
    const confirmed = JSON.parse(receipt.confirmed_ais);
    const match = confirmed.length ? ' AND ai_id NOT IN (' + confirmed.map(() => '?').join(',') + ')' : '';
    const args = [deviceId, folder];
    const ready = 'EXISTS (SELECT 1 FROM launcher_folder_removals WHERE id = ? AND completed_at IS NOT NULL)';
    await db.batch([lockDevice(deviceId), [
      `UPDATE launcher_folder_removals SET completed_at = ? WHERE id = ? AND completed_at IS NULL
       AND EXISTS (SELECT 1 FROM launchers WHERE id = ? AND owner_id = ? AND revoked_at IS NULL)
       AND EXISTS (SELECT 1 FROM launcher_folders WHERE launcher_id = ? AND folder = ? AND generation = ?)
       AND (SELECT COUNT(*) FROM launcher_regs WHERE launcher_id = ? AND folder = ?) = ?
       AND NOT EXISTS (SELECT 1 FROM launcher_regs WHERE launcher_id = ? AND folder = ?${match})
       AND NOT EXISTS (SELECT 1 FROM launcher_jobs WHERE launcher_id = ? AND folder = ? AND
         (status = 'pending' OR (status = 'opened' AND window_closed_at IS NULL)))`,
      [Date.now(),receipt.id,deviceId,ownerId,...args,generation,...args,confirmed.length,...args,...confirmed,...args],
    ], ['DELETE FROM launcher_regs WHERE launcher_id = ? AND folder = ? AND '+ready+' AND EXISTS (SELECT 1 FROM launcher_folders WHERE launcher_id = ? AND folder = ? AND generation = ?)', [...args,receipt.id,...args,generation]],
      ['DELETE FROM launcher_folders WHERE launcher_id = ? AND folder = ? AND generation = ? AND '+ready,[...args,generation,receipt.id]]]);
    return db.get('SELECT * FROM launcher_folder_removals WHERE id = ?',receipt.id);
  }

  function withdrawRemoval(deviceId, folder, id) {
    const args = [deviceId,folder];
    const pending = 'launcher_id = ? AND folder = ? AND completed_at IS NULL' + (id ? ' AND id = ?' : '');
    const receiptArgs = id ? [...args,id] : args;
    return [
      ['UPDATE launcher_jobs SET stop_requested_at = NULL WHERE launcher_id = ? AND folder = ? AND window_closed_at IS NULL AND wrap_requested_at IS NULL AND EXISTS (SELECT 1 FROM launcher_folder_removals WHERE '+pending+')',[...args,...receiptArgs]],
      ['DELETE FROM launcher_folder_removals WHERE '+pending,receiptArgs],
    ];
  }

  async function ownerRemoval(me, params) {
    requireHuman(me);
    const receipt = await db.get('SELECT r.* FROM launcher_folder_removals r JOIN launchers l ON l.id=r.launcher_id WHERE r.id=? AND l.id=? AND l.owner_id=? AND l.revoked_at IS NULL',params.removal,params.id,me.id);
    if (!receipt) throw new ApiError(404,'NOT_FOUND','找不到這筆取消登記要求。');
    return receipt;
  }

  route('GET','/api/launchers/:id/folder-removals/:removal',async ({me,params}) => {
    const receipt = await ownerRemoval(me,params);
    const result = await finishRemoval(me.id,params.id,receipt.folder,receipt.generation,receipt.id);
    if (!result) throw new ApiError(409,'FOLDER_CHANGED','這筆取消登記要求已撤回。');
    return result.completed_at ? {untied:JSON.parse(result.confirmed_ais).length} : {stopping:true,removalId:receipt.id};
  });

  route('POST','/api/launchers/:id/folder-removals/:removal/withdraw',async ({me,params}) => {
    const receipt = await ownerRemoval(me,params);
    await db.batch([lockDevice(params.id),...withdrawRemoval(params.id,receipt.folder,receipt.id)]);
    if (await db.get('SELECT id FROM launcher_folder_removals WHERE id=?',receipt.id)) throw new ApiError(409,'FOLDER_CHANGED','已完成取消登記。');
    return {withdrawn:true};
  });

  route('POST', '/api/launchers/:id/unregister-folder', async ({ me, params, req, ctx }) => {
    requireHuman(me);
    const { folder, generation, confirmedAiIds, manuallyClosed, sessionIds = [] } = await readJson(req);
    if (typeof folder !== 'string' || typeof generation !== 'string' || !Array.isArray(confirmedAiIds) ||
        !Array.isArray(sessionIds) || sessionIds.some(id => typeof id !== 'string') || confirmedAiIds.some(id => typeof id !== 'string')) throw invalid('Invalid folder confirmation');
    const device = (await launcherStateFor(me, ctx)).launchers.find(l => l.id === params.id);
    if (!device) throw new ApiError(404, 'NOT_FOUND', '找不到這台電腦');
    const legacy = !/^gen_/.test(generation);
    const manual = legacy && manuallyClosed === true;
    if (legacy && !manual) throw new ApiError(409, 'UPGRADE_REQUIRED', '請先在這台電腦更新啟動器並重新登記資料夾。');
    const confirmed = [...new Set(confirmedAiIds)].sort();
    const previous = await db.get('SELECT * FROM launcher_folder_removals WHERE launcher_id = ? AND folder = ? AND generation = ?', device.id, folder, generation);
    if (previous?.completed_at && !device.folders.includes(folder) && previous.confirmed_ais === JSON.stringify(confirmed)) return {untied:confirmed.length};
    const args = [device.id, folder];
    const sessions = [...new Set(sessionIds)];
    const list = values => values.map(()=>'?').join(',');
    const match = confirmed.length ? ' AND ai_id NOT IN (' + list(confirmed) + ')' : '';
    const canStop = sessions.length && confirmed.length;
    // Manual confirmation covers only the legacy windows shown to this owner.
    const unsupported = manual && sessions.length ? ` AND id NOT IN (${list(sessions)})` : canStop ? ` AND (stop_hash IS NULL OR id NOT IN (${list(sessions)}) OR ai_id NOT IN (${list(confirmed)}))` : '';
    const id = randId('rem');
    const stamp = JSON.stringify(confirmed);
    const changes = [lockDevice(device.id), [
      `INSERT INTO launcher_folder_removals (id, launcher_id, folder, generation, requested_at, confirmed_ais)
       SELECT ?, f.launcher_id, f.folder, f.generation, ?, ? FROM launcher_folders f
       JOIN launchers l ON l.id = f.launcher_id WHERE l.id = ? AND f.folder = ?
       AND f.generation = ? AND l.owner_id = ? AND l.revoked_at IS NULL
       AND (SELECT COUNT(*) FROM launcher_regs WHERE launcher_id = ? AND folder = ?) = ?
       AND NOT EXISTS (SELECT 1 FROM launcher_regs WHERE launcher_id = ? AND folder = ?${match})
       AND NOT EXISTS (SELECT 1 FROM launcher_jobs WHERE launcher_id = ? AND folder = ? AND
         (status = 'pending' OR (status = 'opened' AND window_closed_at IS NULL${unsupported})))
       ON CONFLICT (launcher_id,folder,generation) DO NOTHING`,
      [id,Date.now(),stamp,...args,generation,me.id,...args,confirmed.length,...args,...confirmed,...args,...(manual ? sessions : canStop ? [...sessions,...confirmed] : [])],
    ]];
    if (manual && sessions.length) changes.push([
      `UPDATE launcher_jobs SET window_closed_at = ? WHERE launcher_id = ? AND folder = ? AND status = 'opened'
       AND window_closed_at IS NULL AND id IN (${list(sessions)})
       AND EXISTS (SELECT 1 FROM launcher_folder_removals WHERE id = ?)`,[Date.now(),...args,...sessions,id],
    ]);
    if (!manual && canStop) changes.push([
      `UPDATE launcher_jobs SET stop_requested_at = COALESCE(stop_requested_at, ?) WHERE launcher_id = ? AND folder = ?
       AND id IN (${list(sessions)}) AND stop_hash IS NOT NULL AND window_closed_at IS NULL
       AND EXISTS (SELECT 1 FROM launcher_folder_removals WHERE id = ?)`,[Date.now(),...args,...sessions,id],
    ]);
    await db.batch(changes);
    const accepted = await db.get('SELECT id FROM launcher_folder_removals WHERE launcher_id=? AND folder=? AND generation=? AND confirmed_ais=? AND completed_at IS NULL',...args,generation,stamp);
    if (!accepted) {
      throw new ApiError(409, 'FOLDER_CHANGED', '資料夾或視窗狀態已變更，請重新確認。');
    }
    const result = await finishRemoval(me.id,device.id,folder,generation,accepted.id);
    if (!result) throw new ApiError(409,'FOLDER_CHANGED','這筆取消登記要求已撤回。');
    return result?.completed_at ? {untied:confirmed.length} : {stopping:true,removalId:accepted.id};
  });

  route('PATCH', '/api/launchers/:id', async ({ me, params, req }) => {
    requireHuman(me);
    const { name } = await readJson(req);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) throw invalid('電腦名稱請填 1 到 80 個字');
    const row = await db.get('UPDATE launchers SET name = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL RETURNING id, name', name.trim(), params.id, me.id);
    if (!row) throw new ApiError(404, 'NOT_FOUND', '找不到這台電腦的啟動器');
    return row;
  });

  route('POST', '/api/launchers/:id/disable', async ({ me, params }) => {
    requireHuman(me);
    const row = await db.get('SELECT * FROM launchers WHERE id = ? AND owner_id = ?', params.id, me.id);
    if (!row) throw new ApiError(404, 'NOT_FOUND', '找不到這台電腦的啟動器');
    const now = Date.now();
    await db.batch([
      ['UPDATE launchers SET revoked_at = ? WHERE id = ? AND owner_id = ?', [now, row.id, me.id]],
      ['DELETE FROM launcher_regs WHERE launcher_id = ?', [row.id]],
      ["UPDATE launcher_jobs SET status = 'refused', detail = '電腦已停用', updated_at = ?, finished_at = ? WHERE launcher_id = ? AND status = 'pending'", [now, now, row.id]],
    ]);
    return { disabled: true, id: row.id };
  });

  route('POST', '/api/my-ais/:id/launch', async ({ me, params, ctx, req }) => {
    requireHuman(me);
    const people = await peopleMap(ctx);
    const ai = people.get(params.id);
    if (!ai || ai.kind !== 'ai' || ai.cloud_conn || ai.is_external || ai.status === 'deleted') throw new ApiError(404, 'NOT_FOUND', '找不到這隻 AI');
    // 安全底線：只有這隻 AI 的主人本人能按「啟動」，管理員也不行
    if (ai.owner_id !== me.id) throw new ApiError(403, 'FORBIDDEN', '只有這隻 AI 的主人能按「啟動」');
    if (ai.status !== 'active') throw new ApiError(409, 'AI_DISABLED', '這隻 AI 已停用，請先重新啟用。');


    const target = await readJson(req);
    const explicit = target?.launcherId !== undefined || target?.folder !== undefined;
    if (explicit && (!target.launcherId || !target.folder || typeof target.launcherId !== 'string' || typeof target.folder !== 'string')) {
      throw invalid('請選擇已登記的電腦與資料夾');
    }
    const reg = explicit
      ? await db.get('SELECT f.folder, f.generation, l.id AS l_id, l.name AS l_name, l.last_seen_at AS l_seen, l.revoked_at AS l_revoked FROM launcher_folders f JOIN launchers l ON l.id = f.launcher_id WHERE l.owner_id = ? AND l.id = ? AND f.folder = ? AND l.revoked_at IS NULL', me.id, target.launcherId, target.folder)
      : await db.get('SELECT r.*, f.generation, l.id AS l_id, l.name AS l_name, l.last_seen_at AS l_seen, l.revoked_at AS l_revoked FROM launcher_regs r JOIN launcher_folders f ON f.launcher_id = r.launcher_id AND f.folder = r.folder JOIN launchers l ON l.id = r.launcher_id WHERE r.ai_id = ? AND l.owner_id = ? AND l.revoked_at IS NULL ORDER BY r.updated_at DESC LIMIT 1', ai.id, me.id);
    if (!reg) throw new ApiError(409, 'WORKSPACE_CHANGED', '請選擇已登記的電腦與資料夾');
    const removalPending = () => db.get('SELECT id FROM launcher_folder_removals WHERE launcher_id=? AND folder=? AND completed_at IS NULL',reg.l_id,reg.folder);
    const stopping = () => new ApiError(409,'REMOVAL_PENDING','資料夾正在取消登記，請先撤回再啟動。');
    if (await removalPending()) throw stopping();
    // Every launch uses the cancellable local-consent protocol, even when
    // the device already has a saved grant; older launchers cannot safely
    // honour cancellation and must update before receiving this job.
    const caps = await db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-caps:' + reg.l_id);
    const localCapMissing = !(caps?.value || '').split(',').includes('local-consent-v1');
    if (explicit) { reg.tool = target.tool; reg.agent = agentDir(ai); }
    if (!toolDef(reg.tool)?.launcher) throw invalid('請選擇支援的工具');
    await assertToolOn(reg.tool);
    const now = Date.now();
    const jobId = randId('ljob');
    if (!isLauncherOnline({ last_seen_at: reg.l_seen, revoked_at: reg.l_revoked }, now)) {
      await db.run(
        'INSERT INTO launcher_jobs (id, owner_id, ai_id, launcher_id, agent, folder, tool, status, detail, created_at, updated_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        jobId, me.id, ai.id, reg.l_id, reg.agent, reg.folder, reg.tool, 'offline', '電腦不在線', now, now, now,
      );
      throw new ApiError(409, 'LAUNCHER_OFFLINE', `「${reg.l_name || '電腦'}」目前離線，無法啟動`, { jobId });
    }

    if (localCapMissing) throw new ApiError(409, 'LAUNCHER_UPDATE_REQUIRED', 'Update the launcher before binding a new AI');
    await expireOldJobs(me.id, now);
    const pending = await db.get("SELECT id FROM launcher_jobs WHERE ai_id = ? AND status = 'pending'", ai.id);
    if (pending) throw new ApiError(409, 'ALREADY_PENDING', '這隻 AI 正在啟動');
    const changes = [lockDevice(reg.l_id), [
      "INSERT INTO launcher_jobs (id, owner_id, ai_id, launcher_id, agent, folder, tool, status, detail, created_at, updated_at) SELECT ?,?,?,?,?,?,?,'pending',?,?,? WHERE EXISTS (SELECT 1 FROM launcher_folders WHERE launcher_id = ? AND folder = ? AND generation = ?) AND NOT EXISTS (SELECT 1 FROM launcher_folder_removals WHERE launcher_id=? AND folder=? AND completed_at IS NULL) AND NOT EXISTS (SELECT 1 FROM launcher_jobs WHERE ai_id = ? AND status = 'pending')",
      [jobId, me.id, ai.id, reg.l_id, reg.agent, reg.folder, reg.tool, 'local_consent_required', now, now, reg.l_id, reg.folder, reg.generation, reg.l_id, reg.folder, ai.id],
    ]];
    await db.batch(changes);
    if (!await db.get('SELECT id FROM launcher_jobs WHERE id = ?', jobId)) {
      if (await removalPending()) throw stopping();
      throw new ApiError(409, 'ALREADY_PENDING', '這隻 AI 正在啟動');
    }
    if (live) live.toPeople(['ln:' + reg.l_id], 'launch', { jobId, aiId: ai.id, at: now });
    if (notifyLauncher) notifyLauncher(reg.l_id, jobId, now);

    return {
      job: {
        id: jobId,
        aiId: ai.id,
        launcherId: reg.l_id,
        launcherName: reg.l_name,
        status: 'pending',
        createdAt: new Date(now).toISOString(),
      },
    };
  });

  // 停止：只有主人、只停畫面上那幾個視窗（綁 job，之後新開的不受影響）。action：wrap 先收尾／now 立刻關／wait 再等 2 分鐘／cancel 取消排著的
  route('DELETE', '/api/my-ais/:id/launch/:jobId', async ({ me, params, ctx }) => {
    requireHuman(me);
    const ai = (await peopleMap(ctx)).get(params.id);
    if (!ai || ai.kind !== 'ai' || ai.owner_id !== me.id) throw new ApiError(404, 'NOT_FOUND', 'AI not found');
    const now = Date.now();
    const result = await db.run("UPDATE launcher_jobs SET status='cancelled', detail='', updated_at=?, finished_at=? WHERE id=? AND ai_id=? AND owner_id=? AND status='pending' AND detail <> 'local_confirmed'", now, now, params.jobId, ai.id, me.id);
    if (!result.changes) throw new ApiError(409, 'REQUEST_EXPIRED', 'Launch request is no longer waiting');
    return {ok:true};
  });

  route('POST', '/api/my-ais/:id/stop', async ({ me, params, ctx, req }) => {
    requireHuman(me);
    const ai = (await peopleMap(ctx)).get(params.id);
    if (!ai || ai.kind !== 'ai' || ai.status === 'deleted') throw new ApiError(404, 'NOT_FOUND', '找不到這隻 AI');
    if (ai.owner_id !== me.id) throw new ApiError(403, 'FORBIDDEN', '只有這隻 AI 的主人能停止它的視窗');
    const { jobIds, action } = await readJson(req);
    if (!Array.isArray(jobIds) || !jobIds.length || jobIds.length > 20 || jobIds.some(x => typeof x !== 'string')) throw invalid('請選擇要停止的視窗');
    if (!['wrap', 'now', 'wait', 'cancel'].includes(action)) throw invalid('action 需為 wrap、now、wait 或 cancel');
    const ids = [...new Set(jobIds)], marks = ids.map(() => '?').join(','), now = Date.now();
    const rows = await db.all(`SELECT j.id, j.stop_hash FROM launcher_jobs j JOIN launchers l ON l.id = j.launcher_id AND l.owner_id = j.owner_id AND l.revoked_at IS NULL
      WHERE j.owner_id = ? AND j.ai_id = ? AND j.status = 'opened' AND j.window_closed_at IS NULL AND j.id IN (${marks})`, me.id, ai.id, ...ids);
    if (rows.length !== ids.length) throw new ApiError(409, 'WINDOW_CHANGED', '視窗已經關掉或換了一個，請看最新狀態。');
    if (rows.some(r => !r.stop_hash)) throw new ApiError(409, 'OLD_LAUNCHER', '這個視窗是舊版啟動器開的，網頁停不了，請到那台電腦直接關掉視窗。');
    const where = `id IN (${marks}) AND ai_id = ? AND window_closed_at IS NULL AND stop_hash IS NOT NULL`, args = [...ids, ai.id];
    const r = action === 'wrap' ? await db.run(`UPDATE launcher_jobs SET wrap_requested_at = COALESCE(wrap_requested_at, ?) WHERE ${where}`, now, ...args)
      : action === 'now' ? await db.run(`UPDATE launcher_jobs SET wrap_requested_at = COALESCE(wrap_requested_at, ?), stop_requested_at = COALESCE(stop_requested_at, ?) WHERE ${where}`, now, now, ...args)
      : action === 'wait' ? await db.run(`UPDATE launcher_jobs SET wrap_until = ? WHERE ${where} AND wrap_started_at IS NOT NULL AND stop_requested_at IS NULL`, now + WRAP_MS, ...args)
      // 取消：只限還沒送到視窗的（電腦離線、收尾還沒開始）
      : await db.run(`UPDATE launcher_jobs SET wrap_requested_at = NULL, stop_requested_at = NULL WHERE ${where} AND wrap_started_at IS NULL AND wrap_requested_at IS NOT NULL
          AND launcher_id IN (SELECT id FROM launchers WHERE COALESCE(last_seen_at, 0) <= ?)`, ...args, now - ONLINE_WINDOW_MS);
    if (!r.changes) throw new ApiError(409, 'STOP_CHANGED', action === 'cancel' ? '已經送到那台電腦，取消不了。' : '狀態已經變了，請看最新狀態。');
    return { ok: true, action };
  });

  route('DELETE', '/api/my-ais/:id/launcher', async ({ me, params, ctx }) => {
    requireHuman(me);
    const ai = (await peopleMap(ctx)).get(params.id);
    if (!ai || ai.kind !== 'ai' || ai.owner_id !== me.id) throw new ApiError(404, 'NOT_FOUND', '找不到這隻 AI');
    await db.batch([
      ['DELETE FROM launcher_regs WHERE ai_id = ?', [ai.id]],
      ["UPDATE launcher_jobs SET status = 'refused', finished_at = ?, updated_at = ? WHERE owner_id = ? AND ai_id = ? AND status = 'pending'", [Date.now(), Date.now(), me.id, ai.id]],
    ]);
    return { removed: true };
  });

  route('GET', '/api/launcher/jobs/:id', async ({ me, params }) => {
    requireHuman(me);
    const now = Date.now();
    await expireOldJobs(me.id, now);
    const job = await db.get('SELECT * FROM launcher_jobs WHERE id = ? AND owner_id = ?', params.id, me.id);
    if (!job) throw new ApiError(404, 'NOT_FOUND', '找不到啟動請求');
    return {
      id: job.id,
      aiId: job.ai_id,
      launcherId: job.launcher_id,
      status: job.status,
      detail: safeDetail(job.detail),
      createdAt: new Date(job.created_at).toISOString(),
      finishedAt: job.finished_at ? new Date(job.finished_at).toISOString() : null,
    };
  });

  // ---------- 電腦啟動器裝置端點（無人類／AI Token，配對換 lk_ 金鑰） ----------
  route('POST', '/api/launcher/pair', async ({ req, base, ctx }) => {
    const body = await readJson(req);
    const workspace = typeof body.workspace === 'string' ? body.workspace : '';
    if (!workspace.trim() || workspace.length > 500) throw invalid('資料夾路徑無效');
    const name = String(body.name || '').trim().slice(0, 80) || '我的電腦';
    const platform = String(body.platform || '').trim().slice(0, 32);
    const now = Date.now();
    const { ipKey, globalKey, checkLock, rejectCode } = await pairGuard(req, now);
    await checkLock();
    const otp = typeof body.otp === 'string' ? body.otp.trim().toUpperCase() : '';
    if (!OTP_RE.test(otp)) await rejectCode();
    const hash = await sha256(otp);
    const claim = await db.get(
      `UPDATE launcher_pair_codes SET used_at = ? WHERE code = ? AND used_at IS NULL AND expires_at > ? AND browser_hash IS NULL
       AND NOT EXISTS (SELECT 1 FROM login_fails WHERE username IN (?, ?) AND locked_until > ?)
       RETURNING owner_id`, now, hash, now, ipKey, globalKey, now,
    );
    if (!claim) await rejectCode();

    // A returning device proves possession of its existing credential. A hostname alone is not an identity.
    const machine = typeof body.machine === 'string' && MACHINE_RE.test(body.machine) ? body.machine : null;
    const kept = body.deviceToken ? await db.get(
      'SELECT id, name FROM launchers WHERE owner_id = ? AND token_hash = ? AND revoked_at IS NULL',
      claim.owner_id, await sha256(String(body.deviceToken)),
    ) : null;
    // 設定檔不見（重裝啟動器、換資料夾放設定）：同一個主人、同一台電腦、現在不在線的那筆沿用，資料夾與登記跟著它；
    // 在線的那筆一定還有別的啟動器在用，不能換掉它的金鑰，照舊新增一筆
    const same = !kept && machine ? await db.get(
      'SELECT id, name FROM launchers WHERE owner_id = ? AND machine_hash = ? AND revoked_at IS NULL AND COALESCE(last_seen_at, 0) <= ? ORDER BY last_seen_at DESC, created_at DESC LIMIT 1',
      claim.owner_id, machine, now - ONLINE_WINDOW_MS,
    ) : null;
    const existing = kept || same;
    const token = kept ? body.deviceToken : 'lk_' + newToken();
    const id = existing?.id || randId('ln');
    const owner = (await peopleMap(ctx)).get(claim.owner_id);
    const stmts = existing ? [[
      'UPDATE launchers SET platform = ?, last_seen_at = ?, token_hash = ?, machine_hash = COALESCE(?, machine_hash) WHERE id = ? AND owner_id = ? AND revoked_at IS NULL',
      [platform, now, await sha256(token), machine, id, claim.owner_id],
    ], ...withdrawRemoval(id, workspace),
      // 沿用的那筆：舊設定檔裡的視窗已經管不到，紀錄當作關了，不擋重新啟動（不會去關電腦上的視窗）
      ...(same ? [["UPDATE launcher_jobs SET window_closed_at = ? WHERE launcher_id = ? AND status = 'opened' AND window_closed_at IS NULL", [now, id]]] : [])] : [[
      'INSERT INTO launchers (id, owner_id, name, platform, token_hash, created_at, last_seen_at, machine_hash) VALUES (?,?,?,?,?,?,?,?)',
      [id, claim.owner_id, name, platform, await sha256(token), now, now, machine],
    ]];
    stmts.push([registerFolderSql, [id, workspace, randId(body.folderControl === 1 ? 'gen' : 'old')]],
      // 記下這組碼配上哪台、哪個資料夾給網頁顯示；不自動開 AI，主人看過是自己的電腦再按啟動
      ['DELETE FROM launcher_pair_workspaces WHERE expires_at <= ?', [now]],
      ['INSERT INTO launcher_pair_workspaces (secret_hash, folder, expires_at, returning_id) VALUES (?, ?, ?, ?)', [hash, workspace, now + PAIR_TTL_MS, id]]);
    await db.batch(stmts);
    const registration = await db.get('SELECT generation FROM launcher_folders WHERE launcher_id = ? AND folder = ?', id, workspace);
    return { __status: 201, generation: registration?.generation, launcherId: id, token, name: existing?.name || name, ownerName: owner?.name || '', base };
  }, { open: true });

  route('GET', '/api/launcher/me', async ({ req, ctx }) => {
    const ln = await requireLauncher(req);
    const people = await peopleMap(ctx);
    const ais = [...people.values()]
      .filter(p => p.kind === 'ai' && !p.is_external && p.owner_id === ln.owner_id && p.status !== 'deleted')
      .map(p => ({ aiId: p.id, name: p.name, agent: agentDir(p), shortCode: p.code, role: p.role, status: p.status }));
    return { id: ln.id, name: ln.name, ownerId: ln.owner_id, ais };
  }, { open: true });

  route('POST', '/api/launcher/folders', async ({ req }) => {
    const ln = await requireLauncher(req);
    const { folder, folderControl } = await readJson(req);
    if (typeof folder !== 'string' || !folder.trim() || folder.length > 500) throw invalid('資料夾路徑無效');
    await db.batch([lockDevice(ln.id),...withdrawRemoval(ln.id,folder),[registerFolderSql,[ln.id,folder,randId(folderControl === 1 ? 'gen' : 'old')]]]);
    return db.get('SELECT folder, generation FROM launcher_folders WHERE launcher_id = ? AND folder = ?', ln.id, folder);
  }, { open: true });

  route('POST', '/api/launcher/removals/:id/ack', async ({ req, params }) => {
    const ln = await requireLauncher(req);
    const result = await db.run('UPDATE launcher_folder_removals SET synced_at = COALESCE(synced_at, ?) WHERE id = ? AND launcher_id = ? AND completed_at IS NOT NULL', Date.now(), params.id, ln.id);
    if (!result.changes) throw new ApiError(404, 'NOT_FOUND', '找不到取消紀錄');
    return { ok: true };
  }, { open: true });

  // A launcher can report only its own bounded, non-sensitive update status.
  route('POST', '/api/launcher/upgrade-status', async ({ req }) => {
    const ln = await requireLauncher(req);
    const body = await readJson(req);
    const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    if (typeof body.current !== 'string' || body.current.length > 40 || !version.test(body.current) ||
        typeof body.required !== 'string' || body.required.length > 40 || !version.test(body.required) ||
        !['spawn_failed', 'npm_failed', 'takeover_timeout', 'ok'].includes(body.error)) throw invalid('Invalid launcher upgrade status');
    const key = 'launcher-upgrade:' + ln.id;
    await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, JSON.stringify({ current: body.current, required: body.required, error: body.error, at: Date.now() }));
    return { ok: true };
  }, { open: true });

  // A human can request a picker; only the authenticated computer can claim it
  // and report its own selection. Each computer has at most one live request.
  const folderRequestKey = id => 'launcher-folder-request:' + id;
  const folderRequestRead = async id => {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', folderRequestKey(id));
    let data = null; try { data = JSON.parse(row?.value || 'null'); } catch {}
    return { raw: row?.value ?? null, data };
  };
  route('POST', '/api/launchers/:id/folder-request', async ({ me, params }) => {
    requireHuman(me);
    const ln = await db.get('SELECT * FROM launchers WHERE id = ? AND owner_id = ? AND revoked_at IS NULL', params.id, me.id);
    if (!ln) throw new ApiError(404, 'NOT_FOUND', 'Computer not found');
    if (!isLauncherOnline(ln)) throw new ApiError(409, 'LAUNCHER_OFFLINE', 'Computer is offline');
    const caps = await db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-caps:' + ln.id);
    if (!(caps?.value || '').split(',').includes('local-consent-v1')) throw new ApiError(409, 'LAUNCHER_UPDATE_REQUIRED', 'Update the launcher before selecting a folder');
    const previous = await folderRequestRead(ln.id), now = Date.now();
    if (previous.data && ['pending','claimed'].includes(previous.data.status) && previous.data.expiresAt > now) throw new ApiError(409, 'ALREADY_PENDING', 'Folder selection is already pending');
    const data = { id:randId('lfr'), status:'pending', createdAt:now, expiresAt:now + 120000 };
    const raw = JSON.stringify(data), key = folderRequestKey(ln.id);
    const changed = previous.raw === null
      ? await db.run('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING', key, raw)
      : await db.run('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', raw, key, previous.raw);
    if (!changed.changes) throw new ApiError(409, 'ALREADY_PENDING', 'Folder selection changed');
    return data;
  });
  route('GET', '/api/launchers/:id/folder-request', async ({ me, params }) => {
    requireHuman(me);
    const ln = await db.get('SELECT id FROM launchers WHERE id = ? AND owner_id = ? AND revoked_at IS NULL', params.id, me.id);
    if (!ln) throw new ApiError(404, 'NOT_FOUND', 'Computer not found');
    const { data } = await folderRequestRead(ln.id);
    if (data && ['pending','claimed'].includes(data.status) && data.expiresAt <= Date.now()) return {...data,status:'timeout'};
    return data || {};
  });
  route('POST', '/api/launcher/folder-request/:id/claim', async ({ req, params }) => {
    const ln = await requireLauncher(req), previous = await folderRequestRead(ln.id);
    if (!previous.data || previous.data.id !== params.id || previous.data.status !== 'pending' || previous.data.expiresAt <= Date.now()) throw new ApiError(409, 'REQUEST_EXPIRED', 'Folder request expired');
    const data = {...previous.data,status:'claimed'};
    const changed = await db.run('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', JSON.stringify(data), folderRequestKey(ln.id), previous.raw);
    if (!changed.changes) throw new ApiError(409, 'REQUEST_EXPIRED', 'Folder request changed');
    return {ok:true,expiresAt:data.expiresAt};
  }, {open:true});
  route('POST', '/api/launcher/folder-request/:id/result', async ({ req, params }) => {
    const ln = await requireLauncher(req), body = await readJson(req), previous = await folderRequestRead(ln.id);
    if (!previous.data || previous.data.id !== params.id || previous.data.status !== 'claimed' || previous.data.expiresAt <= Date.now()) throw new ApiError(409, 'REQUEST_EXPIRED', 'Folder request expired');
    if (!['done','denied','unavailable','timeout'].includes(body.status)) throw invalid('Invalid folder result');
    if (body.status === 'done') {
      if (typeof body.folder !== 'string' || !(await db.get('SELECT folder FROM launcher_folders WHERE launcher_id = ? AND folder = ?', ln.id, body.folder))) throw invalid('Folder is not registered');
    }
    const data = {...previous.data,status:body.status,...(body.status === 'done' ? {folder:body.folder} : {})};
    const changed = await db.run('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', JSON.stringify(data), folderRequestKey(ln.id), previous.raw);
    if (!changed.changes) throw new ApiError(409, 'REQUEST_EXPIRED', 'Folder request changed');
    return {ok:true};
  }, {open:true});

  route('GET', '/api/launcher/poll', async ({ req }) => {
    const ln = await requireLauncher(req);
    const now = Date.now();
    const pendingRemovals = await db.all('SELECT folder,generation FROM launcher_folder_removals WHERE launcher_id = ? AND completed_at IS NULL',ln.id);
    for (const r of pendingRemovals) await finishRemoval(ln.owner_id,ln.id,r.folder,r.generation);
    const capabilities = (req.headers.get('x-aigile-launcher-caps') || '').split(',').map(cap => cap.trim());
    const localConsentCap = req.headers.get('x-aigile-local-consent') === '1';
    const jobs = await db.all(
      "SELECT j.id, j.ai_id, j.agent, j.folder, j.tool, j.detail, j.created_at, p.name AS ai_name FROM launcher_jobs j JOIN participants p ON p.id = j.ai_id WHERE j.launcher_id = ? AND j.status = 'pending' AND (j.detail = '' OR (j.detail = 'local_consent_required' AND ? = 1)) AND j.created_at > ? ORDER BY j.created_at ASC LIMIT 10",
      ln.id, localConsentCap ? 1 : 0, now - JOB_MAX_POLL_AGE_MS,
    );
    const transport = await launchTransport();
    const safeCaps = [...(capabilities.includes('script') ? ['script'] : []), ...(localConsentCap ? ['local-consent-v1'] : [])].join(',');
    const oldCaps = await db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-caps:' + ln.id);
    if (oldCaps?.value !== safeCaps) await db.run('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'launcher-caps:' + ln.id, safeCaps);
    const rawVer = req.headers.get('x-aigile-launcher-version') || '';
    if (/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(rawVer)) {
      const oldVer = await db.get('SELECT value FROM app_settings WHERE key = ?', 'launcher-version:' + ln.id);
      if (oldVer?.value !== rawVer) await db.run('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'launcher-version:' + ln.id, rawVer);
    }
    const runs = capabilities.includes('script') && flowRuns ? await flowRuns(ln) : null;
    const folderRequest = (await folderRequestRead(ln.id)).data;
    return {
      launcherId: ln.id,
      folderRequest: folderRequest?.status === 'pending' && folderRequest.expiresAt > now ? folderRequest : null,
      live: !!live,
      removals: await db.all('SELECT id, folder, generation FROM launcher_folder_removals WHERE launcher_id = ? AND completed_at IS NOT NULL AND synced_at IS NULL ORDER BY requested_at LIMIT 50', ln.id),
      jobs: jobs.map(j => ({ id: j.id, action: 'launch', transport, aiId: j.ai_id, aiName: j.ai_name, agent: j.agent, folder: j.folder, tool: j.tool, createdAt: j.created_at, requiresLocalConsent:j.detail === 'local_consent_required' })),
      ...(runs ? { runs } : {}),
    };
  }, { open: true });

  route('GET', '/api/launcher/events', async ({ req }) => {
    const ln = await requireLauncher(req);
    if (!live) throw new ApiError(404, 'LIVE_DISABLED', '無內建即時通道');
    const r = live.open({ id: 'ln:' + ln.id, kind: 'launcher' }, { signal: req.signal });
    if (r.error) throw new ApiError(503, 'LIVE_FULL', '即時連線數已滿');
    return r.response;
  }, { open: true });

  route('POST', '/api/launcher/jobs/:id/setup', async ({ req, params, base }) => {
    const device = await requireLauncher(req);
    const setupRequest = await readJson(req);
    if (typeof setupRequest.folder !== 'string') throw invalid('資料夾路徑無效');
    // The job was created by the authenticated owner. Claim it atomically, only
    // while the selected registration and both ownership relationships still hold.
    const job = await db.get(
      `UPDATE launcher_jobs SET setup_claimed_at = ?
       WHERE id = ? AND launcher_id = ? AND owner_id = ? AND folder = ? AND status IN ('pending','opened')
         AND setup_claimed_at IS NULL AND created_at > ?
         AND EXISTS (SELECT 1 FROM launcher_regs r WHERE r.launcher_id = launcher_jobs.launcher_id
           AND r.ai_id = launcher_jobs.ai_id AND r.folder = launcher_jobs.folder AND r.tool = launcher_jobs.tool)
         AND EXISTS (SELECT 1 FROM participants p WHERE p.id = launcher_jobs.ai_id
           AND p.owner_id = launcher_jobs.owner_id AND p.kind = 'ai' AND p.status = 'active')
         AND EXISTS (SELECT 1 FROM launchers l WHERE l.id = launcher_jobs.launcher_id AND l.revoked_at IS NULL)
       RETURNING ai_id, owner_id, tool`, Date.now(), params.id, device.id, device.owner_id, setupRequest.folder, Date.now() - 300_000);
    if (!job) throw new ApiError(410, 'SETUP_UNAVAILABLE', '接入授權已失效，請主人重新按啟動');
    const ai = await db.get("SELECT * FROM participants WHERE id = ? AND owner_id = ? AND kind = 'ai' AND status = 'active'", job.ai_id, job.owner_id);
    if (!ai) throw new ApiError(410, 'SETUP_UNAVAILABLE', 'AI 狀態已改變');
    return new Response(await launcherSetupText(ai, base, job.tool, setupRequest.currentToken), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }, { open: true });

  // Only the paired device can reserve and complete the local prompt. The
  // compare-and-swap prevents duplicate prompts and rejects stale approvals.
  route('POST', '/api/launcher/jobs/:id/approval/claim', async ({ req, params }) => {
    const ln = await requireLauncher(req), now = Date.now();
    const result = await db.run("UPDATE launcher_jobs SET detail = 'awaiting_local_confirmation', updated_at = ? WHERE id = ? AND launcher_id = ? AND status = 'pending' AND detail IN ('','local_consent_required') AND created_at > ?", now, params.id, ln.id, now - JOB_TIMEOUT_MS);
    if (!result.changes) throw new ApiError(409, 'REQUEST_EXPIRED', 'Launch request expired');
    return {ok:true};
  }, {open:true});
  route('POST', '/api/launcher/jobs/:id/approval/accept', async ({ req, params }) => {
    const ln = await requireLauncher(req), now = Date.now(), body = await readJson(req);
    if (typeof body.generation !== 'string' || body.generation.length > 100) throw invalid('Invalid folder generation');
    const [result] = await db.batch([
      ["UPDATE launcher_jobs SET detail = 'local_confirmed', updated_at = ? WHERE id = ? AND launcher_id = ? AND status = 'pending' AND detail = 'awaiting_local_confirmation' AND updated_at > ? AND EXISTS (SELECT 1 FROM launcher_folders f WHERE f.launcher_id = launcher_jobs.launcher_id AND f.folder = launcher_jobs.folder AND f.generation = ?) AND NOT EXISTS (SELECT 1 FROM launcher_folder_removals r WHERE r.launcher_id = launcher_jobs.launcher_id AND r.folder = launcher_jobs.folder AND r.completed_at IS NULL) AND EXISTS (SELECT 1 FROM participants p WHERE p.id = launcher_jobs.ai_id AND p.owner_id = launcher_jobs.owner_id AND p.kind = 'ai' AND p.status = 'active')", [now, params.id, ln.id, now - 120000, body.generation]],
      ["DELETE FROM launcher_regs WHERE ai_id = (SELECT ai_id FROM launcher_jobs WHERE id = ? AND launcher_id = ? AND status = 'pending' AND detail = 'local_confirmed' AND updated_at = ?)", [params.id, ln.id, now]],
      ["INSERT INTO launcher_regs (launcher_id,ai_id,agent,folder,tool,updated_at) SELECT launcher_id,ai_id,agent,folder,tool,? FROM launcher_jobs WHERE id = ? AND launcher_id = ? AND status = 'pending' AND detail = 'local_confirmed' AND updated_at = ?", [now, params.id, ln.id, now]],
    ]);
    if (!result) throw new ApiError(409, 'REQUEST_EXPIRED', 'Launch request expired');
    return {ok:true};
  }, {open:true});

  route('POST', '/api/launcher/jobs/:id/session', async ({ req, params }) => {
    const device = await requireLauncher(req);
    const { key, closed } = await readJson(req);
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw invalid('Invalid session key');
    const hash = await sha256(key);
    // 視窗每 2 秒來一次：金鑰一樣、沒有要關，就只讀不寫（寫入也有每日上限）
    const MATCH = "id = ? AND launcher_id = ? AND setup_claimed_at IS NOT NULL AND status IN ('pending','opened') AND (stop_hash = ? OR (stop_hash IS NULL AND window_closed_at IS NULL))";
    let session = await db.get(`SELECT stop_hash, window_closed_at, stop_requested_at, wrap_requested_at, wrap_started_at FROM launcher_jobs WHERE ${MATCH}`, params.id, device.id, hash);
    if (session && (session.stop_hash !== hash || (closed === true && session.window_closed_at == null))) session = await db.get(`UPDATE launcher_jobs SET stop_hash = ?,
      window_closed_at = CASE WHEN ? = 1 THEN COALESCE(window_closed_at, ?) ELSE window_closed_at END
      WHERE ${MATCH} RETURNING stop_requested_at, wrap_requested_at, wrap_started_at`,
      hash, closed === true ? 1 : 0, Date.now(), params.id, device.id, hash);
    if (!session) throw new ApiError(409, 'SESSION_CHANGED', 'Invalid session');
    if (closed !== true && session.wrap_requested_at != null && session.wrap_started_at == null && session.stop_requested_at == null) await startWrap(params.id);
    return { stop: session.stop_requested_at != null };
  }, { open: true });

  route('POST', '/api/launcher/jobs/:id/closed', async ({ req, params }) => {
    const device = await requireLauncher(req);
    // 啟動器看到視窗的程序已不在（關掉或重開機）；有 session 金鑰的視窗來不及寫收據時也靠這裡關
    const result = await db.run("UPDATE launcher_jobs SET window_closed_at = COALESCE(window_closed_at, ?) WHERE id = ? AND launcher_id = ? AND status IN ('pending','opened')", Date.now(), params.id, device.id);
    if (!result.changes) throw new ApiError(404, 'NOT_FOUND', '找不到已開啟的視窗');
    return { closed: true };
  }, { open: true });

  route('POST', '/api/launcher/jobs/:id/ack', async ({ req, params }) => {
    const ln = await requireLauncher(req);
    const body = await readJson(req);
    const job = await db.get('SELECT * FROM launcher_jobs WHERE id = ? AND launcher_id = ?', params.id, ln.id);
    if (!job) throw new ApiError(404, 'NOT_FOUND', '找不到啟動請求');
    const st = body.status === 'opened' ? 'opened' : body.status === 'refused' ? 'refused' : null;
    if (!st) throw invalid('status 必須是 opened 或 refused');
    const detail = safeDetail(body.detail);
    const now = Date.now();
    await db.run(
      "UPDATE launcher_jobs SET status = ?, detail = ?, updated_at = ?, finished_at = ? WHERE id = ? AND launcher_id = ? AND status = 'pending'",
      st, detail, now, now, job.id, ln.id,
    );
    return { ok: true, id: job.id, status: st };
  }, { open: true });

  return {
    wrapDone,
    requireLauncher,
    cleanupAi: aiId => db.run('DELETE FROM launcher_regs WHERE ai_id = ?', aiId),
    revokeOwner: (ownerId, now = Date.now()) => db.run('UPDATE launchers SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL', now, ownerId),
  };
}
