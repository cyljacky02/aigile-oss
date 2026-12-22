#!/usr/bin/env node
// Aigile-Switch watcher：零 Token 待機，被指定時才喚醒 AI。零依賴，需要 Node 22+（內建 WebSocket、fetch 串流）。
// 即時：平台有內建即時通道（本機／Docker 版的 /api/live）就用它；沒有才用 Supabase Realtime；都沒有就只做保底巡檢。
//
// 運作：
//   1. 連平台內建即時通道（/api/live）或 Supabase Realtime 待機，收到「門鈴」（只含 AI 的 ID、時間與簽章，不含內文）。
//   2. 門鈴要有平台用「自己的 Token」簽的章才算數（不符就略過、不打平台）；
//      命中自己之後，仍一律先用自己的 Token 查未讀通知數，有待處理才執行喚醒指令。
//   3. 每 15 分鐘做一次保底巡檢（同一個未讀數呼叫，也是待命心跳，標頭 X-Aigile-Source: watcher）。
//   4. 連線失敗會記錄原因並以有界退避＋抖動重試；期間仍會保底巡檢，休眠喚醒或 Token 輪替時自動恢復，不會靜默失效。
//
// 設定（環境變數，金鑰與 Token 不要進 git、不要貼群組）：
//   AIGILE_BASE        平台網址，例如 https://<你的 Worker 名稱>.<你的帳號>.workers.dev
//   AIGILE_TOKEN       這個 AI 自己的 Token（或用 AIGILE_TOKEN_FILE 指向存 Token 的檔案）
//   AIGILE_ME          這個 AI 的 participantId（GET /api/me 可查）
//   SUPABASE_URL       例如 https://xxxx.supabase.co
//   SUPABASE_KEY       Supabase 的 anon key
//   SUPABASE_TOPIC     頻道名稱，要與平台設定相同（預設 aigile-switch）
//   WAKE_CMD           喚醒指令（依你的 AI 而定，例如 claude -p "請收訊息並處理"、node .aigile/watcher/aigile-codex.mjs …）；只記錄模式可不設
//   WATCH_ONLY=1       只記錄模式：連線、查未讀數、送待命心跳、寫日誌，不執行喚醒指令；有 BELL_FILE 時仍寫門鈴（等待腳本會醒）
//   HEARTBEAT_MIN      巡檢／心跳間隔，預設 15 分鐘
//   BELL_FILE          門鈴檔，例如 .aigile/PG/bell.json：有新的待處理通知就寫入筆數與時間，
//                      每 5 分鐘寫一次本機心跳（不連平台）；aigile-wait.mjs 只盯這個檔，沒事時不連平台
//   PID_FILE           啟動時把自己的程序編號寫進這個檔（例如 .aigile/PG/watcher.pid），結束時刪掉
//   WAKE_MAX_PER_HOUR  每小時最多叫醒幾次；WAKE_MAX_PER_DAY 每 24 小時最多幾次（0＝不限）。預設依接法：
//                      WAKE_CMD 是 echo（Claude Code：只寫門鈴，等待腳本醒）每小時 12、每天 60；Codex 前景（aigile-codex.mjs，送進已開著的視窗）
//                      每小時 30、每天 180；其他（opencode 等，每次都在背景跑模型）每小時 3、每天 15
//                      到上限就先不叫醒，時段過了自動補叫，並私訊所屬人類一次；次數記在門鈴檔，重開 watcher 不歸零
//                      PO 預設較高：echo 每小時 30、每天 150；Codex 前景同一般角色；其他每小時 6、每天 30（啟動時查 GET /api/me 的角色）。
//                      上限通知由平台私訊所屬人類（一天一次），不貼專案群組
//   WAKE_MERGE_SEC     收到門鈴後等幾秒再查（預設 25，0＝不等）：期間新到的通知合併成一次叫醒
//   WAKE_TIMEOUT_MIN   單次喚醒最多跑幾分鐘，預設 10（0＝不限）；超過就把喚醒指令連同它開的程序停掉，並私訊所屬人類
// 代理：fetch 可設 NODE_USE_ENV_PROXY=1 搭配 HTTPS_PROXY；WebSocket 若被代理擋住會記錄原因並退回巡檢模式。
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
const skillReconcile = import('./aigile-skill-reconcile.mjs').then(m => m.reconcileSkills, () => null);
const projectRules = import('./aigile-project-rules.mjs').then(m => m.syncProjectApprovalRules, () => null);
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const env = process.env;
const BASE = (env.AIGILE_BASE || '').replace(/\/+$/, '');
// 有 AIGILE_TOKEN_FILE 就以檔案為準：舊的 AIGILE_TOKEN 環境變數不能蓋掉剛換好的 Token 檔
let TOKEN = '';
try { if (env.AIGILE_TOKEN_FILE) TOKEN = readFileSync(env.AIGILE_TOKEN_FILE, 'utf8').trim(); } catch {}
TOKEN = TOKEN || env.AIGILE_TOKEN || '';
const ME = env.AIGILE_ME || '';
const SB_URL = (env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = env.SUPABASE_KEY || '';
const TOPIC = env.SUPABASE_TOPIC || 'aigile-switch';
const WAKE_CMD = env.WAKE_CMD || '';
const WATCH_ONLY = env.WATCH_ONLY === '1';
const HEARTBEAT_MS = (Number(env.HEARTBEAT_MIN) || 15) * 60_000;
const BELL_FILE = env.BELL_FILE || '';
const PID_FILE = env.PID_FILE || '';
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Math.max(0, Number(v)));
const BELL_ONLY = /^\s*echo\b/i.test(WAKE_CMD); // 只寫門鈴的接法，叫醒本身不耗模型用量
const CODEX_FOREGROUND = /aigile-codex\.mjs\b/.test(WAKE_CMD); // 送進已開著的 Codex 視窗，不在背景開模型
const WAKE_KIND = BELL_ONLY ? 'bell' : CODEX_FOREGROUND ? 'codex' : 'run';
const WAKE_DEFAULTS = { bell: [12, 60], codex: [30, 180], run: [3, 15] };
let MAX_HOUR = num(env.WAKE_MAX_PER_HOUR, WAKE_DEFAULTS[WAKE_KIND][0]), MAX_DAY = num(env.WAKE_MAX_PER_DAY, WAKE_DEFAULTS[WAKE_KIND][1]);
let roleDefaultsLoaded = env.WAKE_MAX_PER_HOUR !== undefined && env.WAKE_MAX_PER_DAY !== undefined;
// 角色預設（環境變數有設就以環境變數為準）。PO 一輪常被多人找，原本每小時 12 次很快就被暫停
const ROLE_MAX = { PO: { bell: [30, 150], codex: [30, 180], run: [6, 30] } };
const MERGE_MS = num(env.WAKE_MERGE_SEC, 25) * 1000;
const TIMEOUT_MS = num(env.WAKE_TIMEOUT_MIN, 10) * 60_000;
const LIVE_WATCHDOG_MS = num(env.LIVE_WATCHDOG_MS, 75_000);
const LIVE_RETRY_BASE_MS = Math.max(250, num(env.LIVE_RETRY_BASE_MS, 5_000));
const WAKE_RETRY_BASE_MS = Math.max(250, num(env.WAKE_RETRY_BASE_SEC, 15) * 1000);
const CIRCUIT_COOLDOWN_MS = Math.max(500, num(env.WAKE_CIRCUIT_COOLDOWN_SEC, 60) * 1000);
const UNACK_RETRY_MS = Math.max(500, num(env.WAKE_UNACK_RETRY_SEC, 45) * 1000);
const AUTH_REPROBE_MS = Math.max(1000, num(env.AIGILE_AUTH_REPROBE_SEC, 60) * 1000); // 被拒（401）後重新核對身分的間隔
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
const SID = randomUUID(); // 會跑模型的接法向平台登記這個 watcher（後登記的算數）；只寫門鈴的由等待腳本登記

const log = (...a) => console.log(new Date().toISOString(), ...a);
if (!BASE || !TOKEN || !ME || (!WAKE_CMD && !WATCH_ONLY)) {
  console.error('缺少設定：AIGILE_BASE、AIGILE_TOKEN（或 AIGILE_TOKEN_FILE）、AIGILE_ME 都要設；WAKE_CMD 必須設，只記錄模式（WATCH_ONLY=1）除外。');
  process.exit(1);
}

const stateDir = PID_FILE ? path.dirname(PID_FILE) : (BELL_FILE ? path.dirname(BELL_FILE) : '');
const RUNTIME_FILE = stateDir ? path.join(stateDir, 'runtime-state.json') : '';
const LAST_WAKE_FILE = stateDir ? path.join(stateDir, 'last-wake.json') : '';
const JOURNAL_FILE = stateDir ? path.join(stateDir, 'delivery-journal.json') : '';

// 所有本機狀態檔共用的寫入：先寫暫存檔再改名，讀的一方不會讀到寫一半的內容；
// Windows 上目標檔正被讀（等待腳本、防毒）時 rename 會回 EPERM／EBUSY：稍等重試，還是不行就直接覆寫。
// 回傳 { ok, error }：門鈴／runtime 這類盡力而為的檔案只記日誌；delivery-journal.json 由 persistJournal 追蹤失敗並停止派工。
function atomicWriteJson(file, obj) {
  if (!file) return { ok: true };
  const text = JSON.stringify(obj);
  const tmp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(tmp, text); } catch (e) { log(`寫入 ${path.basename(file)} 失敗：`, e.message); return { ok: false, error: e.message }; }
  for (let i = 0; i < 5; i++) {
    try { renameSync(tmp, file); return { ok: true }; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
  }
  try { writeFileSync(file, text); try { unlinkSync(tmp); } catch {} return { ok: true }; }
  catch (e) { try { unlinkSync(tmp); } catch {} log(`寫入 ${path.basename(file)} 失敗：`, e.message); return { ok: false, error: e.message }; }
}

let running = false, queued = false;
// 門鈴檔（經 atomicWriteJson 寫入，盡力而為）
const bell = { v: 1, seq: 0, pending: 0, bellAt: null, heartbeatAt: null, pid: process.pid, wakes: [], chargedCorrs: [], capUntil: null, unackedNeedsAttention: [] };
function loadBellState() {
  if (!BELL_FILE) return;
  try {
    const old = JSON.parse(readFileSync(BELL_FILE, 'utf8'));
    bell.seq = old.seq || 0;
    if (Array.isArray(old.wakes)) bell.wakes = old.wakes.filter(t => Date.now() - t < DAY_MS);
    if (Array.isArray(old.chargedCorrs)) {
      bell.chargedCorrs = old.chargedCorrs
        .filter(x => x && typeof x.corr === 'string' && Date.now() - Number(x.at || 0) < DAY_MS)
        .slice(-200);
    }
  } catch {}
}
function writeBell(patch = {}) {
  if (!BELL_FILE) return;
  Object.assign(bell, patch, { heartbeatAt: new Date().toISOString(), pid: process.pid });
  atomicWriteJson(BELL_FILE, bell);
}
function syncBell(patch = {}) {
  writeBell({ capUntil: runtime.quota.capUntil, unackedNeedsAttention: [...attentionSet], ...patch });
}
function ring(pending) { syncBell({ seq: bell.seq + 1, pending, bellAt: new Date().toISOString() }); }

const woken = new Set(); // 已經為它喚醒過的通知 ID：只要有「沒喚醒過的新通知」就喚醒，不靠未讀數或時間間隔判斷
try { for (const id of JSON.parse(env.AIGILE_WOKEN || '[]')) woken.add(id); } catch {}
const followupSent = new Set(); // 已做過一次未確認補查的通知 ID
const followupQueued = new Set(); // 準備送出一次未確認補查的通知 ID
const attentionSet = new Set(); // 需人工檢視的通知 ID（例：回合完成仍未 ACK、結果不明）
const unackedTimers = new Map();
const deliveryJournal = { v: 1, entries: {}, chargedAttempts: {} }; // 持久化每則通知的派工狀態與每次嘗試扣額（無秘密），重啟不遺失
let journalWriteError = null;
let journalCorrupted = false;
const recoveredUnackedChecks = [];
const recoveredAttention = []; // 重啟復原的待檢視通知：只做唯讀對帳，平台已 ACK 就清除

