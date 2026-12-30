#!/usr/bin/env node
// Aigile-Switch Doctor / Status（唯讀診斷工具）：不呼叫模型、不重發 Token、不結束程序、不修改設定。
// 輸出本機可讀摘要或脫敏 JSON（--json），絕不印出 Token、App Server capability key、URL 秘密查詢參數或訊息／程式碼內文。
//
// 用法：
//   node .aigile/watcher/aigile-doctor.mjs [--agent <代號> | --all] [--dir <工作資料夾>] [--json] [--probe-live] [--offline] [--stall-after <秒>]
// --stall-after：前景忙碌且需處理的工作等超過這個秒數（預設 300）就提醒回合可能卡住。
//
// 注意：預設會做唯讀 HTTP GET（/api/health、/api/me、/api/notifications/count?wake=1、/api/notifications、/api/me/watcher-env），
// 平台側可能更新 last_seen_at（但不會更新 watcher 的 standby_at，也不會觸發喚醒）；加 --offline 完全不打網路。
// --probe-live 為選用：額外開一條短暫的 GET /api/live 連線驗證 hello 事件，測完立刻關閉。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, def = '') => {
  const i = args.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return def;
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1] ?? def;
};
const JSON_OUT = args.includes('--json');
const OFFLINE = args.includes('--offline');
const PROBE_LIVE = args.includes('--probe-live');
const ALL = args.includes('--all');
const STALL_AFTER_SEC = Math.max(1, Number(opt('stall-after', '300')) || 300);
const REQ_AGENT = opt('agent', process.env.AIGILE_AGENT || '');
const WORK_DIR = path.resolve(opt('dir', process.cwd()));
const CODE_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)?$/;