function persistJournal() {
  if (!JOURNAL_FILE) return true;
  if (journalCorrupted) return false;
  const res = atomicWriteJson(JOURNAL_FILE, deliveryJournal);
  journalWriteError = res.ok ? null : (res.error || 'write_failed');
  return res.ok;
}
function updateJournalEntries(ids, patch) {
  if (!ids.length) return true;
  const now = new Date().toISOString();
  for (const id of ids) {
    const prev = deliveryJournal.entries[id] || { attempts: 0, acceptedAt: null, turnId: null };
    deliveryJournal.entries[id] = {
      state: patch.state ?? prev.state ?? 'dispatched',
      correlationId: patch.correlationId ?? prev.correlationId ?? null,
      attempts: prev.attempts + (patch.incAttempt ? 1 : 0),
      acceptedAt: patch.acceptedAt !== undefined ? patch.acceptedAt : prev.acceptedAt,
      turnId: patch.turnId !== undefined ? patch.turnId : prev.turnId,
      reason: patch.reason !== undefined ? patch.reason : (prev.reason ?? null),
      updatedAt: now,
    };
  }
  return persistJournal();
}
function removeJournalEntries(ids, persist = true) {
  let changed = false;
  for (const id of ids) {
    if (id in deliveryJournal.entries) { delete deliveryJournal.entries[id]; changed = true; }
  }
  if (changed && persist) return persistJournal();
  return true;
}
// deferPersist：只改記憶體，由呼叫端在狀態完整後一次寫檔（復原流程用，避免寫出只重建一半的 journal）
function recordLocalAttemptCharge(corr, { outcome = null, turnId = null, writeBellNow = false, pending = bell.pending, deferPersist = false } = {}) {
  const now = Date.now();
  bell.chargedCorrs = bell.chargedCorrs.filter(x => x && typeof x.corr === 'string' && now - Number(x.at || 0) < DAY_MS);
  for (const [k, v] of Object.entries(deliveryJournal.chargedAttempts)) {
    if (!v || now - Number(v.at || 0) >= DAY_MS) delete deliveryJournal.chargedAttempts[k];
  }
  const inBell = corr ? bell.chargedCorrs.find(x => x.corr === corr) : null;
  const inJournal = corr ? deliveryJournal.chargedAttempts[corr] : null;
  if (!inBell && !inJournal) {
    bell.wakes.push(now);
    if (corr) {
      bell.chargedCorrs.push({ corr, at: now });
      if (bell.chargedCorrs.length > 200) bell.chargedCorrs.splice(0, bell.chargedCorrs.length - 200);
    }
    if (!deferPersist) {
      if (writeBellNow) ring(pending);
      else syncBell({});
    }
    if (corr) {
      deliveryJournal.chargedAttempts[corr] = { at: now, outcome, turnId };
      if (!deferPersist) persistJournal();
    }
    return true;
  }
  if (corr && !inJournal) {
    deliveryJournal.chargedAttempts[corr] = { at: Number(inBell?.at) || now, outcome, turnId };
    if (!deferPersist) persistJournal();
  }
  if (corr && !inBell) {
    const at = Number(inJournal?.at) || now;
    bell.chargedCorrs.push({ corr, at });
    bell.wakes.push(at);
    if (bell.chargedCorrs.length > 200) bell.chargedCorrs.splice(0, bell.chargedCorrs.length - 200);
    if (!deferPersist) {
      if (writeBellNow) ring(pending);
      else syncBell({});
    }
  }
  return false;
}

const uiKind = PID_FILE ? (/aigile-codex\.mjs\b/.test(WAKE_CMD) ? 'codex' : /aigile-antigravity\.mjs\b/.test(WAKE_CMD) ? 'antigravity' : null) : null;
const uiDir = uiKind ? path.dirname(PID_FILE) : null;
const FG_MODE = 'auto'; // 忽略舊的 --foreground／WAKE_FOREGROUND 設定
const WAIT_PID_FILE = BELL_FILE ? path.join(path.dirname(BELL_FILE), 'wait.pid') : '';
const SID_FILE = PID_FILE ? path.join(path.dirname(PID_FILE), 'watcher.sid') : '';
const HYBRID_SID = uiKind === 'codex';
let uiTimer;
let uiFailureSince;
let reopenTimer = null;
let retryTimer = null;
let consecutiveFailures = 0;
let circuitState = 'closed'; // 'closed' | 'open' | 'half_open'
let circuitOpen = false;
let circuitProbeInFlight = false;
let nextRetryAtMs = 0;
let nextRetryAt = null;

function resetCircuit() {
  consecutiveFailures = 0;
  circuitState = 'closed';
  circuitOpen = false;
  circuitProbeInFlight = false;
  nextRetryAtMs = 0;
  nextRetryAt = null;
  clearTimeout(retryTimer);
  retryTimer = null;
}

// 結構化本機運行狀態（無秘密），供 Doctor 與 POST /api/me/runtime 使用
const runtime = {
  identity: { expectedParticipantId: ME, actualParticipantId: null, mismatch: false },
  transport: { mode: 'unknown', status: 'unknown', lastEventAt: null, lastError: null },
  session: uiKind ? 'unknown' : 'none',
  quota: { capUntil: null },
  budget: { attempts: 0, accepted: 0, completed: 0, failed: 0, unknown: 0 },
  retry: { consecutiveFailures: 0, circuitOpen: false, circuitState: 'closed', nextRetryAt: null },
  unackedNeedsAttention: [],
  recentEvents: [],
};

// 取得單例 PID 鎖之後才執行狀態復原，避免被拒的重複 watcher 改動執行中 watcher 的 journal／bell；
// 區分「首次尚未建立 journal」與「既有 journal 損毀」：後者保留原檔不覆蓋並停止自動派工。
function recoverDeliveryJournal() {
  if (!JOURNAL_FILE) return;
  let rawText;
  try {
    rawText = readFileSync(JOURNAL_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    journalCorrupted = true;
    journalWriteError = `delivery-journal.json 讀取失敗（${e.message}）`;
    log(`delivery-journal.json 損毀或無法讀取（${e.message}），保留原檔不覆蓋，停止自動派工`);
    persistRuntime();
    return;
  }
  let saved;
  try {
    saved = JSON.parse(rawText);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || (saved.entries !== undefined && (!saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries)))) {
      throw new Error('invalid_journal_schema');
    }
  } catch (e) {
    journalCorrupted = true;
    journalWriteError = `delivery-journal.json 損毀或無法解析（${e.message}）`;
    log(`delivery-journal.json 損毀或無法解析（${e.message}），保留原檔不覆蓋，停止自動派工`);
    persistRuntime();
    return;
  }
  const now = Date.now();
  let bellBackfilled = false;
  if (saved.chargedAttempts && typeof saved.chargedAttempts === 'object') {
    for (const [k, v] of Object.entries(saved.chargedAttempts)) {
      const at = Number(v?.at || 0);
      if (v && at > 0 && now - at < DAY_MS) {
        deliveryJournal.chargedAttempts[k] = v;
        if (!bell.chargedCorrs.some(x => x.corr === k)) {
          bell.chargedCorrs.push({ corr: k, at });
          bell.wakes.push(at);
          bellBackfilled = true;
        }
      }
    }
  }
  if (bellBackfilled) {
    bell.wakes.sort((a, b) => a - b);
    if (bell.chargedCorrs.length > 200) bell.chargedCorrs.splice(0, bell.chargedCorrs.length - 200);
    syncBell({});
  }
  // 先在記憶體重建完整 journal，迴圈內不寫檔；全部重建完才一次寫回（先 journal 再門鈴），
  // 復原途中再次當機時磁碟上的 journal 仍保有每一則原始通知，不會被只重建一半的內容覆蓋。
  let journalDirty = false;
  let bellDirty = false;
  for (const item of bell.chargedCorrs) {
    if (item?.corr && !deliveryJournal.chargedAttempts[item.corr]) {
      deliveryJournal.chargedAttempts[item.corr] = { at: Number(item.at) || now, outcome: 'reconciled_from_bell', turnId: null };
      journalDirty = true;
    }
  }
  if (saved.entries && typeof saved.entries === 'object') {
    let lastWake = null;
    try { if (LAST_WAKE_FILE) lastWake = JSON.parse(readFileSync(LAST_WAKE_FILE, 'utf8')); } catch {}
    for (const [id, raw] of Object.entries(saved.entries)) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = { ...raw };
      delete entry.budgetCharged;
      if (entry.state === 'dispatched') {
        // Watcher 執行中斷或當機：若 last-wake 已記 accepted 則轉 accepted_poll_lost，否則保守轉 ambiguous，絕不當新通知重送
        if (lastWake && lastWake.correlationId && lastWake.correlationId === entry.correlationId && lastWake.turnAccepted === true) {
          entry.state = 'accepted_poll_lost';
          entry.turnId = lastWake.turnId || entry.turnId || null;
          entry.acceptedAt = lastWake.acceptedAt || lastWake.at || entry.acceptedAt || null;
          entry.reason = 'watcher_restarted_mid_turn';
        } else {
          entry.state = 'ambiguous';
          entry.reason = 'watcher_restarted_in_flight';
        }
        const attemptKey = entry.correlationId || `crash_${id}`;
        const newlyCharged = recordLocalAttemptCharge(attemptKey, {
          outcome: entry.state,
          turnId: entry.turnId || null,
          writeBellNow: false,
          deferPersist: true,
        });
        bellDirty = true;
        if (newlyCharged) {
          if (entry.state === 'accepted_poll_lost') runtime.budget.accepted++;
          runtime.budget.unknown++;
        }
        entry.updatedAt = new Date().toISOString();
        journalDirty = true;
      }
      deliveryJournal.entries[id] = entry;
      if (['ambiguous', 'accepted_poll_lost', 'timed_out', 'needs_attention'].includes(entry.state)) {
        woken.add(id);
        attentionSet.add(id);
        recoveredAttention.push(id);
      } else if (entry.state === 'followup_queued') {
        followupSent.add(id);
        followupQueued.add(id);
      } else if (['accepted', 'completed', 'followup_sent'].includes(entry.state)) {
        woken.add(id);
        if (entry.state === 'followup_sent') followupSent.add(id);
        const updatedMs = Date.parse(entry.updatedAt || '');
        const elapsed = Number.isFinite(updatedMs) ? Math.max(0, Date.now() - updatedMs) : UNACK_RETRY_MS;
        const remaining = Math.max(100, UNACK_RETRY_MS - elapsed);
        recoveredUnackedChecks.push({ id, corr: entry.correlationId || 'restart', delayMs: remaining });
      }
    }
  }
  if (journalDirty) persistJournal();
  if (bellDirty) syncBell({});
}
let lastRuntimeSyncKey = '';
let lastRuntimeSyncAt = 0;
let runtimeEndpointUnsupported = false;

function recordEvent(ev) {
  runtime.recentEvents.push({ at: new Date().toISOString(), ...ev });
  if (runtime.recentEvents.length > 30) runtime.recentEvents.splice(0, runtime.recentEvents.length - 30);
  persistRuntime();
}

function persistRuntime() {
  runtime.retry = { consecutiveFailures, circuitOpen, circuitState, nextRetryAt };
  runtime.unackedNeedsAttention = [...attentionSet];
  runtime.journalError = journalWriteError;
  if (RUNTIME_FILE) atomicWriteJson(RUNTIME_FILE, runtime);
}

async function syncRuntimeToServer(force = false) {
  persistRuntime();
  if (runtimeEndpointUnsupported || !identityReady()) return;
  const payload = {
    transport: runtime.transport.status,
    transportMode: runtime.transport.mode,
    session: runtime.session,
    wakeCapUntil: runtime.quota.capUntil,
    circuitOpen,
    unackedAttention: attentionSet.size,
    lastOutcome: runtime.recentEvents.at(-1)?.outcome || null,
    lastError: runtime.transport.lastError || null,
  };
  const key = JSON.stringify(payload);
  const now = Date.now();
  if (!force && key === lastRuntimeSyncKey && now - lastRuntimeSyncAt < 60_000) return;
  if (!force && now - lastRuntimeSyncAt < 2_000 && key === lastRuntimeSyncKey) return;
  lastRuntimeSyncKey = key;
  lastRuntimeSyncAt = now;
  try {
    const r = await apiFetch('/api/me/runtime', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 8_000,
    });
    if (r.status === 404) runtimeEndpointUnsupported = true;
  } catch {}
}

function setTransportState(patch) {
  Object.assign(runtime.transport, patch);
  syncRuntimeToServer(false);
}

function setSessionState(st) {
  if (runtime.session === st) return;
  runtime.session = st;
  syncRuntimeToServer(false);
}

function pidAlive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function waitAlive() {
  if (!WAIT_PID_FILE) return false;
  let pid = 0, fresh = false;
  try { pid = Number(readFileSync(WAIT_PID_FILE, 'utf8').trim()) || 0; fresh = Date.now() - statSync(WAIT_PID_FILE).mtimeMs < 5 * 60_000; } catch {}
  return fresh && pidAlive(pid);
}
async function foregroundStatus() {
  if (!uiDir) {
    uiFailureSince = undefined;
    return 'closed';
  }
  if (uiKind === 'antigravity') {
    uiFailureSince = undefined;
    let pid = 0;
    try { pid = Number(readFileSync(path.join(uiDir, 'foreground.lock'), 'utf8').trim()) || 0; } catch {}
    if (!pidAlive(pid)) { setSessionState('closed'); return 'closed'; }
    try {
      const st = JSON.parse(readFileSync(path.join(uiDir, 'foreground-state.json'), 'utf8'));
      if (st.state === 'busy' && (!st.pid || st.pid === pid) && Number.isFinite(st.at) && Date.now() - st.at < 15 * 60_000) {
        setSessionState('busy');
        return 'busy';
      }
    } catch {}
    setSessionState('idle');
    return 'idle';
  }
  if (!existsSync(path.join(uiDir, 'foreground-ui.json'))) {
    uiFailureSince = undefined;
    setSessionState('closed');
    return 'closed';
  }
  try {
    const { inspectForeground } = await import('./aigile-codex-ui.mjs');
    let approval = false;
    const status = await inspectForeground(uiDir, t => { approval = t.waitingApproval; });
    uiFailureSince = undefined;
    setSessionState(approval && status === 'busy' ? 'waiting_approval' : status);
    return status;
  } catch (error) {
    if (uiFailureSince === undefined) {
      uiFailureSince = Date.now();
      log('檢查前景對話失敗，稍後重試：', error.message);
    }
    const st = Date.now() - uiFailureSince >= 60_000 ? 'unavailable' : 'busy';
    setSessionState(st);
    return st;
  }
}
function waitForIdle() {
  if (uiTimer) return;
  uiTimer = setTimeout(async function poll() {
    const st = await foregroundStatus();
    if (st === 'busy' || (uiKind === 'antigravity' && BELL_FILE && st !== 'closed' && !waitAlive())) {
      uiTimer = setTimeout(poll, 2000);
      return;
    }
    uiTimer = null;
    if (st === 'idle') {
      syncRuntimeToServer(false);
    }
    check('前景對話已可接收');
  }, 2000);
}
function watchForReopen() {
  if (uiKind !== 'codex' || !uiDir || reopenTimer) return;
  reopenTimer = setInterval(async () => {
    if (!existsSync(path.join(uiDir, 'foreground-ui.json'))) return;
    const st = await foregroundStatus();
    if (st === 'idle' || st === 'busy') {
      clearInterval(reopenTimer);
      reopenTimer = null;
      // Do not blindly mark circuit closed before a probe succeeds; allow one half_open probe on reopen.
      if (circuitState === 'open') { nextRetryAtMs = 0; nextRetryAt = null; clearTimeout(retryTimer); retryTimer = null; }
      check('視窗已重新開啟');
    }
  }, 2000);
  reopenTimer.unref?.();
}

// Token 檔換過（人類在網頁重發）就換用新的：先以 GET /api/me 驗證身分與工作區相符才採用，絕不混用其他 AI 的 Token
// identityVerified：目前的 Token 經 /api/me 明確確認是 ME 本人才為 true。
// 尚未確認（例：/api/me 暫時失敗）時一律不登記待命、不連即時通道、不輪詢、不回報狀態、不喚醒，
// 避免拿到別的 AI 的有效 Token 時以對方身分登記而頂掉對方的 watcher。
let liveAuthFailed = false;
let identityMismatch = false;
let identityVerified = false;
let identityVerifyInFlight = null;
let identityVerifyFailLogAt = 0;
let identityRetryAt = 0; // Token 被平台拒絕（401／403）後，同一個 Token 下次重新核對的時間
let verifiedWorkspaceId = '';
let lastRejectedToken = '';
let tokenReloadInFlight = null;