const sha256File = p => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; }
};
const readText = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const pidAlive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const parseEnv = text => {
  const m = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const hit = /^\s*([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (hit) m.set(hit[1], hit[2].trim());
  }
  return m;
};
const redactSecrets = (input, extraSecrets = []) => {
  let s = String(input ?? '');
  for (const sec of extraSecrets) {
    if (sec && sec.length >= 6) s = s.split(sec).join('[REDACTED]');
  }
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  s = s.replace(/([?&](?:token|apikey|key|secret|setup|auth|password)=)[^&\s"'`]+/gi, '$1[REDACTED]');
  s = s.replace(/\b(AIGILE_TOKEN(?:_[A-Za-z0-9_]+)?|AIGILE_UI_AUTH)=([^\s"'`]+)/g, '$1=[REDACTED]');
  return s;
};
const safeUrlOrigin = raw => {
  try { const u = new URL(raw); return `${u.protocol}//${u.host}`; } catch { return null; }
};

function discoverAgents(root) {
  const aigileDir = path.join(root, '.aigile');
  try {
    return fs.readdirSync(aigileDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && CODE_RE.test(d.name) && (
        fs.existsSync(path.join(aigileDir, d.name, '.token')) ||
        fs.existsSync(path.join(aigileDir, d.name, 'watcher.env'))
      ))
      .map(d => d.name)
      .sort();
  } catch { return []; }
}

function getCodexVersion() {
  const bin = process.env.AIGILE_CODEX_BIN || process.env.CODEX_BIN || 'codex';
  const binIsPath = fs.existsSync(bin);
  try {
    const r = /\.m?js$/i.test(bin) && binIsPath
      ? spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      : process.platform === 'win32' || (!binIsPath && /\s/.test(bin))
        ? spawnSync(`${binIsPath ? `"${bin}"` : bin} --version`, { shell: true, encoding: 'utf8', timeout: 5000, windowsHide: true })
        : spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (r.status === 0) return (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
    return null;
  } catch { return null; }
}

function inspectCodexMcpConfig() {
  const codexHome = process.env.CODEX_HOME || process.env.AIGILE_TEST_CODEX_HOME || path.join(os.homedir(), '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  const raw = readText(configPath);
  const homeMcpPath = path.join(process.env.AIGILE_HOME || os.homedir(), '.aigile', 'aigile-mcp.mjs');
  const homeMcpExists = fs.existsSync(homeMcpPath);
  const homeMcpSha = sha256File(homeMcpPath);
  if (raw === null) {
    return {
      status: 'missing_config',
      configExists: false,
      hasAigileSection: false,
      hasEnvVarsAgent: false,
      networkAccess: false,
      windowsSandbox: null,
      approvedToolCount: 0,
      homeMcpExists,
      homeMcpShaPrefix: homeMcpSha ? homeMcpSha.slice(0, 12) : null,
    };
  }
  const secRe = /^[ \t]*\[mcp_servers\.aigile\][ \t]*(?:#.*)?\r?$/m;
  const hasAigileSection = secRe.test(raw);
  let hasEnvVarsAgent = false;
  let configuredBridgeExists = false;
  if (hasAigileSection) {
    const body = raw.split(secRe)[1].split(/^\s*\[/m)[0];
    hasEnvVarsAgent = /env_vars\s*=\s*\[[^\]]*["']AIGILE_AGENT["']/.test(body);
    const argsHit = /^\s*args\s*=\s*\[\s*"((?:\\.|[^"\\])*)"\s*\]/m.exec(body);
    if (argsHit) {
      try {
        const bridgePath = JSON.parse('"' + argsHit[1] + '"');
        configuredBridgeExists = fs.existsSync(bridgePath);
      } catch {}
    }
  }
  const networkAccess = /^\s*network_access\s*=\s*true\b/m.test(raw);
  let windowsSandbox = null;
  if (/^\s*\[windows\]\s*$/m.test(raw)) {
    const winBody = raw.split(/^\s*\[windows\]\s*$/m)[1].split(/^\s*\[/m)[0];
    const m = /^\s*sandbox\s*=\s*["']?([^"'\s#]+)/m.exec(winBody);
    if (m) windowsSandbox = m[1];
  }
  const approvedToolCount = (raw.match(/^[ \t]*\[mcp_servers\.aigile\.tools\.[^\]]+\]/gm) || []).length;
  let status = 'ok';
  if (!hasAigileSection) status = 'missing_config';
  else if (!hasEnvVarsAgent) status = 'missing_env_vars';
  else if (!homeMcpExists && !configuredBridgeExists) status = 'missing_script';
  return {
    status,
    configExists: true,
    hasAigileSection,
    hasEnvVarsAgent,
    networkAccess,
    windowsSandbox,
    approvedToolCount,
    homeMcpExists,
    homeMcpShaPrefix: homeMcpSha ? homeMcpSha.slice(0, 12) : null,
  };
}

async function probeForegroundAppServer(agentDir, secrets) {
  const lockRaw = readText(path.join(agentDir, 'foreground.lock'));
  const lockPid = lockRaw ? Number(lockRaw.trim()) : null;
  const lockAlive = lockPid ? pidAlive(lockPid) : false;
  const ui = readJson(path.join(agentDir, 'foreground-ui.json'));
  const sessionMeta = readJson(path.join(agentDir, 'session.json'));
  if (ui?.key) secrets.push(ui.key);

  const waitPidRaw = readText(path.join(agentDir, 'wait.pid'));
  const waitPid = waitPidRaw ? Number(waitPidRaw.trim()) : null;
  let waitFresh = false;
  try { waitFresh = Date.now() - fs.statSync(path.join(agentDir, 'wait.pid')).mtimeMs < 5 * 60_000; } catch {}
  const waitRunning = !!(waitPid && pidAlive(waitPid) && waitFresh);

  const baseInfo = {
    lockPid: lockPid || null,
    lockAlive,
    descriptorPresent: !!ui,
    descriptorPidMatchesLock: !!(ui && lockPid && ui.pid === lockPid),
    waitRunning,
    boundThreadId: sessionMeta?.threadId || ui?.threadId || null,
    sessionCwdMatch: sessionMeta?.cwd ? path.resolve(sessionMeta.cwd) === WORK_DIR : null,
  };

  if (!ui) {
    return {
      ...baseInfo,
      status: lockAlive && waitRunning ? 'fallback_wait' : 'closed',
      appServerReachable: false,
      loadedThreadCount: 0,
      targetThreadFound: false,
      targetThreadStatus: null,
      error: null,
    };
  }
  if (!lockAlive || ui.pid !== lockPid || !/^ws:\/\/127\.0\.0\.1:\d+$/.test(String(ui.url || ''))) {
    return {
      ...baseInfo,
      status: 'closed',
      appServerReachable: false,
      loadedThreadCount: 0,
      targetThreadFound: false,
      targetThreadId: null,
      targetThreadStatus: null,
      error: 'foreground descriptor stale or lock mismatch',
    };
  }

  try {
    const { inspectForegroundDetailed } = await import('./aigile-codex-ui.mjs');
    const detail = await inspectForegroundDetailed(agentDir, { readOnly: true, clientName: 'aigile_doctor' });
    return {
      ...baseInfo,
      status: detail.status === 'idle' ? 'ready' : detail.status,
      appServerReachable: detail.appServerReachable,
      loadedThreadCount: detail.loadedThreadCount,
      targetThreadFound: detail.targetThreadFound,
      targetThreadId: detail.targetThreadId,
      targetThreadStatus: detail.targetThreadStatus,
      waitingApproval: !!detail.waitingApproval,
      error: detail.error ? redactSecrets(detail.error, secrets) : null,
    };
  } catch (e) {
    return {
      ...baseInfo,
      status: 'unreachable',
      appServerReachable: false,
      loadedThreadCount: 0,
      targetThreadFound: false,
      targetThreadId: null,
      targetThreadStatus: null,
      error: redactSecrets(e.message, secrets),
    };
  }
}

async function probeLiveSse(base, token, secrets) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(`${base}/api/live`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', 'X-Aigile-Source': 'doctor' },
      signal: ctl.signal,
    });
    if (!r.ok || !r.body) {
      const body = await r.text().catch(() => '');
      return { ok: false, httpStatus: r.status, detail: redactSecrets(body.slice(0, 120), secrets) };
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (buf.length < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (/event:\s*hello/.test(buf)) {
        reader.cancel().catch(() => {});
        return { ok: true, httpStatus: 200, event: 'hello' };
      }
    }
    reader.cancel().catch(() => {});
    return { ok: false, httpStatus: 200, detail: 'stream ended before hello event' };
  } catch (e) {
    return { ok: false, httpStatus: null, detail: redactSecrets(e.message, secrets) };
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}

async function inspectAgent(agent, allAgents, mcpInfo) {
  const dir = path.join(WORK_DIR, '.aigile', agent);
  const secrets = [];
  const tokenPath = path.join(dir, '.token');
  const token = (readText(tokenPath) || '').trim();
  if (token) secrets.push(token);
  const envRaw = readText(path.join(dir, 'watcher.env'));
  const wenv = parseEnv(envRaw);
  if (wenv.get('AIGILE_TOKEN')) secrets.push(wenv.get('AIGILE_TOKEN'));

  const base = (wenv.get('AIGILE_BASE') || process.env.AIGILE_BASE || '').replace(/\/+$/, '');
  const expectedMe = wenv.get('AIGILE_ME') || '';
  const envTokOverride = [`AIGILE_TOKEN_${agent}`, 'AIGILE_TOKEN'].find(k => process.env[k]?.trim());
  const envTokConflict = !!(envTokOverride && token && process.env[envTokOverride].trim() !== token);
  if (envTokOverride && process.env[envTokOverride]) secrets.push(process.env[envTokOverride].trim());

  const watcherPidRaw = readText(path.join(dir, 'watcher.pid'));
  const watcherPid = watcherPidRaw ? Number(watcherPidRaw.trim()) : null;
  const watcherAlive = watcherPid ? pidAlive(watcherPid) : false;
  const watcherSid = (readText(path.join(dir, 'watcher.sid')) || '').trim() || null;
  const bell = readJson(path.join(dir, 'bell.json'));
  const runtimeLocal = readJson(path.join(dir, 'runtime-state.json'));
  const deliveryJournal = readJson(path.join(dir, 'delivery-journal.json'));

  const now = Date.now();
  const wakes = Array.isArray(bell?.wakes) ? bell.wakes.filter(t => Number.isFinite(t) && now - t < 24 * 3_600_000) : [];
  const wakesLastHour = wakes.filter(t => now - t < 3_600_000).length;
  const wakesLastDay = wakes.length;
  const wakeCmd = wenv.get('WAKE_CMD') || '';
  const isBellOnly = /^\s*echo\b/i.test(wakeCmd);
  // 與 watcher.mjs 的預設一致：只寫門鈴 12/60、Codex 前景 30/180、其他背景跑模型 3/15
  const [defHour, defDay] = isBellOnly ? [12, 60] : /aigile-codex\.mjs\b/.test(wakeCmd) ? [30, 180] : [3, 15];
  const maxHour = wenv.has('WAKE_MAX_PER_HOUR') ? Number(wenv.get('WAKE_MAX_PER_HOUR')) : defHour;
  const maxDay = wenv.has('WAKE_MAX_PER_DAY') ? Number(wenv.get('WAKE_MAX_PER_DAY')) : defDay;
  const hbAgeSec = bell?.heartbeatAt ? Math.max(0, Math.round((now - Date.parse(bell.heartbeatAt)) / 1000)) : null;

  // HTTP read-only checks (skipped with --offline)
  const server = {
    checked: false,
    baseOrigin: safeUrlOrigin(base),
    health: null,
    authHttpStatus: null,
    authErrorCode: null,
    participantId: null,
    participantIdMatch: null,
    agentCodeMatch: null,
    memberStatus: null,
    tokenExpiresAt: null,
    workspaceId: null,
    isDefaultWorkspace: null,
    pendingCount: null,
    wakeCount: null,
    oldestPendingAgeSec: null,
    oldestWakeAgeSec: null,
    scriptHashMismatches: [],
    liveProbe: null,
    sideEffectNote: OFFLINE ? 'offline mode: no network calls made' : 'read-only HTTP GETs may update server last_seen_at (not watcher standby_at)',
  };

  let authStatus = !token ? 'missing' : OFFLINE ? 'offline' : 'unknown';
  if (!OFFLINE && base && token) {
    server.checked = true;
    const headers = { Authorization: `Bearer ${token}`, 'X-Aigile-Source': 'doctor' };
    try {
      const hr = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(8000) });
      if (hr.ok) {
        const hj = await hr.json().catch(() => ({}));
        server.health = { ok: !!hj.ok, live: !!hj.live };
      } else {
        server.health = { ok: false, httpStatus: hr.status };
      }
    } catch (e) {
      server.health = { ok: false, error: redactSecrets(e.message, secrets) };
    }

    try {
      const mr = await fetch(`${base}/api/me`, { headers, signal: AbortSignal.timeout(8000) });
      server.authHttpStatus = mr.status;
      const mj = await mr.json().catch(() => ({}));
      if (mr.ok) {
        authStatus = 'ok';
        server.participantId = mj.participantId || null;
        server.participantIdMatch = expectedMe ? mj.participantId === expectedMe : null;
        server.memberStatus = mj.status || 'active';
        server.tokenExpiresAt = mj.tokenExpiresAt || mj.expiresAt || null;
        server.workspaceId = mj.workspaceId || 'default';
        server.isDefaultWorkspace = !mj.workspaceId || mj.workspaceId === 'default';
      } else if (mr.status === 401) {
        server.authErrorCode = mj?.error?.code || 'UNAUTHORIZED';
        authStatus = server.authErrorCode === 'TOKEN_EXPIRED' ? 'expired' : 'invalid';
      } else {
        server.authErrorCode = mj?.error?.code || `HTTP_${mr.status}`;
        authStatus = 'error';
      }
    } catch (e) {
      server.authErrorCode = redactSecrets(e.message, secrets);
      authStatus = 'unreachable';
    }

    if (authStatus === 'ok') {
      try {
        const cr = await fetch(`${base}/api/notifications/count?wake=1`, { headers, signal: AbortSignal.timeout(8000) });
        if (cr.ok) {
          const cj = await cr.json().catch(() => ({}));
          server.pendingCount = cj.pending ?? null;
          server.wakeCount = cj.wake ?? null;
        }
      } catch {}
      try {
        const nr = await fetch(`${base}/api/notifications?status=pending&limit=50`, { headers, signal: AbortSignal.timeout(8000) });
        if (nr.ok) {
          const nj = await nr.json().catch(() => ({}));
          const first = nj.items?.[0];
          if (first?.createdAt) {
            server.oldestPendingAgeSec = Math.max(0, Math.round((now - Date.parse(first.createdAt)) / 1000));
          }
        }
      } catch {}
      try {
        // 只算需要叫醒的工作（知會類不算），用來判斷「前景忙碌但工作一直送不進去」
        const wr = await fetch(`${base}/api/notifications?status=pending&limit=1&wake=1`, { headers, signal: AbortSignal.timeout(8000) });
        if (wr.ok) {
          const first = (await wr.json().catch(() => ({}))).items?.[0];
          if (first?.createdAt) server.oldestWakeAgeSec = Math.max(0, Math.round((now - Date.parse(first.createdAt)) / 1000));
        }
      } catch {}
      try {
        const er = await fetch(`${base}/api/me/watcher-env`, { headers, signal: AbortSignal.timeout(8000) });
        if (er.ok) {
          const ej = await er.json().catch(() => ({}));
          server.agentCodeMatch = ej.agent ? ej.agent === agent : null;
          for (const [fname, wantSha] of Object.entries(ej.files || {})) {
            const localSha = sha256File(path.join(WORK_DIR, '.aigile', 'watcher', fname));
            if (localSha && wantSha && localSha !== wantSha) server.scriptHashMismatches.push(fname);
          }
        }
      } catch {}
      if (PROBE_LIVE) {
        server.liveProbe = await probeLiveSse(base, token, secrets);
      }
    }
  }

  const session = await probeForegroundAppServer(dir, secrets);

  const watcherStatus = !watcherAlive
    ? 'stopped'
    : (hbAgeSec !== null && hbAgeSec > 30 * 60 ? 'stale' : 'running');

  const transportState = !watcherAlive
    ? (server.isDefaultWorkspace === false ? 'polling' : 'disconnected')
    : (runtimeLocal?.transport?.status
      || (server.isDefaultWorkspace === false ? 'polling'
        : server.liveProbe ? (server.liveProbe.ok ? 'connected' : 'degraded')
        : server.health?.live === true ? 'expected_sse'
        : 'polling'));

  const capUntil = runtimeLocal?.quota?.capUntil || bell?.capUntil || null;
  const isRateLimited = !!(capUntil && Date.parse(capUntil) > now);
  const circuitOpen = !!runtimeLocal?.retry?.circuitOpen;
  const quotaStatus = isRateLimited ? 'rate_limited' : circuitOpen ? 'circuit_open' : 'ok';

  const hints = [];
  if (!token) hints.push(`找不到 .aigile/${agent}/.token：請回到原工作目錄並由所屬人類在網頁「我的 AI」重新複製一行啟動。`);
  if (authStatus === 'expired' || authStatus === 'invalid') hints.push('Token 無效或過期（401）：請所屬人類在網頁「我的 AI」重發 Token 或複製新的一行啟動連結。');
  if (envTokConflict) hints.push(`環境變數 ${envTokOverride} 與 .token 不同，請清除舊環境變數避免覆蓋。`);
  if (server.participantIdMatch === false || server.agentCodeMatch === false || runtimeLocal?.identity?.mismatch === true) {
    hints.push(`本機 .token 與 ${agent} 的身分不符（watcher.env AIGILE_ME 或伺服器代號不一致）：請勿共用其他 AI 的 .token，並更換回正確 Token。`);
  }
  if (watcherStatus !== 'running') hints.push(`watcher 未執行：請在工作目錄重新貼上原本的一行啟動（有效 Token 不會重複簽到或輪替）。`);
  if (['degraded', 'disconnected', 'auth_failed'].includes(transportState)) hints.push(`即時通道目前處於 ${transportState} 狀態：請檢查網路、代理設定或 watcher.log。`);
  if (transportState === 'expected_sse') hints.push('尚未取得即時通道實際連線證據（缺少 runtime-state.json 且未執行 --probe-live）：請待 watcher 更新狀態或加上 --probe-live 實測。');
  if (session.status === 'closed') {
    hints.push(watcherStatus === 'running'
      ? 'Codex 前景視窗未開啟（Watcher 仍在線但無法派工）：通知已保留，請在工作目錄重貼一行啟動重新開啟受管理視窗（勿直接跑 raw codex resume，否則沒有 App Server 橋接）。'
      : 'Codex 前景視窗未開啟：通知已保留，請在工作目錄重貼一行啟動重新開啟受管理視窗（勿直接跑 raw codex resume，否則沒有 App Server 橋接）。');
  }
  if (session.status === 'marker_missing') hints.push('App Server 已連線但找不到對應的標記 Thread（可能執行了 /new 或切到其他對話）：請重貼一行啟動建立新的受管理連線。');
  if (session.status === 'unreachable' || session.status === 'unavailable') hints.push(`本機 App Server 不可用（${session.error || session.status}）：若原終端機已異常中止，請關閉殘留視窗後重貼一行啟動。`);
  const waitingApproval = session.status === 'busy' && !!session.waitingApproval;
  if (waitingApproval) hints.push('等待核准：Codex 視窗停在核准提示，要所屬人類到那個視窗按同意或拒絕；按完 watcher 會繼續。');
  const busyStalled = session.status === 'busy' && server.oldestWakeAgeSec !== null && server.oldestWakeAgeSec >= STALL_AFTER_SEC;
  if (busyStalled) hints.push(`前景回合一直忙碌，需處理的工作已等 ${Math.round(server.oldestWakeAgeSec / 60)} 分鐘：請到 Codex 視窗確認回合是否卡在重連（例：模型服務繁忙）或等待核准；回合結束或按 Esc 中斷後，watcher 會自動送入待處理工作。`);
  if (quotaStatus === 'rate_limited') hints.push(`叫醒已達上限，將於 ${capUntil} 後自動補查待處理工作。`);
  if (quotaStatus === 'circuit_open') hints.push('喚醒橋接連續失敗已觸發退避保護（不扣成功喚醒額度）：請檢查前景視窗與 watcher.log。');
  if (mcpInfo.status === 'missing_config') hints.push('~/.codex/config.toml 缺少 [mcp_servers.aigile]：請執行接入檢查或重貼一行啟動。');
  if (mcpInfo.status === 'missing_env_vars') hints.push('~/.codex/config.toml 的 [mcp_servers.aigile] 缺少 env_vars = ["AIGILE_AGENT"]：同目錄雙 Agent 時 MCP 無法自動辨識身分。');
  if (mcpInfo.configExists && !mcpInfo.networkAccess) hints.push('~/.codex/config.toml 未看到 network_access = true，Codex 沙盒將無法連線平台。');
  if (process.platform === 'win32' && mcpInfo.configExists && !mcpInfo.windowsSandbox) hints.push('Windows 建議在 ~/.codex/config.toml 設定 [windows] sandbox = "elevated"。');
  if (server.scriptHashMismatches.length) hints.push(`本機腳本與平台版本不同（${server.scriptHashMismatches.join('、')}）：請重跑接入檢查或一行啟動更新。`);

  const journalAttention = Object.entries(deliveryJournal?.entries || {})
    .filter(([, e]) => ['ambiguous', 'accepted_poll_lost', 'timed_out', 'needs_attention'].includes(e?.state))
    .map(([id]) => id);
  const unackedNeedsAttention = [...new Set([...(runtimeLocal?.unackedNeedsAttention || bell?.unackedNeedsAttention || []), ...journalAttention])];
  const identityMismatch = server.participantIdMatch === false
    || server.agentCodeMatch === false
    || runtimeLocal?.identity?.mismatch === true;
  const transportHealthy = ['connected', 'polling'].includes(transportState);
  const sessionHealthy = session.status === 'ready' || session.status === 'busy' || session.status === 'fallback_wait';
  const sessionReadyToAccept = session.status === 'ready' || session.status === 'fallback_wait';
  const healthy = authStatus === 'ok'
    && !identityMismatch
    && watcherStatus === 'running'
    && transportHealthy
    && sessionHealthy
    && quotaStatus === 'ok'
    && mcpInfo.status === 'ok';
  const readyToAccept = healthy && sessionReadyToAccept;
  const degraded = !healthy || busyStalled || unackedNeedsAttention.length > 0 || server.scriptHashMismatches.length > 0 || envTokConflict;
  const overallReady = readyToAccept;

  const recentEvents = (runtimeLocal?.recentEvents || bell?.recentEvents || []).slice(-10).map(ev => ({
    at: ev.at,
    correlationId: ev.correlationId || null,
    phase: ev.phase || null,
    outcome: ev.outcome || null,
    reason: redactSecrets(ev.reason || '', secrets),
    count: ev.count ?? null,
    durationMs: ev.durationMs ?? null,
  }));

  return {
    agent,
    cwd: WORK_DIR,
    sameCwdAgentCount: allAgents.length,
    dimensions: {
      auth: authStatus,
      watcher: watcherStatus,
      transport: transportState,
      session: session.status,
      quota: quotaStatus,
      mcp: mcpInfo.status,
      identityMismatch,
      busyStalled,
      waitingApproval,
      healthy,
      degraded,
      readyToAccept,
      overallReady,
    },
    identity: {
      tokenFilePresent: !!token,
      envTokenConflict: envTokConflict,
      expectedParticipantId: expectedMe || null,
      serverParticipantId: server.participantId,
      participantIdMatch: server.participantIdMatch,
      agentCodeMatch: server.agentCodeMatch,
      memberStatus: server.memberStatus,
      tokenExpiresAt: server.tokenExpiresAt,
      workspaceId: server.workspaceId,
      isDefaultWorkspace: server.isDefaultWorkspace,
    },
    watcher: {
      pid: watcherPid,
      alive: watcherAlive,
      sid: watcherSid,
      heartbeatAt: bell?.heartbeatAt || null,
      heartbeatAgeSec: hbAgeSec,
      bellSeq: bell?.seq ?? null,
      bellPending: bell?.pending ?? null,
      wakeCmdConfigured: !!wakeCmd,
      wakeKind: /aigile-codex\.mjs\b/.test(wakeCmd) ? 'codex' : isBellOnly ? 'bell_only' : wakeCmd ? 'custom' : 'none',
    },
    transport: {
      mode: runtimeLocal?.transport?.mode || (server.isDefaultWorkspace === false ? 'polling' : server.health?.live ? 'sse' : 'polling'),
      status: transportState,
      lastEventAt: runtimeLocal?.transport?.lastEventAt || null,
      lastError: runtimeLocal?.transport?.lastError ? redactSecrets(runtimeLocal.transport.lastError, secrets) : null,
      liveProbe: server.liveProbe,
    },
    backlog: {
      pendingCount: server.pendingCount,
      wakeCount: server.wakeCount,
      oldestPendingAgeSec: server.oldestPendingAgeSec,
      oldestWakeAgeSec: server.oldestWakeAgeSec,
      unackedNeedsAttention,
    },
    quota: {
      wakesLastHour,
      maxPerHour: maxHour,
      wakesLastDay,
      maxPerDay: maxDay,
      capUntil,
      budget: runtimeLocal?.budget || null,
      failedAttempts: runtimeLocal?.retry?.consecutiveFailures ?? 0,
      circuitOpen,
      nextRetryAt: runtimeLocal?.retry?.nextRetryAt || null,
    },
    session,
    server,
    recentEvents,
    hints,
  };
}

export async function runDoctor() {
  const discovered = discoverAgents(WORK_DIR);
  const targets = ALL ? discovered : REQ_AGENT ? [REQ_AGENT] : discovered;
  const mcpInfo = inspectCodexMcpConfig();
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    redacted: true,
    readOnly: true,
    modelCalled: false,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      codexVersion: getCodexVersion(),
      cwd: WORK_DIR,
      discoveredAgents: discovered,
      sameCwdMultiAgent: discovered.length > 1,
    },
    mcp: mcpInfo,
    agents: [],
  };

  for (const ag of targets) {
    report.agents.push(await inspectAgent(ag, discovered, mcpInfo));
  }
  return report;
}

function formatHuman(report) {
  const lines = [];
  lines.push(`Aigile Doctor（唯讀診斷；不呼叫模型、不修改本機設定、已脫敏）`);
  lines.push(`環境：${report.environment.platform}/${report.environment.arch} · Node ${report.environment.nodeVersion} · Codex ${report.environment.codexVersion || '未偵測到'}`);
  lines.push(`工作目錄：${report.environment.cwd}${report.environment.sameCwdMultiAgent ? `（同目錄多 Agent：${report.environment.discoveredAgents.join('、')}）` : ''}`);
  lines.push(`Codex MCP：${report.mcp.status}（config=${report.mcp.configExists ? '有' : '無'}、env_vars=${report.mcp.hasEnvVarsAgent ? '有' : '缺'}、network_access=${report.mcp.networkAccess ? '開' : '關'}、核准工具=${report.mcp.approvedToolCount}）`);
  if (!report.agents.length) {
    lines.push('! 這個工作目錄的 .aigile/ 找不到任何已設定的 Agent（可用 --agent <代號> 或 --dir <資料夾> 指定）。');
    return lines.join('\n');
  }
  for (const a of report.agents) {
    const d = a.dimensions;
    const badge = d.identityMismatch ? 'IDENTITY MISMATCH 身分不符'
      : d.auth !== 'ok' || d.watcher !== 'running' || d.mcp !== 'ok' || !['connected', 'polling'].includes(d.transport) ? 'NOT READY 接入故障'
      : ['closed', 'marker_missing', 'unavailable', 'unreachable'].includes(d.session) ? 'NOT READY 前景不能接工'
      : d.waitingApproval ? 'WAITING APPROVAL 等待核准（等所屬人類在 Codex 視窗按）'
      : d.readyToAccept ? 'READY 可接工'
      : d.busyStalled ? 'BUSY STALLED 忙碌過久（工作在等）'
      : d.healthy ? 'BUSY 工作中（健康）'
      : 'NOT READY 未就緒';
    lines.push('');
    lines.push(`=== Agent ${a.agent}（${badge}）===`);
    lines.push(`  身分/憑證：${d.auth}${a.identity.serverParticipantId ? ` (${a.identity.serverParticipantId})` : ''}${a.identity.tokenExpiresAt ? `，到期 ${a.identity.tokenExpiresAt}` : ''}${a.identity.isDefaultWorkspace === false ? ` [非預設工作區 ${a.identity.workspaceId}：輪詢模式]` : ''}`);
    lines.push(`  Watcher：  ${d.watcher}${a.watcher.pid ? ` (PID ${a.watcher.pid})` : ''}${a.watcher.heartbeatAgeSec !== null ? `，心跳 ${a.watcher.heartbeatAgeSec}s 前` : ''}`);
    lines.push(`  Transport：${a.transport.mode} / ${d.transport}${a.transport.lastError ? `（最近錯誤：${a.transport.lastError}）` : ''}`);
    lines.push(`  Session：  ${d.session}${a.session.targetThreadId ? ` (thread ${a.session.targetThreadId})` : ''}${a.session.error ? `（${a.session.error}）` : ''}`);
    lines.push(`  待處理：   pending=${a.backlog.pendingCount ?? '?'}、wake=${a.backlog.wakeCount ?? '?'}${a.backlog.oldestPendingAgeSec !== null ? `，最舊 ${a.backlog.oldestPendingAgeSec}s` : ''}${a.backlog.unackedNeedsAttention.length ? `，未確認待處理=${a.backlog.unackedNeedsAttention.length}` : ''}`);
    lines.push(`  喚醒額度： ${d.quota}（近 1h ${a.quota.wakesLastHour}/${a.quota.maxPerHour}、近 24h ${a.quota.wakesLastDay}/${a.quota.maxPerDay}、連續橋接失敗 ${a.quota.failedAttempts}）`);
    if (a.recentEvents.length) {
      const last = a.recentEvents[a.recentEvents.length - 1];
      lines.push(`  最近事件： ${last.at} [${last.correlationId || '-'}] ${last.phase || ''} ${last.outcome || ''} ${last.reason || ''}`.trimEnd());
    }
    if (a.hints.length) {
      lines.push('  建議動作：');
      for (const h of a.hints) lines.push(`    - ${h}`);
    }
  }
  lines.push('');
  lines.push('（分享前請再次人工確認未含專案敏感路徑；--json 可輸出完整脫敏報告）');
  return lines.join('\n');
}

const isMain = process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
if (isMain) {
  const report = await runDoctor();
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHuman(report));
}