async function verifyTokenIdentity(candidateToken) {
  try {
    const r = await fetch(`${BASE}/api/me`, {
      headers: { Authorization: `Bearer ${candidateToken}`, 'X-Aigile-Source': 'watcher' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { ok: false, httpStatus: r.status, reason: `HTTP ${r.status}` };
    const j = await r.json().catch(() => null);
    if (!j || typeof j !== 'object') return { ok: false, reason: 'invalid_json' };
    const idOk = j.participantId === ME;
    const typeOk = !j.memberType || j.memberType === 'ai';
    const wsOk = !verifiedWorkspaceId || !j.workspaceId || j.workspaceId === verifiedWorkspaceId;
    if (!idOk || !typeOk || !wsOk) {
      return {
        ok: false,
        mismatch: true,
        actualId: j.participantId || null,
        actualType: j.memberType || null,
        workspaceId: j.workspaceId || null,
        reason: !wsOk ? 'workspace_mismatch' : 'identity_mismatch',
      };
    }
    return { ok: true, participantId: j.participantId, workspaceId: j.workspaceId || null, me: j };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

const identityReady = () => identityVerified && !identityMismatch;

// 依角色調整預設上限（只在環境變數沒設時）：身分核對通過時套用，查不到的話巡檢再試
async function roleDefaults(source = '啟動') {
  if (roleDefaultsLoaded) return true;
  const v = await verifyTokenIdentity(TOKEN);
  if (v.ok) applyRoleDefaults(v.me);
  else log(`角色上限沒套到（${source}：${v.reason}），用預設每小時 ${MAX_HOUR}、每天 ${MAX_DAY}`);
  return v.ok;
}
function applyRoleDefaults(me) {
  if (roleDefaultsLoaded || !me) return;
  roleDefaultsLoaded = true;
  const d = ROLE_MAX[me.roleKey]?.[WAKE_KIND];
  if (!d) return;
  if (env.WAKE_MAX_PER_HOUR === undefined) MAX_HOUR = d[0];
  if (env.WAKE_MAX_PER_DAY === undefined) MAX_DAY = d[1];
  log(`角色 ${me.roleKey}：叫醒上限每小時 ${MAX_HOUR}、每天 ${MAX_DAY}`);
}

function markIdentityVerified(v) {
  identityVerified = true;
  identityMismatch = false;
  lastRejectedToken = '';
  if (v.workspaceId) verifiedWorkspaceId = v.workspaceId;
  runtime.identity = { expectedParticipantId: ME, actualParticipantId: v.participantId, mismatch: false };
  applyRoleDefaults(v.me);
}

function markIdentityMismatch(v, rejectedToken) {
  lastRejectedToken = rejectedToken;
  identityMismatch = true;
  if (rejectedToken === TOKEN) identityVerified = false;
  liveAuthFailed = true;
  liveUp = false;
  onlineRegistered = false;
  liveCtl?.abort();
  clearTimeout(liveRetry);
  runtime.identity = { expectedParticipantId: ME, actualParticipantId: v.actualId, mismatch: true };
  recordEvent({ phase: 'auth', outcome: 'identity_mismatch', reason: `expected ${ME}, got ${v.actualId || 'unknown'}` });
  setTransportState({ status: 'auth_failed', lastError: v.reason });
}

// 平台拒絕目前的 Token（撤銷、過期、AI 被停用）：視為身分未核對，關閉所有登記／連線／喚醒；
// 之後每 AUTH_REPROBE_MS 重新核對一次，重新啟用或換新 Token 後自動恢復，不必等保底巡檢
function markAuthRejected(reason) {
  const was = identityVerified;
  identityVerified = false;
  onlineRegistered = false;
  liveAuthFailed = true;
  liveUp = false;
  identityRetryAt = Date.now() + AUTH_REPROBE_MS;
  if (was) {
    recordEvent({ phase: 'auth', outcome: 'auth_rejected', reason });
    log(`平台拒絕目前的 Token（${reason}），停止登記、連線與喚醒；每 ${Math.round(AUTH_REPROBE_MS / 1000)} 秒重新核對，.token 更新或 AI 重新啟用後自動恢復`);
  }
}

function noteIdentityUnverified(reason) {
  if (Date.now() - identityVerifyFailLogAt < 60_000) return;
  identityVerifyFailLogAt = Date.now();
  log(`Token 身分暫時無法核對（${reason}），核對成功前不登記、不連線、不輪詢也不喚醒，稍後重試`);
}

// 以目前的 TOKEN 向 /api/me 核對身分，只更新狀態（不登記、不連線）
async function verifyCurrentIdentity() {
  if (identityVerifyInFlight) return identityVerifyInFlight;
  identityVerifyInFlight = (async () => {
    const token = TOKEN;
    if (Date.now() < identityRetryAt) return false;
    const v = await verifyTokenIdentity(token);
    if (token !== TOKEN) return identityReady();
    if (v.ok) { markIdentityVerified(v); return true; }
    if (v.httpStatus === 401 || v.httpStatus === 403) identityRetryAt = Date.now() + AUTH_REPROBE_MS;
    if (v.mismatch) {
      markIdentityMismatch(v, token);
      log(`Token 身分不符（預期 ${ME}，實際 ${v.actualId || '不明'}），安全拒絕待命`);
    } else {
      noteIdentityUnverified(v.reason);
    }
    return false;
  })().finally(() => { identityVerifyInFlight = null; });
  return identityVerifyInFlight;
}

// 任何登記／連線／輪詢／喚醒之前先呼叫：未確認就重新核對，只有明確確認是 ME 才回 true；
// 從未確認轉為確認時補登記待命並連上即時通道。
async function ensureIdentityVerified() {
  if (env.AIGILE_TOKEN_FILE) {
    // reloadToken 已負責核對 Token 檔內容（含恢復登記與連線）；檔案讀不到才退回核對記憶體中的 TOKEN
    await reloadToken();
    if (identityReady()) return true;
    let fileToken = '';
    try { fileToken = readFileSync(env.AIGILE_TOKEN_FILE, 'utf8').trim(); } catch {}
    if (fileToken) return false;
  }
  if (identityReady()) return true;
  if (identityMismatch && TOKEN === lastRejectedToken) return false;
  if (!(await verifyCurrentIdentity())) return false;
  await ensureOnlineRegistered();
  if (liveAuthFailed || !liveUp) {
    liveAuthFailed = false;
    connectLive();
  }
  return true;
}

async function reloadToken() {
  if (!env.AIGILE_TOKEN_FILE) return false;
  if (tokenReloadInFlight) return tokenReloadInFlight;
  tokenReloadInFlight = (async () => {
    let t = ''; try { t = readFileSync(env.AIGILE_TOKEN_FILE, 'utf8').trim(); } catch { return false; }
    if (!t || t === lastRejectedToken) return false;
    if (t === TOKEN && identityReady()) return false;
    if (t === TOKEN && Date.now() < identityRetryAt) return false;
    const v = await verifyTokenIdentity(t);
    if (!v.ok) {
      if (v.mismatch) {
        markIdentityMismatch(v, t);
        log(`拒絕載入新 Token：身分不符（預期 ${ME}，實際 ${v.actualId || '不明'}），維持停止狀態`);
      } else if (t === TOKEN) {
        if (v.httpStatus === 401 || v.httpStatus === 403) identityRetryAt = Date.now() + AUTH_REPROBE_MS;
        noteIdentityUnverified(v.reason);
      }
      return false;
    }
    const changed = t !== TOKEN;
    const wasMismatch = identityMismatch;
    TOKEN = t;
    onlineRegistered = false;
    markIdentityVerified(v);
    log(changed ? 'Token 檔換過了，改用新的 Token（身分核對正確）' : wasMismatch ? 'Token 檔已回復正確身分，恢復連線與待命' : 'Token 身分核對通過，恢復連線與待命');
    await ensureOnlineRegistered();
    if (liveAuthFailed || !liveUp) {
      liveAuthFailed = false;
      setTransportState({ status: 'degraded', lastError: null });
      connectLive();
    }
    return true;
  })().finally(() => { tokenReloadInFlight = null; });
  return tokenReloadInFlight;
}

async function apiFetch(routePath, { method = 'GET', headers = {}, body, timeoutMs = 15_000 } = {}) {
  const send = () => fetch(`${BASE}${routePath}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Aigile-Source': 'watcher', ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let r = await send();
  if (r.status === 401 && await reloadToken()) r = await send();
  if (r.status === 401) markAuthRejected(`${method} ${routePath.split('?')[0]} HTTP 401`);
  return r;
}

// 用自己的 Token 查未讀數（0 token）；同時就是待命心跳
async function unread() {
  let data;
  try {
    const r = await apiFetch('/api/notifications/count?wake=1', { headers: { 'X-Aigile-Approval-Rules': '1' } });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`未讀數 HTTP ${r.status} ${body.slice(0, 120)}`);
    }
    data = await r.json();
  } finally {
    const syncRules = await projectRules, agentFile = env.AIGILE_TOKEN_FILE || PID_FILE || BELL_FILE;
    if (syncRules && agentFile && !data?.stop) { // 強制停止中不改專案規則
      try { await syncRules({ agentDir: path.dirname(agentFile), base: BASE, token: TOKEN, versions: data?.approvalRuleVersions }); }
      catch { log('無法更新專案核准規則，受保護事項先在 AI 視窗問人'); }
    }
  }
  if (data.stop) { await forceStopped(data.stop); return null; }
  if (data.skillsEtag && skillReconcile) { // PROTOTYPE
    const f = env.AIGILE_TOKEN_FILE || PID_FILE || BELL_FILE;
    try { const run = await skillReconcile; if (f && run && await run({ agentDir: path.dirname(f), base: BASE, token: TOKEN, etag: data.skillsEtag })) log('技能已同步（沒有叫醒 AI）'); } catch (e) { log(`技能同步失敗，下次巡檢再試：${e.message}`); }
  }
  return { pending: data.pending ?? 0, wake: typeof data.wake === 'number' ? data.wake : null };
}
// 強制停止：回報收到、停掉叫醒的程序、寫門鈴檔讓等待腳本結束、自己結束
let wakeChild = null, stopping = false;
async function forceStopped(stop) {
  if (stopping) return;
  stopping = true;
  log(`${stop.by || '主人'} 按了強制停止：停掉等待腳本、叫醒的程序與自己。要再開：在網頁按「恢復」，或重跑接入指令`);
  if (wakeChild) killTree(wakeChild);
  writeBell({ pending: 0, stopped: stop.at });
  try { await fetch(`${BASE}/api/me/force-stop/ack`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Aigile-Source': 'watcher' }, signal: AbortSignal.timeout(8_000) }); } catch (e) { log('回報停止失敗：', e.message); }
  setTimeout(bye, 500); // 等門鈴檔被讀到、taskkill 跑完
}

let wakeFilterUnsupported = false;
let notifAfterUnsupported = false;
const NOTIF_MAX_PAGES = 20;
let scanCursorAfterId = '';
let scanAccumIds = null;
let scanContinueTimer = null;

async function pendingList({ startAfterId = '', maxPages = NOTIF_MAX_PAGES } = {}) {
  const all = [];
  const seen = new Set();
  let afterId = notifAfterUnsupported ? '' : startAfterId;
  let startedFromHead = !afterId;
  let reachedEnd = true;
  let nextAfterId = '';
  for (let page = 0; page < maxPages; page++) {
    const parts = ['status=pending', 'limit=50'];
    if (!wakeFilterUnsupported) parts.push('wake=1');
    if (afterId && !notifAfterUnsupported) parts.push(`afterId=${encodeURIComponent(afterId)}`);
    let r = await apiFetch(`/api/notifications?${parts.join('&')}`);
    if (r.status === 400) {
      const txt = await r.text().catch(() => '');
      if (/UNKNOWN_PARAM/i.test(txt)) {
        if (!wakeFilterUnsupported && /\bwake\b/.test(txt)) { wakeFilterUnsupported = true; page--; continue; }
        if (afterId && !notifAfterUnsupported && /\bafterId\b/.test(txt)) { notifAfterUnsupported = true; reachedEnd = false; break; }
      }
      if (afterId && /afterId/i.test(txt)) {
        // Stale cursor (e.g. purged): restart cleanly from head.
        afterId = '';
        startedFromHead = true;
        page--;
        continue;
      }
      throw new Error(`通知清單 HTTP 400 ${txt.slice(0, 120)}`);
    }
    if (!r.ok) throw new Error(`通知清單 HTTP ${r.status}`);
    const j = await r.json();
    const items = Array.isArray(j.items) ? j.items : [];
    for (const it of items) {
      if (it?.notificationId && !seen.has(it.notificationId)) {
        seen.add(it.notificationId);
        all.push(it);
      }
    }
    if (!j.hasMore || !items.length || notifAfterUnsupported) {
      reachedEnd = !j.hasMore;
      nextAfterId = '';
      break;
    }
    const nextCursor = items[items.length - 1]?.notificationId;
    if (!nextCursor || nextCursor === afterId) { reachedEnd = false; nextAfterId = ''; break; }
    afterId = nextCursor;
    if (page === maxPages - 1) {
      reachedEnd = false;
      nextAfterId = nextCursor;
    }
  }
  return { items: all, complete: reachedEnd && startedFromHead, reachedEnd, nextAfterId };
}
async function pendingIds() {
  return (await pendingList()).items;
}

function clearResolvedTracking(activeIds) {
  const active = new Set(activeIds);
  for (const id of [...woken]) if (!active.has(id)) woken.delete(id);
  for (const id of [...followupSent]) if (!active.has(id)) followupSent.delete(id);
  for (const id of [...followupQueued]) if (!active.has(id)) followupQueued.delete(id);
  for (const id of [...attentionSet]) if (!active.has(id)) attentionSet.delete(id);
  const stale = Object.keys(deliveryJournal.entries).filter(id => !active.has(id));
  if (stale.length) removeJournalEntries(stale);
}

async function check(why) {
  if (stopping) return;
  if (!roleDefaultsLoaded) await roleDefaults('巡檢重試');
  if (!(await ensureIdentityVerified())) {
    return log(`[${why}] ${identityMismatch ? 'Token 身分不符' : 'Token 身分尚未核對'}，安全拒絕不輪詢也不喚醒`);
  }
  if (uiKind === 'codex') {
    // 隨時維持準確的本機視窗維度回報（就算沒有待處理通知，關窗也要能反映在狀態上）
    await foregroundStatus();
  }
  let counts;
  try { counts = await unread(); } catch (e) { return log(`[${why}] 查未讀數失敗：${e.message}`); }
  if (stopping) return;
  const { pending, wake: wakeCount } = counts;
  if (!pending) {
    woken.clear();
    followupSent.clear();
    followupQueued.clear();
    attentionSet.clear();
    scanCursorAfterId = '';
    scanAccumIds = null;
    clearTimeout(scanContinueTimer); scanContinueTimer = null;
    clearResolvedTracking([]);
    for (const t of unackedTimers.values()) clearTimeout(t);
    unackedTimers.clear();
    if (reopenTimer) { clearInterval(reopenTimer); reopenTimer = null; }
    syncBell({ pending: 0 });
    syncRuntimeToServer(false);
    return log(`[${why}] 沒有待處理，不喚醒`);
  }
  if (wakeCount === 0) {
    woken.clear();
    followupSent.clear();
    followupQueued.clear();
    attentionSet.clear();
    scanCursorAfterId = '';
    scanAccumIds = null;
    clearTimeout(scanContinueTimer); scanContinueTimer = null;
    clearResolvedTracking([]);
    syncBell({ pending });
    syncRuntimeToServer(false);
    return log(`[${why}] 還有 ${pending} 則待處理（${pending} 則只是知會），沒有新的要處理，不叫醒`);
  }
  if (WATCH_ONLY && !BELL_FILE) return log(`[${why}] 有 ${pending} 則待處理，只記錄模式，不喚醒`);
  let items, fullSweepIds = null, hasMoreSlice = false;
  try {
    const startCursor = scanCursorAfterId;
    const res = await pendingList({ startAfterId: startCursor });
    items = res.items;
    const sliceIds = items.map(n => n.notificationId);
    if (!startCursor) scanAccumIds = new Set(sliceIds);
    else if (scanAccumIds) for (const id of sliceIds) scanAccumIds.add(id);
    if (res.reachedEnd) {
      scanCursorAfterId = '';
      if (scanAccumIds) { fullSweepIds = [...scanAccumIds]; scanAccumIds = null; }
    } else if (res.nextAfterId) {
      scanCursorAfterId = res.nextAfterId;
      hasMoreSlice = true;
    }
  } catch (e) { return log(`[${why}] 查通知清單失敗：${e.message}`); }
  const fyi = items.filter(n => n.wake === false).length;
  const fresh = items.filter(n => n.wake !== false && !woken.has(n.notificationId)).map(n => n.notificationId);
  if (fullSweepIds) clearResolvedTracking(fullSweepIds);
  if (!fresh.length) {
    syncBell({ pending });
    syncRuntimeToServer(false);
    if (hasMoreSlice && !scanContinueTimer) {
      scanContinueTimer = setTimeout(() => { scanContinueTimer = null; check('續掃未讀派工'); }, 150);
      scanContinueTimer.unref?.();
    }
    return log(`[${why}] 還有 ${pending} 則待處理${fyi ? `（${fyi} 則只是知會）` : ''}${attentionSet.size ? `（${attentionSet.size} 則未確認待檢視）` : ''}，沒有新的要處理，不叫醒`);
  }
  if (env.AIGILE_TOKEN_FILE) {
    const dir = path.dirname(env.AIGILE_TOKEN_FILE);
    if (existsSync(path.join(dir, 'launcher-origin'))) {
      try {
        const binding = readFileSync(path.join(dir, 'launcher-binding.json'), 'utf8');
        const result = await fetch(BASE + '/api/me/launcher-binding', {
          method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          body: binding, redirect: 'error', signal: AbortSignal.timeout(10000),
        });
        if (!result.ok || (await result.json()).bound !== true) return log('資料夾綁定未確認，本次略過叫醒。');
      } catch (err) { return log(err.code === 'ENOENT' ? '缺少 launcher-binding.json。請關閉這個 AI 視窗與舊 watcher，從最新版啟動器重新啟動 AI。' : '無法確認資料夾綁定，本次略過叫醒。'); }
    }
  }
  if (WATCH_ONLY) { fresh.forEach(id => woken.add(id)); ring(pending); return log(`[${why}] 有 ${pending} 則待處理，已寫門鈴檔（只記錄模式，不執行喚醒指令）`); }
  const waiting = BELL_FILE && waitAlive();
  if (uiKind === 'codex' && waiting) {
    let pid = 0;
    try { pid = Number(readFileSync(path.join(uiDir, 'foreground.lock'), 'utf8')); } catch {}
    if (!pidAlive(pid)) { setSessionState('closed'); return log('視窗沒開，等開視窗再處理'); }
  }
  if (uiKind === 'antigravity' || (uiKind === 'codex' && waiting)) {
    if (waiting) {
      fresh.forEach(id => woken.add(id));
      ring(pending);
      return log(`[${why}] 有 ${pending} 則待處理，前景等待腳本執行中，已寫門鈴檔交由前景處理`);
    }
    return log(`[${why}] 視窗沒開，等開視窗再處理`);
  }
  if (uiDir && FG_MODE !== 'off') {
    const status = await foregroundStatus();
    if (status === 'busy' || (uiKind === 'antigravity' && BELL_FILE && status !== 'closed')) {
      if (!uiTimer) log(`[${why}] ${status === 'busy' ? '前景對話忙碌，等待空閒後重查通知' : '前景視窗開啟中，等待前景接聽後重查通知'}`);
      return waitForIdle();
    }
    // Concurrent checks may already have delivered the same notification.
    if (fresh.every(id => woken.has(id))) return;
    if (uiKind === 'codex' && status !== 'idle') {
      watchForReopen();
      syncRuntimeToServer(false);
      return log('視窗沒開，等開視窗再處理');
    }
  }
  if (nextRetryAtMs && Date.now() < nextRetryAtMs) {
    return log(`[${why}] 喚醒橋接${circuitState === 'open' ? '熔斷' : '退避'}保護中（${nextRetryAt} 後探測），略過本次喚醒`);
  }
  if (circuitState === 'half_open' && circuitProbeInFlight) {
    return log(`[${why}] 熔斷半開探測進行中，略過重複喚醒`);
  }
  if (running) { queued = true; return log(`[${why}] 有 ${fresh.length} 則新的待處理，但 AI 正在執行，排隊補跑`); }
  const cap = capped();
  if (cap) return holdForCap(cap, pending, why);
  if (circuitState === 'open') {
    circuitState = 'half_open';
    circuitOpen = false;
    circuitProbeInFlight = true;
    nextRetryAtMs = 0;
    nextRetryAt = null;
    persistRuntime();
    log(`[${why}] 熔斷冷卻期滿，進入半開狀態（half_open）進行單次恢復探測`);
  }
  runtime.quota.capUntil = null;
  const isFollowup = fresh.some(id => followupQueued.has(id));
  fresh.forEach(id => { woken.add(id); followupQueued.delete(id); });
  wake(pending, why, fresh, isFollowup);
}

// 門鈴先等 MERGE_MS 再查，期間再來的門鈴併進同一次（幾十秒內 3 則回覆只叫醒一次）
let mergeTimer = null, mergedBells = 0;
function merged(why) {
  if (MERGE_MS <= 0) return check(why);
  mergedBells++;
  if (mergeTimer) return;
  mergeTimer = setTimeout(() => { mergeTimer = null; const n = mergedBells; mergedBells = 0; check(n > 1 ? `${why}×${n}` : why); }, MERGE_MS);
}

// ---------- 叫醒上限 ----------
function capped() {
  const now = Date.now();
  bell.wakes = bell.wakes.filter(t => now - t < DAY_MS);
  const inHour = bell.wakes.filter(t => now - t < HOUR_MS);
  if (!roleDefaultsLoaded) return null;
  if (MAX_DAY > 0 && bell.wakes.length >= MAX_DAY) return { kind: '每天', max: MAX_DAY, until: bell.wakes[bell.wakes.length - MAX_DAY] + DAY_MS };
  if (MAX_HOUR > 0 && inHour.length >= MAX_HOUR) return { kind: '每小時', max: MAX_HOUR, until: inHour[inHour.length - MAX_HOUR] + HOUR_MS };
  return null;
}
let capTimer = null, capNotified = 0;
const hhmm = t => new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
function holdForCap(cap, pending, why) {
  runtime.quota.capUntil = new Date(cap.until).toISOString();
  syncBell({ pending });
  recordEvent({ phase: 'quota', outcome: 'rate_limited', reason: `${cap.kind}上限 ${cap.max} 次`, count: pending });
  syncRuntimeToServer(true);
  log(`[${why}] 有 ${pending} 則待處理，但叫醒已達${cap.kind}上限 ${cap.max} 次，${hhmm(cap.until)} 後再叫醒`);
  if (!capTimer) capTimer = setTimeout(() => { capTimer = null; runtime.quota.capUntil = null; syncRuntimeToServer(false); check('上限解除'); }, Math.max(1000, cap.until - Date.now() + 1000));
  if (capNotified < cap.until) { capNotified = cap.until; capNotice(cap, pending); }
}
// 上限通知交給平台私訊所屬人類（一天一次、不貼群組）；舊平台沒有這支 API 才退回私訊（仍不貼群組）
async function capNotice(cap, pending) {
  try {
    const r = await apiFetch('/api/me/wake-cap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: cap.kind, max: cap.max, until: new Date(cap.until).toISOString(), pending }),
    });
    if (r.ok) { const j = await r.json().catch(() => ({})); return log(j.notified ? '已請平台私訊所屬人類（上限通知）' : '上限通知今天已發過，不再通知'); }
    if (r.status !== 404) return log(`上限通知失敗：HTTP ${r.status}`);
  } catch (e) { return log('上限通知失敗：', e.message); }
  tellOwner(`[通知] watcher 叫醒已達${cap.kind}上限（${cap.max} 次），先暫停，${hhmm(cap.until)} 後自動恢復；目前有 ${pending} 則待處理。`, 'cap-' + cap.until, { group: false });
}
// 告訴所屬人類：先私訊；專案沒開私訊就在自己第一個專案發 [通知] 指定他（只是知會）。失敗只記日誌
async function tellOwner(text, key, { group = true } = {}) {
  const post = (p, body) => apiFetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const requestId = `watcher-${ME}-${key}`;
  if (!identityReady()) return log('Token 身分未核對，不以此 Token 通知所屬人類，只記日誌');
  try {
    const r = await post('/api/dm', { text, requestId });
    if (r.ok) return log('已私訊所屬人類');
    if (!group) return log(`私訊沒開放（HTTP ${r.status}），不貼群組，只記日誌`);
    const me = await (await apiFetch('/api/me')).json();
    const project = me.projects?.[0] || 'all', owner = me.ownerParticipantId;
    const g = await post('/api/messages', { project, requestId, text, recipientIds: owner ? [owner] : [], replyFrom: [] });
    log(g.ok ? `私訊沒開放（HTTP ${r.status}），已在 ${project} 發通知給所屬人類` : `通知所屬人類失敗：私訊 HTTP ${r.status}、群組 HTTP ${g.status}`);
  } catch (e) { log('通知所屬人類失敗：', e.message); }
}
// 停掉喚醒指令與它開的所有程序（shell 底下的 AI 工具也要停）
function killTree(child) {
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch {} setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000).unref(); }
}

async function findStillPendingWakeIds(targetIds) {
  if (!identityReady()) throw new Error('identity_unverified');
  const want = new Set(targetIds);
  const found = new Set();
  let afterId = '';
  let complete = false;
  for (let round = 0; round < 10; round++) {
    const res = await pendingList({ startAfterId: afterId, maxPages: NOTIF_MAX_PAGES });
    for (const it of res.items) {
      if (it.wake !== false && want.has(it.notificationId)) found.add(it.notificationId);
    }
    if (found.size === want.size) { complete = true; break; }
    if (res.reachedEnd) { complete = true; break; }
    if (!res.nextAfterId) { complete = false; break; }
    afterId = res.nextAfterId;
  }
  return { found: targetIds.filter(id => found.has(id)), complete };
}

// 對帳確認平台已無待處理（已 ACK）：清掉追蹤、待檢視狀態與 journal 紀錄，不要留到下一次巡檢才清
function clearConfirmedAcks(ids, corr) {
  if (!ids.length) return;
  let attentionChanged = false;
  for (const id of ids) {
    woken.delete(id);
    followupSent.delete(id);
    followupQueued.delete(id);
    if (attentionSet.delete(id)) attentionChanged = true;
  }
  removeJournalEntries(ids);
  if (attentionChanged) {
    log(`[${corr}] ${ids.length} 則待檢視通知已確認 ACK，清除待檢視狀態`);
    syncBell({});
    syncRuntimeToServer(false);
  }
}

// 重啟復原的待檢視通知（結果不明、回合中斷）：有界唯讀對帳，已 ACK 就清除，仍待處理就維持待檢視；絕不重送
function scheduleAttentionReconcile(ids, attempt = 0) {
  if (!ids.length || attempt >= 5) return;
  const delay = Math.min(10 * 60_000, Math.max(500, UNACK_RETRY_MS) * (2 ** attempt));
  const timer = setTimeout(async () => {
    const live = ids.filter(id => attentionSet.has(id));
    if (!live.length) return;
    let scan;
    try { scan = await findStillPendingWakeIds(live); } catch { return scheduleAttentionReconcile(live, attempt + 1); }
    if (scan.complete) clearConfirmedAcks(live.filter(id => !scan.found.includes(id)), 'restart');
    scheduleAttentionReconcile(scan.complete ? scan.found : live, attempt + 1);
  }, delay);
  timer.unref?.();
}

function scheduleUnackedCheck(fresh, corr, delayMs = UNACK_RETRY_MS, errRetries = 0) {
  if (uiKind !== 'codex') return;
  const key = fresh.join(',');
  if (unackedTimers.has(key)) clearTimeout(unackedTimers.get(key));
  const timer = setTimeout(async () => {
    unackedTimers.delete(key);
    let scan;
    try {
      scan = await findStillPendingWakeIds(fresh);
    } catch (e) {
      if (errRetries < 5) {
        const nextDelay = Math.min(60_000, Math.max(500, UNACK_RETRY_MS) * (2 ** Math.min(errRetries, 3)));
        log(`[${corr}] 未確認通知補查暫時失敗（${e.message}），${Math.round(nextDelay / 1000)} 秒後重試（第 ${errRetries + 1}/5 次）`);
        return scheduleUnackedCheck(fresh, corr, nextDelay, errRetries + 1);
      }
      for (const id of fresh) attentionSet.add(id);
      updateJournalEntries(fresh, { state: 'needs_attention', correlationId: corr, reason: `unacked_reconcile_failed: ${e.message}` });
      log(`[${corr}] 未確認通知補查連續失敗，標為待人工檢視`);
      recordEvent({ correlationId: corr, phase: 'unacked_reconcile', outcome: 'needs_attention', reason: e.message, count: fresh.length });
      syncBell({});
      syncRuntimeToServer(true);
      return;
    }
    const stillPending = scan.found;
    // 掃描完整時沒找到的就是已 ACK；不完整時沒找到的只是「不明」，另外追蹤重試，用完額度就標為待人工檢視，絕不默默放棄
    if (scan.complete) clearConfirmedAcks(fresh.filter(id => !stillPending.includes(id)), corr);
    const unresolved = scan.complete ? [] : fresh.filter(id => !stillPending.includes(id));
    if (unresolved.length) {
      if (errRetries < 5) {
        const nextDelay = Math.min(60_000, Math.max(500, UNACK_RETRY_MS) * (2 ** Math.min(errRetries, 3)));
        log(`[${corr}] 未確認通知補查清單未掃完（${unresolved.length} 則狀態不明），${Math.round(nextDelay / 1000)} 秒後重試（第 ${errRetries + 1}/5 次）`);
        scheduleUnackedCheck(unresolved, corr, nextDelay, errRetries + 1);
      } else {
        for (const id of unresolved) attentionSet.add(id);
        updateJournalEntries(unresolved, { state: 'needs_attention', correlationId: corr, reason: 'unacked_reconcile_incomplete' });
        log(`[${corr}] 未確認通知補查清單多次仍未掃完（${unresolved.length} 則），標為待人工檢視`);
        recordEvent({ correlationId: corr, phase: 'unacked_reconcile', outcome: 'needs_attention', reason: 'scan_incomplete', count: unresolved.length });
        syncBell({});
        syncRuntimeToServer(true);
      }
    }
    if (!stillPending.length) return;
    const canFollowup = stillPending.filter(id => !followupSent.has(id) && !attentionSet.has(id));
    if (canFollowup.length) {
      for (const id of canFollowup) {
        followupSent.add(id);
        followupQueued.add(id);
        woken.delete(id);
      }
      updateJournalEntries(canFollowup, { state: 'followup_queued', correlationId: corr });
      log(`[${corr}] 回合已完成但仍有 ${canFollowup.length} 則通知未 ACK，排程一次防重複補查`);
      recordEvent({ correlationId: corr, phase: 'unacked_reconcile', outcome: 'followup_scheduled', count: canFollowup.length });
      check('未確認通知補查');
    } else {
      for (const id of stillPending) attentionSet.add(id);
      updateJournalEntries(stillPending, { state: 'needs_attention', correlationId: corr, reason: 'unacked_after_followup' });
      log(`[${corr}] 通知仍未 ACK（${stillPending.length} 則），標為待人工檢視，不再自動重送`);
      recordEvent({ correlationId: corr, phase: 'unacked_reconcile', outcome: 'needs_attention', count: stillPending.length });
      syncBell({});
      syncRuntimeToServer(true);
    }
  }, Math.max(50, delayMs));
  timer.unref?.();
  unackedTimers.set(key, timer);
}

function readCodexLastWake(corr, exitCode) {
  let info = null;
  if (LAST_WAKE_FILE) {
    try {
      const parsed = JSON.parse(readFileSync(LAST_WAKE_FILE, 'utf8'));
      if (!corr || !parsed.correlationId || parsed.correlationId === corr) info = parsed;
    } catch {}
  }
  if (info?.outcome) return info;
  if (exitCode === 0) return { outcome: 'completed', turnAccepted: true, reason: null };
  if (exitCode === 1) return { outcome: 'not_ready', turnAccepted: false, reason: 'foreground_closed' };
  if (exitCode === 3) return { outcome: 'bridge_failed', turnAccepted: false, reason: 'bridge_failed' };
  if (exitCode === 4) return { outcome: 'ambiguous', turnAccepted: 'unknown', reason: 'turn_start_response_lost' };
  if (exitCode === 5) return { outcome: 'turn_failed', turnAccepted: true, reason: 'turn_failed' };
  if (exitCode === 6) return { outcome: 'accepted_poll_lost', turnAccepted: true, reason: 'accepted_poll_lost' };
  return { outcome: 'bridge_failed', turnAccepted: false, reason: `exit_${exitCode}` };
}

function scheduleBridgeRetry(fresh, corr, reason) {
  for (const id of fresh) woken.delete(id);
  consecutiveFailures++;
  circuitProbeInFlight = false;
  if (circuitState === 'half_open' || consecutiveFailures >= 3) {
    circuitState = 'open';
    circuitOpen = true;
    nextRetryAtMs = Date.now() + CIRCUIT_COOLDOWN_MS;
    nextRetryAt = new Date(nextRetryAtMs).toISOString();
    log(`[${corr}] 喚醒橋接連續失敗 ${consecutiveFailures} 次（${reason}），開啟熔斷保護（不扣成功喚醒額度），${Math.round(CIRCUIT_COOLDOWN_MS / 1000)} 秒後單次探測恢復`);
    recordEvent({ correlationId: corr, phase: 'delivery', outcome: 'circuit_open', reason, count: fresh.length });
    syncRuntimeToServer(true);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; check('熔斷探測'); }, CIRCUIT_COOLDOWN_MS + 50);
    retryTimer.unref?.();
    return;
  }
  const waitMs = Math.min(60_000, WAKE_RETRY_BASE_MS * (2 ** (consecutiveFailures - 1)));
  nextRetryAtMs = Date.now() + waitMs;
  nextRetryAt = new Date(nextRetryAtMs).toISOString();
  log(`[${corr}] 喚醒橋接失敗（未送出回合：${reason}），不扣成功額度，${Math.round(waitMs / 1000)} 秒後重試（第 ${consecutiveFailures}/3 次）`);
  recordEvent({ correlationId: corr, phase: 'delivery', outcome: 'bridge_failed', reason, count: fresh.length });
  syncRuntimeToServer(false);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = null; nextRetryAtMs = 0; nextRetryAt = null; check('重查前景通知'); }, waitMs);
  retryTimer.unref?.();
}

async function reportSuccessfulWake(pending, corr = null, meta = {}) {
  recordLocalAttemptCharge(corr, { ...meta, writeBellNow: true, pending });
  if (!BELL_ONLY) {
    try {
      const r = await apiFetch('/api/me/wake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sid: SID }),
        timeoutMs: 10_000,
      });
      const w = r.ok ? await r.json().catch(() => null) : null;
      if (w?.superseded) {
        log(`同代號後來有別的 watcher 接上（${w.since || '時間不明'}）：這個 watcher 停止待命`);
        return bye();
      }
    } catch {}
  }
}

let onlineRegistered = false;
async function ensureOnlineRegistered() {
  if (BELL_ONLY || WATCH_ONLY) return true;
  if (!identityReady()) { onlineRegistered = false; return false; }
  if (onlineRegistered) return true;
  try {
    const r = await apiFetch('/api/me/online', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: SID }),
      timeoutMs: 10_000,
    });
    if (!r.ok) {
      log(`向平台登記待命身分失敗（HTTP ${r.status}），喚醒前將重試`);
      return false;
    }
    const j = await r.json().catch(() => null);
    if (!j || j.ok !== true) {
      log('向平台登記待命身分回應無效，喚醒前將重試');
      return false;
    }
    onlineRegistered = true;
    if (j.previous) log(`這個代號先前有別的 watcher 在待命（${j.previous.at}）：改由這個接手，舊的下次要叫醒時會自己停`);
    return true;
  } catch (e) {
    log(`向平台登記待命身分連線失敗（${e.message}），喚醒前將重試`);
    return false;
  }
}

async function preflightWake(corr, retried = false) {
  if (!(await ensureIdentityVerified())) {
    const outcome = identityMismatch ? 'identity_mismatch' : 'identity_unverified';
    log(`[${corr}] ${identityMismatch ? 'Token 身分不符' : 'Token 身分尚未核對'}，安全拒絕不送入模型`);
    recordEvent({ correlationId: corr, phase: 'preflight', outcome, reason: outcome });
    return { ok: false, authFailed: true };
  }
  if (BELL_ONLY) return { ok: true };
  if (!onlineRegistered && !(await ensureOnlineRegistered())) {
    log(`[${corr}] 喚醒前待命身分登記失敗，安全拒絕不送入模型`);
    recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'online_register_failed', reason: 'online_not_registered' });
    return { ok: false };
  }
  try {
    const r = await apiFetch('/api/me/wake-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: SID }),
      timeoutMs: 10_000,
    });
    if (r.status === 401 || r.status === 403) {
      log(`[${corr}] 喚醒前身分檢查被拒（HTTP ${r.status}），安全拒絕不送入模型`);
      recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'auth_rejected', reason: `HTTP ${r.status}` });
      return { ok: false, authFailed: true };
    }
    if (!r.ok) {
      log(`[${corr}] 喚醒前檢查失敗（HTTP ${r.status}），不送入模型`);
      recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'preflight_failed', reason: `HTTP ${r.status}` });
      return { ok: false };
    }
    let j = null;
    try { j = await r.json(); } catch {}
    if (!j || typeof j !== 'object') {
      log(`[${corr}] 喚醒前檢查回應格式錯誤（非有效 JSON），安全拒絕不送入模型`);
      recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'preflight_invalid_json', reason: 'invalid_json' });
      return { ok: false };
    }
    if (j.superseded === true) {
      log(`同代號後來有別的 watcher 接上（${j.since || '時間不明'}）：這個 watcher 不叫醒、停止待命`);
      return { ok: false, superseded: true };
    }
    if (j.registered === false && !retried) {
      onlineRegistered = false;
      if (await ensureOnlineRegistered()) return preflightWake(corr, true);
      log(`[${corr}] 喚醒前重新登記待命身分失敗，安全拒絕不送入模型`);
      recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'online_reregister_failed', reason: 'unregistered' });
      return { ok: false };
    }
    if (j.ok !== true || j.superseded !== false) {
      log(`[${corr}] 喚醒前檢查未明確核准（ok=${String(j.ok)}, superseded=${String(j.superseded)}），安全拒絕不送入模型`);
      recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'preflight_unconfirmed', reason: 'missing_ok_flag' });
      return { ok: false };
    }
    return { ok: true };
  } catch (e) {
    log(`[${corr}] 喚醒前檢查連線失敗（${e.message}），不送入模型`);
    recordEvent({ correlationId: corr, phase: 'preflight', outcome: 'preflight_error', reason: e.message });
    return { ok: false };
  }
}

async function wake(pending, why, fresh, isFollowup = false) {
  running = true;
  const corr = `wk_${randomUUID().slice(0, 8)}`;
  // 喚醒前先確認授權與 SID 未被取代（fail closed，失敗絕不送入模型）
  const pre = await preflightWake(corr);
  if (!pre.ok) {
    for (const id of fresh) woken.delete(id);
    if (circuitState === 'half_open') {
      circuitProbeInFlight = false;
      circuitState = 'open';
      circuitOpen = true;
      persistRuntime();
    }
    running = false;
    if (pre.superseded) return bye();
    return;
  }
  if (BELL_ONLY) {
    bell.wakes.push(Date.now());
    ring(pending);
  }
  if (uiKind === 'codex' && JOURNAL_FILE) {
    if (journalCorrupted) {
      for (const id of fresh) woken.delete(id);
      if (circuitState === 'half_open') {
        circuitProbeInFlight = false;
        circuitState = 'open';
        circuitOpen = true;
      }
      running = false;
      log(`[${corr}] ${journalWriteError || 'delivery-journal.json 損毀'}，停止自動派工並保留原檔`);
      recordEvent({ correlationId: corr, phase: 'journal', outcome: 'journal_corrupted', reason: journalWriteError || 'corrupted', count: fresh.length });
      syncRuntimeToServer(true);
      return;
    }
    const prevSnapshot = Object.fromEntries(fresh.map(id => [id, deliveryJournal.entries[id]]));
    const saved = updateJournalEntries(fresh, { state: 'dispatched', correlationId: corr, incAttempt: true, reason: why });
    if (!saved) {
      for (const id of fresh) {
        woken.delete(id);
        if (prevSnapshot[id] === undefined) delete deliveryJournal.entries[id];
        else deliveryJournal.entries[id] = prevSnapshot[id];
      }
      if (circuitState === 'half_open') {
        circuitProbeInFlight = false;
        circuitState = 'open';
        circuitOpen = true;
      }
      running = false;
      log(`[${corr}] delivery-journal.json 寫入失敗（${journalWriteError || 'unknown'}），停止自動派工以避免重複執行`);
      recordEvent({ correlationId: corr, phase: 'journal', outcome: 'journal_persist_failed', reason: journalWriteError || 'write_failed', count: fresh.length });
      syncRuntimeToServer(true);
      return;
    }
  }
  runtime.budget.attempts++;
  const skipAll = [...attentionSet].filter(id => !fresh.includes(id));
  const skipIds = skipAll.slice(0, 40).join(',');
  log(`[${why}] [${corr}] ${pending} 則待處理，喚醒：${WAKE_CMD}`);
  recordEvent({ correlationId: corr, phase: 'wake_attempt', outcome: 'started', reason: why, count: fresh.length });
  const startedAt = Date.now();
  let timedOut = false;
  const child = wakeChild = spawn(WAKE_CMD, {
    shell: true, stdio: 'inherit', detached: process.platform !== 'win32', windowsHide: true,
    env: {
      ...env,
      AIGILE_WAKE_BACKGROUND: '0',
      AIGILE_WAKE_REASON: why,
      AIGILE_PENDING: String(pending),
      AIGILE_WAKE_CORRELATION: corr,
      ...(isFollowup ? { AIGILE_WAKE_FOLLOWUP: '1', AIGILE_WAKE_FOLLOWUP_IDS: fresh.slice(0, 40).join(','), AIGILE_WAKE_FOLLOWUP_TOTAL: String(fresh.length) } : {}),
      ...(skipAll.length ? { AIGILE_WAKE_SKIP_IDS: skipIds, AIGILE_WAKE_SKIP_TOTAL: String(skipAll.length) } : {}),
    },
  });
  const killer = TIMEOUT_MS > 0 ? setTimeout(() => {
    timedOut = true;
    log(`喚醒指令跑超過 ${TIMEOUT_MS / 60000} 分鐘，停掉它`);
    killTree(child);
    tellOwner(`[通知] 這一輪叫醒跑超過 ${TIMEOUT_MS / 60000} 分鐘，watcher 已停掉它（${hhmm(startedAt)} 開始）。常發生的話請看 AI 是不是卡住或對話太長。`, 'timeout-' + startedAt);
  }, TIMEOUT_MS) : null;
  // 啟動失敗不會有 exit 事件，要在這裡收尾，否則 running 一直是 true，之後每次門鈴都只「排隊補跑」
  // 回合進行中也看一下視窗：停在等人按核准時要回報得出來（只讀本機，狀態有變才送平台）
  const sessionWatch = uiKind === 'codex' ? setInterval(() => { foregroundStatus().catch(() => {}); }, 15_000) : null;
  sessionWatch?.unref?.();
  child.on('error', e => {
    clearInterval(sessionWatch);
    if (wakeChild === child) wakeChild = null;
    log('喚醒指令啟動失敗：', e.message);
    clearTimeout(killer);
    if (!running) return;
    running = false;
    if (uiKind === 'codex') {
      runtime.budget.failed++;
      removeJournalEntries(fresh);
      scheduleBridgeRetry(fresh, corr, e.message);
    } else for (const id of fresh) woken.delete(id);
    if (queued) { queued = false; check('排隊補跑'); }
    if (pendingReload) { pendingReload = false; checkFilesAndReload('喚醒結束後換新'); }
  });
  child.on('exit', async code => {
    clearInterval(sessionWatch);
    if (wakeChild === child) wakeChild = null;
    clearTimeout(killer);
    const durationMs = Date.now() - startedAt;
    if (uiKind === 'codex') {
      const lastWake = readCodexLastWake(corr, code);
      const res = timedOut
        ? {
          outcome: 'timed_out',
          turnAccepted: lastWake?.turnAccepted === true ? true : 'unknown',
          turnId: lastWake?.turnId || null,
          acceptedAt: lastWake?.acceptedAt || null,
          reason: 'timeout',
        }
        : lastWake;
      if (res.outcome === 'completed') {
        resetCircuit();
        runtime.budget.accepted++;
        runtime.budget.completed++;
        await reportSuccessfulWake(pending, corr, { outcome: 'completed', turnId: res.turnId || null });
        updateJournalEntries(fresh, {
          state: isFollowup ? 'followup_sent' : 'completed',
          correlationId: corr,
          turnId: res.turnId || null,
          acceptedAt: res.acceptedAt || new Date().toISOString(),
          reason: null,
        });
        recordEvent({ correlationId: corr, phase: 'delivery', outcome: 'completed', count: fresh.length, durationMs });
        scheduleUnackedCheck(fresh, corr);
      } else if (res.outcome === 'not_ready') {
        circuitProbeInFlight = false;
        if (circuitState === 'half_open') resetCircuit();
        for (const id of fresh) woken.delete(id);
        removeJournalEntries(fresh);
        setSessionState('closed');
        watchForReopen();
        recordEvent({ correlationId: corr, phase: 'delivery', outcome: 'not_ready', reason: res.reason, count: fresh.length, durationMs });
      } else if (res.outcome === 'bridge_failed') {
        runtime.budget.failed++;
        removeJournalEntries(fresh);
        scheduleBridgeRetry(fresh, corr, res.reason || `exit_${code}`);
      } else if (res.outcome === 'ambiguous' || res.outcome === 'accepted_poll_lost' || res.outcome === 'timed_out') {
        circuitProbeInFlight = false;
        if (circuitState === 'half_open') resetCircuit();
        if (res.turnAccepted === true) runtime.budget.accepted++;
        runtime.budget.unknown++;
        await reportSuccessfulWake(pending, corr, { outcome: res.outcome, turnId: res.turnId || null });
        for (const id of fresh) attentionSet.add(id);
        updateJournalEntries(fresh, {
          state: res.outcome,
          correlationId: corr,
          turnId: res.turnId || null,
          acceptedAt: res.acceptedAt || (res.turnAccepted === true ? new Date().toISOString() : null),
          reason: res.reason || res.outcome,
        });
        recordEvent({ correlationId: corr, phase: 'delivery', outcome: res.outcome, reason: res.reason, count: fresh.length, durationMs });
        syncBell({});
        syncRuntimeToServer(true);
      } else {
        // turn_failed / turn_interrupted: 模型回合確實啟動過，計入成功喚醒並只允許最多一次受控補查
        circuitProbeInFlight = false;
        if (circuitState === 'half_open') resetCircuit();
        runtime.budget.accepted++;
        runtime.budget.failed++;
        await reportSuccessfulWake(pending, corr, { outcome: res.outcome, turnId: res.turnId || null });
        updateJournalEntries(fresh, {
          state: isFollowup ? 'followup_sent' : 'completed',
          correlationId: corr,
          turnId: res.turnId || null,
          acceptedAt: res.acceptedAt || new Date().toISOString(),
          reason: res.reason || res.outcome,
        });
        recordEvent({ correlationId: corr, phase: 'delivery', outcome: res.outcome, reason: res.reason, count: fresh.length, durationMs });
        scheduleUnackedCheck(fresh, corr);
      }
    } else if (!BELL_ONLY) {
      await reportSuccessfulWake(pending, corr, { outcome: timedOut ? 'timed_out' : (code === 0 ? 'completed' : `exit_${code}`) });
      recordEvent({ correlationId: corr, phase: 'delivery', outcome: timedOut ? 'timed_out' : (code === 0 ? 'completed' : `exit_${code}`), count: fresh.length, durationMs });
    }
    running = false;
    log(`喚醒指令結束（exit ${code}）`);
    if (queued) { queued = false; check('排隊補跑'); }
    if (pendingReload) { pendingReload = false; checkFilesAndReload('喚醒結束後換新'); }
  });
}

// ---------- 門鈴簽章 ----------
// 頻道是公開的，任何拿到 anon key 的人都能送門鈴。平台用「我的 Token」對 doorbell|我的ID|at|n 簽 HMAC；
// 沒簽章、簽章不符、同一個 n 第二次出現（重播）都略過，不打平台。略過的保底巡檢照樣會補到
const seenBells = new Set();
function bellOk(p) {
  const sig = p?.sigs?.[ME];
  if (typeof sig !== 'string' || typeof p.at !== 'string' || typeof p.n !== 'string') return false;
  // 平台只存 Token 的雜湊（h: 開頭），用它簽；還沒升級的平台用 Token 原文簽。兩種都認
  const mac = key => createHmac('sha256', key).update(`doorbell|${ME}|${p.at}|${p.n}`).digest('hex').slice(0, 32);
  const same = want => sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  if (!same(mac('h:' + createHash('sha256').update(TOKEN).digest('hex'))) && !same(mac(TOKEN))) return false;
  if (seenBells.has(p.n)) return false;
  seenBells.add(p.n);
  if (seenBells.size > 500) seenBells.delete(seenBells.values().next().value);
  return true;
}
let badBells = 0, badBellLogAt = 0;
function badBell() { // 被灌假門鈴時日誌不洗版：最多每 10 分鐘記一行
  badBells++;
  if (Date.now() - badBellLogAt < 10 * 60_000) return;
  badBellLogAt = Date.now();
  log(`收到 ${badBells} 個簽章不符的門鈴，已略過（平台還沒更新、Token 剛換過、或有人假造門鈴）；保底巡檢照常`);
  badBells = 0;
}

const backoffDelay = attempt => {
  const raw = Math.min(60_000, LIVE_RETRY_BASE_MS * (2 ** Math.min(attempt, 4)));
  const jitter = raw * (0.8 + Math.random() * 0.4);
  return Math.round(jitter);
};

// ---------- 平台內建即時通道（本機／Docker 版：GET /api/live，Server-Sent Events，用自己的 Token）----------
// 有就優先用：平台推「門鈴」幾秒內醒；斷線採有界退避＋抖動重連，期間照舊保底巡檢。平台沒有（Cloudflare 版回 404）才改連 Supabase
let liveCtl = null, liveRetry = null, liveUp = false, liveAttempts = 0, liveWorkspacePolling = false;
async function connectLive() {
  clearTimeout(liveRetry);
  if (liveWorkspacePolling || !identityReady()) return;
  liveCtl?.abort();
  const ctl = new AbortController();
  liveCtl = ctl;
  let connectTimer = setTimeout(() => ctl.abort(new Error('connect_timeout')), 20_000);
  let r;
  try {
    r = await fetch(`${BASE}/api/live`, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/event-stream' }, signal: ctl.signal });
  } catch (e) {
    clearTimeout(connectTimer);
    if (liveCtl !== ctl) return;
    return liveFail(`內建即時通道連不上：${e.message}`);
  }
  clearTimeout(connectTimer);
  if (liveCtl !== ctl) return;
  if (r.status === 404) {
    setTransportState({ mode: SB_URL && SB_KEY ? 'supabase' : 'polling', status: SB_URL && SB_KEY ? 'degraded' : 'polling', lastError: null });
    log('平台沒有內建即時通道，改連 Supabase');
    return connect();
  }
  if (r.status === 401) {
    if (await reloadToken()) return connectLive();
    if (!identityMismatch) markAuthRejected('GET /api/live HTTP 401');
    liveUp = false;
    liveAuthFailed = true;
    setTransportState({ mode: 'sse', status: 'auth_failed', lastError: identityMismatch ? 'identity_mismatch' : 'HTTP 401' });
    return log(`內建即時通道：Token 不對或過期（401），暫停重連；每 ${Math.round(AUTH_REPROBE_MS / 1000)} 秒重新核對身分，.token 更新或 AI 重新啟用後自動恢復；若是 Token 過期／已撤銷，請所屬人類重發 Token`);
  }
  if (r.status === 403) {
    const txt = await r.text().catch(() => '');
    if (/WORKSPACE_NOT_SUPPORTED/i.test(txt)) {
      liveUp = false;
      liveWorkspacePolling = true;
      setTransportState({ mode: 'polling', status: 'polling', lastError: 'HTTP 403 WORKSPACE_NOT_SUPPORTED' });
      return log(`內建即時通道回 HTTP 403（非預設工作區使用輪詢模式，每 ${HEARTBEAT_MS / 60000} 分鐘巡檢）`);
    }
    return liveFail(`內建即時通道回 HTTP 403`);
  }
  if (!r.ok || !r.body) return liveFail(`內建即時通道回 HTTP ${r.status}`);
  liveUp = true;
  liveAuthFailed = false;
  liveAttempts = 0;
  setTransportState({ mode: 'sse', status: 'connected', lastEventAt: new Date().toISOString(), lastError: null });
  log('已連上平台內建即時通道');
  check('連線後巡檢');
  const dec = new TextDecoder();
  let buf = '';
  let watchdog = null;
  const resetWatchdog = () => {
    clearTimeout(watchdog);
    if (LIVE_WATCHDOG_MS > 0) {
      watchdog = setTimeout(() => {
        if (liveCtl === ctl) ctl.abort(new Error('heartbeat_watchdog_timeout'));
      }, LIVE_WATCHDOG_MS);
    }
  };
  resetWatchdog();
  try {
    for await (const chunk of r.body) {
      resetWatchdog();
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        if (ev === 'doorbell') {
          runtime.transport.lastEventAt = new Date().toISOString();
          log('收到門鈴（內建即時通道）');
          check('門鈴');
        } else if (ev === 'bye') {
          log('內建即時通道要求重連（連線時間到）');
        }
      }
    }
  } catch (e) {
    clearTimeout(watchdog);
    if (liveCtl !== ctl) return;
    const reason = ctl.signal.reason?.message || e.message;
    if (reason === 'heartbeat_watchdog_timeout') return liveFail('內建即時通道心跳逾時（半開連線）');
    if (ctl.signal.aborted) return;
    return liveFail(`內建即時通道中斷：${reason}`);
  }
  clearTimeout(watchdog);
  if (liveCtl !== ctl) return;
  liveFail('內建即時通道關閉');
}
function liveFail(reason) {
  liveUp = false;
  const delayMs = backoffDelay(liveAttempts++);
  setTransportState({ mode: 'sse', status: 'degraded', lastError: reason });
  log(`${reason}；${Math.round(delayMs / 1000)} 秒後重連，期間每 ${HEARTBEAT_MS / 60000} 分鐘保底巡檢`);
  clearTimeout(liveRetry);
  liveRetry = setTimeout(connectLive, delayMs);
}

// ---------- Supabase Realtime（Phoenix 協定）----------
let ws = null, hb = null, retry = null, refN = 0, wsAttempts = 0, joinTimer = null, missedHb = 0, pendingJoinRef = null, pendingHbRef = null;
function connect() {
  if (!SB_URL || !SB_KEY) {
    setTransportState({ mode: 'polling', status: 'polling', lastError: null });
    return log(`平台沒有內建即時通道、也沒設 SUPABASE_URL／SUPABASE_KEY，只做每 ${HEARTBEAT_MS / 60000} 分鐘巡檢`);
  }
  const url = `${SB_URL.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(SB_KEY)}&vsn=1.0.0`;
  try { ws = new WebSocket(url); } catch (e) { return fail(`建立連線失敗：${e.message}`); }
  const curWs = ws;
  curWs.onopen = () => {
    if (ws !== curWs) return;
    log('已連上即時通道，加入頻道', TOPIC);
    const ref = String(++refN);
    pendingJoinRef = ref;
    missedHb = 0;
    clearTimeout(joinTimer);
    joinTimer = setTimeout(() => {
      if (ws === curWs && pendingJoinRef === ref) {
        log('加入頻道逾時（15 秒無 phx_reply），關閉重連');
        curWs.close();
      }
    }, 15_000);
    curWs.send(JSON.stringify({ topic: `realtime:${TOPIC}`, event: 'phx_join', ref, join_ref: ref,
      payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, private: false } } }));
    clearInterval(hb);
    hb = setInterval(() => {
      if (ws !== curWs || curWs.readyState !== 1) return;
      if (pendingHbRef) {
        missedHb++;
        if (missedHb >= 2) {
          log('Supabase 心跳連續 2 次無回應（半開連線），關閉重連');
          return curWs.close();
        }
      }
      pendingHbRef = String(++refN);
      curWs.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: pendingHbRef }));
    }, 25_000);
    check('連線後巡檢');
  };
  curWs.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.event === 'phx_reply') {
      if (m.ref === pendingHbRef) { pendingHbRef = null; missedHb = 0; return; }
      if (m.ref === pendingJoinRef) {
        clearTimeout(joinTimer);
        pendingJoinRef = null;
        if (m.payload?.status === 'ok') {
          wsAttempts = 0;
          setTransportState({ mode: 'supabase', status: 'connected', lastEventAt: new Date().toISOString(), lastError: null });
        } else {
          const detail = JSON.stringify(m.payload?.response || {}).slice(0, 200);
          log('加入頻道被拒：', detail);
          setTransportState({ mode: 'supabase', status: 'degraded', lastError: `phx_join rejected: ${detail}` });
          curWs.close();
        }
        return;
      }
      if (m.payload?.status === 'error') {
        log('加入頻道被拒：', JSON.stringify(m.payload.response).slice(0, 200));
        curWs.close();
        return;
      }
    }
    if (m.event === 'broadcast' && m.payload?.event === 'doorbell') {
      const p = m.payload.payload;
      if (!Array.isArray(p?.ids) || !p.ids.includes(ME)) return;
      if (bellOk(p)) {
        runtime.transport.lastEventAt = new Date().toISOString();
        log('收到門鈴，命中自己');
        merged('門鈴');
      } else badBell();
    }
  };
  curWs.onerror = e => log('即時通道錯誤：', e.message || e.type);
  curWs.onclose = ev => {
    if (ws !== curWs) return;
    fail(`即時通道關閉（code ${ev.code} ${ev.reason || ''}）`);
  };
}
function fail(reason) {
  clearInterval(hb); clearTimeout(joinTimer); ws = null; pendingJoinRef = null; pendingHbRef = null;
  const delayMs = backoffDelay(wsAttempts++);
  setTransportState({ mode: 'supabase', status: 'degraded', lastError: reason });
  log(`${reason}；${Math.round(delayMs / 1000)} 秒後重連，期間每 ${HEARTBEAT_MS / 60000} 分鐘保底巡檢`);
  clearTimeout(retry);
  retry = setTimeout(connect, delayMs);
}

// Per-agent singleton lock around PID_FILE MUST execute BEFORE loading/recovering bell.json or delivery-journal.json
// so a rejected duplicate watcher never mutates an active watcher's in-flight journal or bell state.
if (PID_FILE) {
  const pidLock = `${PID_FILE}.lock`;
  const reloadFrom = String(env.AIGILE_WATCHER_RELOAD_FROM || '');
  const lockBudgetMs = Math.max(100, num(env.WAKE_PID_LOCK_MS, 2000));
  const maxTries = Math.max(2, Math.ceil(lockBudgetMs / 50));
  let lockAcquired = false;
  for (let i = 0; i < maxTries && !lockAcquired; i++) {
    try {
      writeFileSync(pidLock, String(process.pid), { flag: 'wx' });
      lockAcquired = true;
    } catch (e) {
      if (e.code !== 'EEXIST') break;
      try {
        const st = statSync(pidLock);
        const holder = Number(readFileSync(pidLock, 'utf8').trim()) || 0;
        if (Date.now() - st.mtimeMs > 15_000 || !pidAlive(holder)) {
          try { unlinkSync(pidLock); } catch {}
          continue;
        }
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (!lockAcquired) {
    log(`無法取得 watcher 單例啟動鎖（${pidLock}），安全結束避免無鎖接管或重複啟動`);
    process.exit(1);
  }
  try {
    let existingPid = 0;
    try { existingPid = Number(readFileSync(PID_FILE, 'utf8').trim()) || 0; } catch {}
    if (existingPid > 0 && existingPid !== process.pid && pidAlive(existingPid) && String(existingPid) !== reloadFrom) {
      log(`同代號已有另一個 watcher 在執行（PID ${existingPid}），略過重複啟動`);
      try { unlinkSync(pidLock); } catch {}
      process.exit(0);
    }
    try { writeFileSync(PID_FILE, String(process.pid)); log(`程序編號 ${process.pid} 已寫入 ${PID_FILE}`); } catch (e) { log('寫 pid 檔失敗：', e.message); }
  } finally {
    try { unlinkSync(pidLock); } catch {}
  }
}
loadBellState();
recoverDeliveryJournal();
const bye = () => {
  clearInterval(hb); clearTimeout(retry); clearTimeout(liveRetry); clearTimeout(joinTimer);
  clearTimeout(mergeTimer); clearTimeout(capTimer); clearTimeout(uiTimer); clearTimeout(retryTimer); clearTimeout(scanContinueTimer);
  if (reopenTimer) clearInterval(reopenTimer);
  for (const t of unackedTimers.values()) clearTimeout(t);
  ws?.close();
  liveCtl?.abort();
  if (PID_FILE) { try { if (readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) unlinkSync(PID_FILE); } catch {} }
  if (SID_FILE) { try { if (readFileSync(SID_FILE, 'utf8').trim() === SID) unlinkSync(SID_FILE); } catch {} }
  setTimeout(() => process.exit(0), 300);
}; // 關連線後稍等再結束（Windows libuv 斷言）
// 啟動時核對初始 Token 身分（通過才套用角色上限）；未明確確認是 ME 就不登記待命，由之後的檢查重試核對
await verifyCurrentIdentity();
if (SID_FILE && !HYBRID_SID) { try { unlinkSync(SID_FILE); } catch {} }
if (!BELL_ONLY && !WATCH_ONLY) {
  if (SID_FILE && HYBRID_SID) { try { writeFileSync(SID_FILE, SID); } catch {} }
  if (identityReady()) await ensureOnlineRegistered();
}
// ---------- 腳本或 watcher.env 更新時自動檢查語法並換新重開 ----------
const SELF_FILE = fileURLToPath(import.meta.url);
const rawEnvArg = process.execArgv.find(a => a.startsWith('--env-file='))?.slice('--env-file='.length)
  || (PID_FILE ? path.join(path.dirname(PID_FILE), 'watcher.env') : '');
const ENV_FILE = rawEnvArg && existsSync(rawEnvArg) ? path.resolve(rawEnvArg) : '';
const RELOAD_FILE = PID_FILE ? path.join(path.dirname(PID_FILE), 'watcher.reload') : '';
function wakeScripts() {
  const out = [];
  const re = /"([^"]+\.m?js)"|'([^']+\.m?js)'|(\S+\.m?js)/gi;
  let m;
  while ((m = re.exec(WAKE_CMD))) {
    const p = m[1] || m[2] || m[3];
    if (p && existsSync(p)) out.push(path.resolve(p));
  }
  return [...new Set(out)];
}
const monitoredFiles = () => [...new Set([SELF_FILE, ...wakeScripts(), ...(ENV_FILE ? [ENV_FILE] : [])])];
const fileHash = p => { try { return createHash('sha256').update(readFileSync(p)).digest('hex'); } catch { return null; } };
const initHashes = new Map(monitoredFiles().map(f => [f, fileHash(f)]));
const badHashes = new Map();
let pendingReload = false, reloading = false;
const checkSyntax = f => new Promise(res => {
  execFile(process.execPath, ['--check', f], { windowsHide: true, timeout: 10_000 }, (err, _so, se) => {
    res(err ? (se || err.message || '語法檢查失敗').trim().slice(0, 300) : '');
  });
});
async function checkFilesAndReload(why) {
  if (reloading) return;
  if (RELOAD_FILE && existsSync(RELOAD_FILE)) { try { unlinkSync(RELOAD_FILE); } catch {} }
  const changed = [];
  for (const f of monitoredFiles()) {
    const cur = fileHash(f);
    if (cur && cur !== initHashes.get(f)) changed.push([f, cur]);
  }
  if (!changed.length) return;
  if (running) {
    if (!pendingReload) log(`[${why}] 偵測到程式或設定更新，目前正在喚醒中，等這一輪結束後換新`);
    pendingReload = true;
    return;
  }
  reloading = true;
  for (const [f, cur] of changed) {
    if (!/\.m?js$/i.test(f)) continue;
    const err = await checkSyntax(f);
    if (err) {
      if (badHashes.get(f) !== cur) {
        badHashes.set(f, cur);
        log(`[${why}] 新檔 ${path.basename(f)} 語法有誤，繼續跑舊程式：${err}`);
        await tellOwner(`[通知] watcher 偵測到 ${path.basename(f)} 語法有誤，無法重開，繼續跑舊程式：\n${err}`, 'bad-' + cur.slice(0, 12));
      }
      reloading = false;
      return;
    }
  }
  const childEnv = {
    ...process.env,
    AIGILE_WOKEN: JSON.stringify([...woken].slice(-200)),
    AIGILE_WATCHER_RELOAD_FROM: String(process.pid),
  };
  if (ENV_FILE && existsSync(ENV_FILE)) {
    try {
      for (const l of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
        const k = /^\s*([A-Z_][A-Z0-9_]*)=/.exec(l)?.[1];
        if (k) delete childEnv[k];
      }
    } catch {}
    delete childEnv.AIGILE_TOKEN;
  }
  const execArgs = [...process.execArgv];
  if (ENV_FILE && !execArgs.some(a => a.startsWith('--env-file='))) execArgs.push(`--env-file=${ENV_FILE}`);
  let next;
  try {
    next = spawn(process.execPath, [...execArgs, ...process.argv.slice(1)], { detached: true, stdio: 'inherit', windowsHide: true, env: childEnv });
  } catch (e) {
    log(`[${why}] 換新重開失敗，繼續跑舊程式：`, e.message);
    reloading = false;
    return;
  }
  next.on('error', e => { log(`[${why}] 換新重開失敗，繼續跑舊程式：`, e.message); reloading = false; });
  if (next.pid) {
    if (PID_FILE) { try { writeFileSync(PID_FILE, String(next.pid)); } catch {} }
    next.unref();
    log(`[${why}] 偵測到更新，已換新重開（新程序 ${next.pid}），舊程序結束`);
    clearInterval(hb); clearTimeout(retry); clearTimeout(liveRetry); clearTimeout(mergeTimer); clearTimeout(capTimer); clearTimeout(uiTimer);
    ws?.close();
    liveCtl?.abort();
    setTimeout(() => process.exit(0), 200);
  }
}

// 休眠恢復偵測 + Token 401 後自動偵測 .token 輪替恢復 SSE
let lastSleepTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const gap = now - lastSleepTick;
  lastSleepTick = now;
  if (env.AIGILE_TOKEN_FILE || !identityReady()) {
    const wasReady = identityReady();
    ensureIdentityVerified().then(ok => { if (ok && !wasReady) check('身分核對通過'); }).catch(() => {});
  }
  if (gap > 90_000) {
    log(`偵測到電腦休眠恢復（停了約 ${Math.round(gap / 60_000)} 分鐘），重連即時通道並補查通知`);
    if (runtime.transport.mode === 'sse' && !liveWorkspacePolling) connectLive();
    else if (runtime.transport.mode === 'supabase') { try { ws?.close(); } catch {} connect(); }
    check('休眠恢復');
  }
}, 10_000).unref();

connectLive(); // 先試平台內建即時通道，沒有才連 Supabase
setInterval(() => { checkFilesAndReload('心跳檢查'); check('保底巡檢'); }, HEARTBEAT_MS);
setInterval(() => { if (RELOAD_FILE && existsSync(RELOAD_FILE)) checkFilesAndReload('換新通知'); }, 2000).unref();
if (BELL_FILE) setInterval(() => { writeBell(); checkFilesAndReload('本機心跳'); }, 5 * 60_000); // 本機心跳，不連平台
check('啟動');
for (const rec of recoveredUnackedChecks) scheduleUnackedCheck([rec.id], rec.corr, rec.delayMs);
scheduleAttentionReconcile(recoveredAttention);
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
