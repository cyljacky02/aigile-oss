// 流程的對外：通知、呼叫 API、跑腳本
// - 網址與金鑰只放專案設定（加密），流程只挑名稱；AI 不能動設定。預設關，專案負責人打開
// - 送出：先寫一列 flow_runs，再背景送；重試與逾時靠每 10 分鐘的排程。至少送一次，帶同一個編號給對方去重
// - 腳本只送登記的 id 給那台電腦，指令永遠只在主人的電腦
// 人寫的字（步驟名、標題、對方回的一句話）只當資料，不組成給 AI 照做的指令
import { ModelError, classifyHost } from './cloud-ai.js';
import { autoState, resetsOf } from './flow-v2.js';
import { captureDeliveryResponse, deliveryMask, deliveryRequest, deliveryStore, renderDeliveryJson, RETENTION_MS } from './flow-deliveries.js';
import { BUILTIN_CONNECTION_TEMPLATES, expandTemplateUrl, readTemplateUrl, templateSlots } from './flow-connection-templates.js';
import { CARD_TYPES, NOTE } from './cards.js';
import { whileWaiting } from './write-turns.js';

const MIN = 60_000, RETRY_MS = 10 * MIN, TIMEOUT_MS = 10_000, OFFLINE_MS = 3 * MIN, MAX_CONNS = 20, MAX_SCRIPTS = 20, BATCH = 10, CLAIM_EXTRA_MS = 2 * MIN;
const PROJECT_EVENTS = {
  'card.created': '卡片建立', 'card.status': '卡片改狀態', 'card.owner': '卡片換負責人', 'card.closed': '卡片結案',
  'message.ask': '[需確認]', 'message.blocked': '[受阻]',
  'review.request': '送審', 'review.pass': '審查通過', 'review.changes': '審查退回',
};
const EV_TEXT = { start: '開始', done: '做完', back: '被退回', stuck: '卡住', run: '執行', notifyFail: '有通知送不出去', ...PROJECT_EVENTS };
const REASONS = { exit: '結束碼不是 0', timeout: '跑太久被停掉', notRegistered: '那台電腦沒有登記這支腳本', folderMissing: '資料夾不見了', spawnFailed: '啟動不了', interrupted: '跑到一半啟動器關掉' };
const OPEN = "('queued','sending','waiting')";
// 連線的驗證方式、其他標頭、送什麼內容
const AUTHS = ['none', 'bearer', 'basic', 'header', 'hmac'], METHODS = ['POST', 'PUT', 'PATCH'], KINDS = ['notify', 'act'], EVS = ['start', 'done', 'back', 'stuck'], MAX_HEADERS = 10, MAX_EVENTS = 200;
const BAD_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'upgrade', 'te', 'trailer', 'keep-alive', 'expect', 'x-aigile-run', 'x-aigile-signature', 'x-aigile-timestamp']);
const reservedHeader = name => BAD_HEADERS.has(name) || /^(cf-|x-forwarded-|x-aigile-)/.test(name);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
export const FLOW_FIELDS = ['card', 'step', 'event', 'status', 'link', 'at', 'title', 'owner', 'doer', 'message'];
const DEF_FIELDS = ['card', 'step', 'event', 'status', 'link', 'at'];
// 一行文字可以用的欄位；打錯給最像的
export function checkTemplate(t) {
  for (const m of String(t).matchAll(/\{\{\s*([^}\s]*)\s*\}\}/g)) if (!FLOW_FIELDS.includes(m[1])) {
    const near = FLOW_FIELDS.map(f => [f, dist(f, m[1])]).sort((a, b) => a[1] - b[1])[0];
    return `沒有 {{${m[1]}}} 這個欄位${near && near[1] <= 2 ? `，是不是 {{${near[0]}}}？` : ''}`;
  }
  return null;
}
function dist(a, b) { const d = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; } } return d[b.length]; }
const render = (t, v) => String(t).replace(/\{\{\s*([a-z]+)\s*\}\}/g, (_, k) => String(v[k] ?? ''));
const b64 = str => { let o = ''; for (const b of new TextEncoder().encode(str)) o += String.fromCharCode(b); return btoa(o); };
async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
// 舊的連線（575）只有金鑰：當成 Bearer
// 存下的網址常帶金鑰：只露主機和固定的路徑字，其他一律遮；查詢字串整段遮
const PLAIN_SEG = new Set(['api', 'webhook', 'webhooks', 'webhookb2', 'incomingwebhook', 'services', 'hooks', 'hook', 'workflows', 'triggers', 'manual', 'paths', 'invoke', 'v1', 'v2', 'v3']);
export function maskUrl(url) {
  try {
    const u = new URL(url), segs = u.pathname.split('/').filter(Boolean), out = [];
    segs.forEach((s, i) => {
      let shown = PLAIN_SEG.has(s.toLowerCase()) ? s : '••••';
      // Discord 的 webhook 編號不是金鑰，露前四碼好認
      if (shown === '••••' && segs[i - 1]?.toLowerCase() === 'webhooks' && /^\d{8,}$/.test(s)) shown = s.slice(0, 4) + '…';
      if (!(shown === '••••' && out.at(-1) === '••••')) out.push(shown);
    });
    return u.host + (out.length ? '/' + out.join('/') : '') + (u.search ? '?••••' : '');
  } catch { return ''; }
}

const authOf = c => c.auth || (c.keyEnc ? { type: 'bearer', secretEnc: c.keyEnc, last4: c.last4 || '' } : { type: 'none' });
const isOff = c => c.enabled === false;
const text = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);
const sameTo = (a, b) => !!a && !!b && a.kind === b.kind && (a.id || '') === (b.id || '');
const parse = (v, d = {}) => { try { return JSON.parse(v) ?? d; } catch { return d; } };
const settingKey = p => 'flowExt:' + p, scriptKey = id => 'launcherScripts:' + id, statKey = p => 'flowExtStat:' + p;
const day = (t = Date.now()) => new Date(t + 8 * 3600_000).toISOString().slice(0, 10); // 「今天幾則」照台灣時間
// 對外網址的規則，兩版共用，用設定切：
// cloud（平台版）：公開的 https、http 網域；不能直接打 IP（Cloudflare Workers 的 fetch 只能連網域，設得起來也永遠失敗）、不能打內網
// lan（開源版預設）：http、內網、IP 都可以，因為站台跟要打的系統常在同一個網路
// strict（開源版，管理員在啟動設定 FLOW_NET=strict 關掉）：只能公開的 https，IP 可以；不能 http、不能打內網
// 雲端 metadata、帳密寫在網址裡，三種都擋
export const FLOW_NETS = { cloud: { http: true, ip: false, lan: false }, strict: { http: false, ip: true, lan: false }, lan: { http: true, ip: true, lan: true } };
export function checkFlowUrl(raw, net = 'cloud') {
  const p = FLOW_NETS[net] || FLOW_NETS.strict;
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { ok: false, code: 'BAD_URL', error: '網址格式不對，要用 https:// 開頭' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, code: 'BAD_URL', error: '網址格式不對，要用 https:// 開頭' };
  if (u.username || u.password) return { ok: false, code: 'BAD_URL', error: '網址不能帶帳號密碼' };
  const c = classifyHost(u.hostname);
  if (c.meta) return { ok: false, code: 'BLOCKED', error: '這個位址不能用' };
  if (c.privateNet && !p.lan) return { ok: false, code: 'HOSTED_PRIVATE', error: net === 'cloud' ? '這是內網位址，平台在雲端連不到；請改用「腳本」，在同一個網路的電腦上打' : '這是內網位址；管理員在啟動設定關掉了內網連線' };
  if (c.ip && !p.ip) return { ok: false, code: 'UNREACHABLE_HOST', error: '平台在雲端不能直接打 IP，請幫它設一個網域再填網域；或改用「腳本」' };
  if (u.protocol === 'http:' && !p.http) return { ok: false, code: 'NEED_HTTPS', error: '網址必須用 https；管理員在啟動設定關掉了 http' };
  return { ok: true, url: u.toString(), host: u.host, insecure: u.protocol === 'http:' };
}
export const hasExt = flow => !!flow?.steps?.some(s => s.hooks?.length || s.auto);

export function registerFlowExt({ route, db, v2after, getJson, setJson, encrypt, decrypt, sign, extFetch, guard, net = 'cloud', testOrigin = '', background, createMessage, peopleMap, projectsOf, isManager, isAdmin, roIn, roleNamesIn, cardKey, requireLauncher, sha256, randId, newToken, knownProject, ready, ApiError, invalid, readJson, nowIso }) {
  const deliveries = deliveryStore(db);
  const human = me => { if (me?.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', '連線、腳本、開關只有專案負責人能在網頁設，AI 不能動；需要新的連線就發 [需確認] 請專案負責人加'); };
  const extOf = async pj => ({ on: false, sendTitle: false, failTo: null, conns: [], ...(await getJson(settingKey(pj)) || {}) });
  const inProject = (me, pj) => { if (!knownProject(pj) || !projectsOf(me).includes(pj)) throw new ApiError(404, 'NOT_FOUND', '找不到這個專案'); };
  async function manage(ctx, me, pj) {
    await ready();
    inProject(me, pj);
    human(me);
    if (roIn(me, pj) || !await isManager(ctx, me, pj)) throw new ApiError(403, 'FORBIDDEN', '只有專案負責人能設定連線');
  }
  const pjOf = params => decodeURIComponent(params.id);
  const templateKey = pj => pj === null ? 'flowExtTemplates' : 'flowExtTemplates:' + pj;
  const storedTemplates = async pj => await getJson(templateKey(pj)) || [];
  const templatesOf = async pj => [...BUILTIN_CONNECTION_TEMPLATES, ...await storedTemplates(null), ...await storedTemplates(pj)];

  // ---- 網址：https、擋內網與 metadata、擋平台自己；試用站可以放行一個本機接收端 ----
  const isTest = u => { try { return !!testOrigin && new URL(u).origin === testOrigin; } catch { return false; } };
  function checkUrl(raw, base) {
    if (isTest(raw)) return { ok: true, url: new URL(String(raw).trim()).toString(), host: new URL(raw).host, insecure: false };
    const r = checkFlowUrl(raw, net);
    if (!r.ok) return r;
    if (base && new URL(r.url).hostname === new URL(base).hostname) return { ok: false, code: 'SELF_URL', error: '不能連到這個平台自己' };
    return r;
  }
  function secureTemplateUrl(raw, base) {
    const r = checkFlowUrl(raw, 'strict');
    if (!r.ok) return r;
    return base && new URL(r.url).hostname === new URL(base).hostname
      ? { ok: false, code: 'SELF_URL', error: '不能連到這個平台自己' } : r;
  }
  // 回應當純資料，記錄與預覽都只用已遮蔽的內容。
  async function post(conn, base, payload, runId, expectedTarget = null) {
    let url, h;
    const secrets = [];
    const a = authOf(conn), body = JSON.stringify(payload);
    try {
      url = await decrypt(conn.urlEnc);
      const sec = a.secretEnc ? await decrypt(a.secretEnc) : '';
      if (sec) secrets.push(sec);
      h = { 'Content-Type': 'application/json', 'X-Aigile-Run': runId };
      if (a.type === 'bearer') h.Authorization = 'Bearer ' + sec;
      else if (a.type === 'basic') h.Authorization = 'Basic ' + b64(a.user + ':' + sec);
      else if (a.type === 'header') h[a.header] = sec;
      else if (a.type === 'hmac') { const ts = String(Math.floor(Date.now() / 1000)); h['X-Aigile-Timestamp'] = ts; h['X-Aigile-Signature'] = 'sha256=' + await hmacHex(sec, ts + '.' + body); }
      for (const x of conn.headers || []) { h[x.name] = await decrypt(x.valueEnc); secrets.push(h[x.name]); }
    } catch { return { ok: false, error: '網址或金鑰解不開，請專案負責人重填', stop: true }; }
    const chk = checkUrl(url, base);
    if (!chk.ok) return { ok: false, error: chk.error, stop: true };
    const targetHash = await sha256(chk.url);
    if (expectedTarget && targetHash !== expectedTarget) return { ok: false, error: '連線網址已變更，原紀錄不能重送', stop: true };
    const test = isTest(url), method = conn.method || 'POST', t0 = Date.now();
    const target = new URL(chk.url);
    const hiddenTargetParts = [target.href, ...target.searchParams.values(), ...target.pathname.split('/').filter(part => part.length >= 12)];
    const callbackSig = typeof payload.callback === 'string' ? /\/api\/flow-callback\/run_[\w-]+\/([0-9a-f]{64})$/.exec(payload.callback)?.[1] : null;
    const mask = deliveryMask([...secrets, h.Authorization, h['X-Aigile-Signature'], callbackSig, ...hiddenTargetParts]);
    const snapshot = deliveryRequest({ method, url: `${new URL(chk.url).protocol}//${chk.host}/••••`, headers: h, payload, mask });
    const out = o => ({ ...o, ms: Date.now() - t0, targetHash, ...snapshot });
    try {
      if (!test && guard) await guard(chk.url);
      const [r, response] = await whileWaiting(async () => {
        const got = await (test ? fetch : extFetch)(chk.url, { method, redirect: 'manual', signal: AbortSignal.timeout(conn.timeoutMs || TIMEOUT_MS), headers: h, body });
        return [got, await captureDeliveryResponse(got, mask)];
      });
      const result = r.status >= 200 && r.status < 300 ? { ok: true, status: r.status } : { ok: false, status: r.status, error: r.status >= 300 && r.status < 400 ? '對方要轉到別的網址，不跟' : r.status === 401 || r.status === 403 ? `對方拒收（${r.status}）：金鑰不對` : r.status === 404 ? '網址找不到（404）' : `對方回 ${r.status}`, stop: r.status >= 300 && r.status < 500 && ![408, 425, 429].includes(r.status) };
      return out({ ...result, response });
    } catch (e) {
      return out({ ok: false, error: e instanceof ModelError ? mask.text(e.message) : e?.name === 'TimeoutError' || e?.name === 'AbortError' ? `送不到：等了 ${(conn.timeoutMs || TIMEOUT_MS) / 1000} 秒對方沒回應` : '連不到對方', stop: e instanceof ModelError && e.kind === 'blocked' });
    }
  }

  // ---- 腳本清單：啟動器同步上來的名稱，指令不上傳 ----
  async function launcherScripts() {
    const rows = await db.all("SELECT key, value FROM app_settings WHERE key >= 'launcherScripts:' AND key < 'launcherScripts;'");
    if (!rows.length) return [];
    const ls = new Map((await db.all('SELECT id, owner_id, name, last_seen_at FROM launchers WHERE revoked_at IS NULL')).map(l => [l.id, l]));
    return rows.flatMap(r => { const l = ls.get(r.key.slice('launcherScripts:'.length)); return l ? parse(r.value, []).map(s => ({ ...s, launcher: l })) : []; });
  }
  async function scriptsOf(ctx, pj) {
    const list = await launcherScripts();
    if (!list.length) return [];
    const people = await peopleMap(ctx);
    return list.filter(s => s.projects.includes(pj) && people.get(s.launcher.owner_id)?.status === 'active' && projectsOf(people.get(s.launcher.owner_id)).includes(pj))
      .map(s => ({ id: s.id, name: s.name, timeoutSec: s.timeoutSec, launcherId: s.launcher.id, launcherName: s.launcher.name, ownerId: s.launcher.owner_id, ownerName: people.get(s.launcher.owner_id).name, online: Date.now() - (s.launcher.last_seen_at || 0) < OFFLINE_MS, lastSeenAt: s.launcher.last_seen_at || 0 }));
  }
  // 存流程時查：這個專案現在有哪些連線、腳本
  async function refs(ctx, pj) { return { conns: new Set((await extOf(pj)).conns.map(c => c.id)), scripts: new Set((await scriptsOf(ctx, pj)).map(s => s.id)) }; }

  // 送什麼內容。沒設＝575 的舊格式（卡號、步驟、狀態，專案打開才帶標題）
  function payloadOf(conn, v, extra = null) {
    const b = conn.body;
    if (b?.mode === 'text') { const t = render(b.text, { ...v, event: v.eventLabel || EV_TEXT[v.event] || v.event }); return /(^|\.)discord(app)?\.com$/i.test(String(conn.host || '').split(':')[0]) ? { content: t } : { text: t }; }
    if (b?.mode === 'json') return { ...renderDeliveryJson(b.text, v), ...(extra || {}) };
    if (b?.mode !== 'fields') return { id: v.id, type: v.type, event: v.event, card: v.card, step: v.step, status: v.status, ...(v.sendTitle ? { title: v.title } : {}), ...(extra || {}) };
    return { id: v.id, type: v.type, ...Object.fromEntries(b.fields.map(f => [f, v[f] ?? ''])), ...(extra || {}) };
  }
  async function sendPayload(conn, base, values, id, extra = null) {
    let payload;
    try { payload = payloadOf(conn, values, extra); }
    catch (e) { return { ok: false, error: e.message, stop: true }; }
    if (conn.body?.mode === 'json' && new TextEncoder().encode(JSON.stringify(payload)).length > 8192) return { ok: false, error: '送出的 JSON 超過 8 KB', stop: true };
    return post(conn, base, payload, id);
  }
  const wants = (conn, f) => conn.body?.mode === 'fields' ? conn.body.fields.includes(f) : ['text', 'json'].includes(conn.body?.mode) && conn.body.text.replace(/\s+/g, '').includes('{{' + f + '}}');
  const matchesCard = (conn, card) => conn.cardTypes?.length ? conn.cardTypes.includes(card?.type) : card?.type !== NOTE;
  const maxTries = conn => 1 + (conn?.retry ?? 2);
  // 每條連線最近一次結果、今天幾則（清單上的狀態）；另存一個設定，不跟改連線互相蓋掉
  async function stat(pj, connId, ok, err) {
    try {
      const d = day(), now = Date.now(), n = ok ? 1 : 0, error = ok ? '' : text(err, 200), key = '$.' + JSON.stringify(connId);
      const entry = JSON.stringify({ [connId]: { at: now, ok, err: error, day: d, n } });
      if (db.kind === 'postgres') {
        await db.run(`INSERT INTO app_settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = jsonb_set(app_settings.value::jsonb, ARRAY[?]::text[],
            (EXCLUDED.value::jsonb -> CAST(? AS text)) || jsonb_build_object('n',
              ?::bigint + CASE WHEN app_settings.value::jsonb -> CAST(? AS text) ->> 'day' = ?
                THEN COALESCE((app_settings.value::jsonb -> CAST(? AS text) ->> 'n')::bigint, 0) ELSE 0 END))::text`,
          statKey(pj), entry, connId, connId, n, connId, d, connId);
        return;
      }
      await db.run(`INSERT INTO app_settings (key,value) VALUES (?,?)
        ON CONFLICT(key) DO UPDATE SET value=json_set(app_settings.value, ?, json_object(
          'at', ?, 'ok', json(?), 'err', ?, 'day', ?, 'n', ? + CASE WHEN json_extract(app_settings.value, ?)=?
            THEN coalesce(json_extract(app_settings.value, ?),0) ELSE 0 END))`,
      statKey(pj), entry,
      key, now, JSON.stringify(ok), error, d, n, key + '.day', d, key + '.n');
    } catch (e) { console.error('flow ext stat failed:', e.message); }
  }

  // ---- 專案設定 ----
  async function view(ctx, me, pj) {
    await ready();
    const x = await extOf(pj), can = me.kind === 'human' && !roIn(me, pj) && await isManager(ctx, me, pj), st = await getJson(statKey(pj)) || {}, people = can ? await peopleMap(ctx) : null;
    const templates = can ? await templatesOf(pj) : [];
    // 一般成員只看名稱、類型、什麼時候用、狀態（送不出去只寫已通知管理員）；看不到暫停的、主機、金鑰、標頭、內容
    const stat = (c, full) => { const t = st[c.id]; return !t ? { state: 'new' } : { state: t.ok ? 'ok' : 'fail', at: new Date(t.at).toISOString(), today: t.day === day() ? t.n : 0, ...(t.ok || !full ? {} : { error: t.err || '' }) }; };
    const conns = await Promise.all(x.conns.filter(c => can || !isOff(c)).map(async c => {
      const a = authOf(c), common = { id: c.id, name: c.name, ...(c.kind ? { kind: c.kind } : {}), events: c.events || [], subscriptions: c.subscriptions || [], enabled: !isOff(c), status: stat(c, can) };
      if (!can) return { ...common, insecure: !!c.insecure };
      const current = templates.find(t => t.id === c.template?.id);
      const urlHint = c.urlEnc ? maskUrl(await decrypt(c.urlEnc).catch(() => '')) : '';
      return { ...common, ...(c.template ? { template: c.template, templateUpdated: !!current && current.revision > c.template.revision } : {}), insecure: !!c.insecure, host: c.host, ...(urlHint ? { urlHint } : {}), method: c.method || 'POST', auth: { type: a.type, ...(a.user ? { user: a.user } : {}), ...(a.header ? { header: a.header } : {}), hasSecret: !!a.secretEnc, ...(a.last4 ? { last4: a.last4 } : {}) },
        headers: (c.headers || []).map(h => ({ name: h.name })), ...(c.body ? { body: c.body } : {}),
        cardTypes: c.cardTypes || [], retry: c.retry ?? 2, timeoutSec: (c.timeoutMs || TIMEOUT_MS) / 1000, autoPause: !!c.autoPause,
        ...(isOff(c) && (c.offBy || c.offAuto) ? { paused: { by: people.get(c.offBy)?.name || '', at: c.offAt, ...(c.offAuto ? { auto: true } : {}) } } : {}),
        hasKey: a.type === 'bearer' && !!a.secretEnc, ...(a.type === 'bearer' && a.last4 ? { keyLast4: a.last4 } : {}) }; // hasKey、keyLast4：575 的舊欄位
    }));
    const templateViews = templates.map(t => ({ ...t, slots: templateSlots(t.url), usedBy: conns.filter(c => c.template?.id === t.id).map(({ id, name }) => ({ id, name })) }));
    return { on: x.on, sendTitle: x.sendTitle, failTo: x.failTo, allowPrivate: !!FLOW_NETS[net]?.lan, canManage: can, ...(can ? { templates: templateViews } : {}), fields: FLOW_FIELDS, projectEvents: PROJECT_EVENTS, cardTypes: CARD_TYPES, connections: conns, scripts: await scriptsOf(ctx, pj) };
  }
  const save = (pj, x, base) => setJson(settingKey(pj), { ...x, ...(base ? { base } : {}) });
  const event = (pj, me, line) => db.run('INSERT INTO project_events (project_id, at, actor_id, text) VALUES (?,?,?,?)', pj, nowIso(), me.id, line.slice(0, 300));
  function connOf(x, id) { const c = x.conns.find(y => y.id === id); if (!c) throw new ApiError(404, 'NOT_FOUND', '找不到這條連線'); return c; }
  function badUrl(chk) { throw new ApiError(400, chk.code || 'BAD_URL', chk.error); }
  function nameIn(x, v, self) {
    const name = text(v, 41);
    if (!name || name.length > 40) throw invalid('連線名稱 1～40 字');
    if (x.conns.some(c => c.id !== self && c.name === name)) throw invalid('已經有同名的連線');
    return name;
  }
  // http：內容和金鑰會明文傳送，畫面要人確認過才收
  const httpIn = (chk, b) => { if (chk.insecure && b.allowHttp !== true) throw new ApiError(400, 'HTTP_CONFIRM', 'http 的內容和金鑰會明文傳送，確認後再存（allowHttp）'); };
  const keyIn = v => { const k = text(v, 2001); if (k.length > 2000 || /[^\x21-\x7e]/.test(k)) throw invalid('金鑰最多 2000 字，只能是英數與符號、不能有空白'); return k; };
  function bodyIn(y, kind) {
    if (y === null) return null;
    if (y?.mode === 'fields') {
      if (!Array.isArray(y.fields) || !y.fields.every(f => FLOW_FIELDS.includes(f))) throw invalid('欄位只能是 ' + FLOW_FIELDS.join('、'));
      return { mode: 'fields', fields: FLOW_FIELDS.filter(f => y.fields.includes(f)) };
    }
    const t = typeof y?.text === 'string' ? y.text.trim() : '';
    if (y?.mode === 'text') {
      if (kind === 'act') throw invalid('請它做事的連線要送欄位（對方要讀得懂），不能只送一行文字');
      if (!t || t.length > 500) throw invalid('一行文字 1～500 字');
    } else if (y?.mode === 'json') {
      if (!t || new TextEncoder().encode(t).length > 8192) throw invalid('JSON 範本上限 8 KB');
    } else throw invalid('body.mode 只能是 fields、text 或 json');
    const bad = checkTemplate(t);
    if (bad) throw invalid(bad);
    if (y.mode === 'json') {
      try { renderDeliveryJson(t, {}); } catch { throw invalid('不是合法的 JSON 物件，請檢查括號、引號與逗號'); }
    }
    return { mode: y.mode, text: t };
  }
  // 新增、修改、測試共用。prev＝修改前；主機換了（或改成 http），沒重填的秘密不帶過去
  async function connIn(x, b, prev, base, test = false) {
    const c = prev ? structuredClone(prev) : { id: randId('con') };
    if (!test || b.name !== undefined) c.name = test ? text(b.name, 40) : nameIn(x, b.name ?? prev?.name, c.id);
    if (KINDS.includes(b.kind)) c.kind = b.kind; // notify＝送通知、act＝請它做事；舊的（teams 之類）不認得就當一般格式
    for (const [key, allowed] of [['subscriptions', Object.keys(PROJECT_EVENTS)], ['cardTypes', CARD_TYPES]]) {
      if (b[key] === undefined) continue;
      if (!Array.isArray(b[key]) || b[key].some(v => !allowed.includes(v))) throw invalid(`${key} 包含不支援的選項`);
      c[key] = allowed.filter(v => b[key].includes(v));
    }
    if (c.kind === 'act') c.subscriptions = [];
    if (b.retry !== undefined) {
      if (!Number.isInteger(b.retry) || b.retry < 0 || b.retry > 3) throw invalid('再試次數只能是 0～3');
      c.retry = b.retry;
    }
    if (b.timeoutSec !== undefined) {
      if (![5, 10].includes(b.timeoutSec)) throw invalid('等待時間只能是 5 或 10 秒');
      c.timeoutMs = b.timeoutSec * 1000;
    }
    if (b.autoPause !== undefined) {
      if (typeof b.autoPause !== 'boolean') throw invalid('autoPause 需為 true／false');
      c.autoPause = b.autoPause;
    }
    if (b.method !== undefined) { if (!METHODS.includes(b.method)) throw invalid('method 只能是 POST、PUT、PATCH'); c.method = b.method; }
    let moved = false;
    if (b.url !== undefined || !prev) {
      const chk = checkUrl(b.url, base);
      if (!chk.ok) badUrl(chk);
      if (!test) httpIn(chk, b);
      moved = !!prev && (chk.host !== prev.host || (chk.insecure && !prev.insecure));
      Object.assign(c, { host: chk.host, insecure: !!chk.insecure, urlEnc: await encrypt(chk.url) });
    }
    // 驗證方式：key／clearKey 是 575 的舊寫法（＝Bearer）
    const old = authOf(c), raw = b.auth !== undefined ? b.auth : b.key !== undefined && text(b.key, 1) ? { type: 'bearer', secret: b.key } : b.clearKey === true ? { type: 'none' } : null;
    let a = old;
    if (raw) {
      if (!AUTHS.includes(raw?.type)) throw invalid('驗證方式只能是 none、bearer、basic、header、hmac');
      a = { type: raw.type };
      if (raw.type === 'basic') { const u = text(raw.user, 201); if (!u || u.length > 200 || /[:\x00-\x1f]/.test(u)) throw invalid('帳號 1～200 字，不能有冒號'); a.user = u; }
      if (raw.type === 'header') { const n = text(raw.header, 65); if (!HEADER_NAME.test(n)) throw invalid('標頭名稱只能是英數與 - _'); if (reservedHeader(n.toLowerCase())) throw invalid(`「${n}」不能自己加，這個由平台處理`); a.header = n; }
      if (raw.type !== 'none') {
        const sec = raw.secret !== undefined ? keyIn(raw.secret) : '';
        if (raw.type === 'hmac' && sec && sec.length < 16) throw invalid('簽章密碼至少 16 字');
        if (sec) Object.assign(a, { secretEnc: await encrypt(sec), last4: sec.length >= 8 ? sec.slice(-4) : '' });
        else if (old.type === raw.type && old.secretEnc && !moved) Object.assign(a, { secretEnc: old.secretEnc, last4: old.last4 || '' });
        else throw invalid(moved ? '換了主機或改成 http 要重填金鑰（不會把舊金鑰送到新的地方）' : '這個驗證方式要填金鑰／密碼');
      }
    } else if (moved && old.secretEnc) throw invalid('換了主機或改成 http 要重填金鑰（不會把舊金鑰送到新的地方）');
    delete c.keyEnc; delete c.last4;
    c.auth = a;
    if (b.headers !== undefined) {
      if (!Array.isArray(b.headers) || b.headers.length > MAX_HEADERS) throw invalid(`其他標頭最多 ${MAX_HEADERS} 個`);
      const seen = new Set([a.header?.toLowerCase()].filter(Boolean)), out = [];
      for (const h of b.headers) {
        const n = text(h?.name, 65), k = n.toLowerCase();
        if (!HEADER_NAME.test(n)) throw invalid('標頭名稱只能是英數與 - _');
        if (reservedHeader(k)) throw invalid(`「${n}」不能自己加，這個由平台處理`);
        if (seen.has(k)) throw invalid(`標頭「${n}」重複了`);
        seen.add(k);
        if (h.value !== undefined) { const v = typeof h.value === 'string' ? h.value : ''; if (!v || v.length > 2000 || /[^\x20-\x7e]/.test(v)) throw invalid(`標頭「${n}」的值 1～2000 字，只能是英數與符號`); out.push({ name: n, valueEnc: await encrypt(v) }); continue; }
        const was = (prev?.headers || []).find(y => y.name.toLowerCase() === k);
        if (!was || moved) throw invalid(moved ? `換了主機，標頭「${n}」的值要重填` : `標頭「${n}」要填值`);
        out.push(was);
      }
      c.headers = out;
    } else if (moved && c.headers?.length) throw invalid('換了主機，其他標頭的值要重填');
    if (b.events !== undefined) {
      if (!Array.isArray(b.events) || b.events.length > MAX_EVENTS) throw invalid('什麼時候送：太多了');
      const seen = new Set();
      c.events = b.events.map(e => {
        const step = text(e?.step, 80), flow = text(e?.flow, 80);
        if (!step || !EVS.includes(e?.ev)) throw invalid('什麼時候送：要有步驟（或 *＝任何一步）與 start、done、back、stuck');
        return { ...(flow ? { flow } : {}), step, ev: e.ev };
      }).filter(e => { const k = `${e.flow || ''}|${e.step}|${e.ev}`; return !seen.has(k) && seen.add(k); });
    }
    if (b.body !== undefined) {
      const body = bodyIn(b.body, c.kind);
      if (body === null) delete c.body;
      else c.body = body;
    }
    if (c.body?.mode === 'text' && c.kind === 'act') throw invalid('請它做事的連線要送欄位（對方要讀得懂），不能只送一行文字');
    return c;
  }
  const sample = { id: 'run_test', type: 'test', card: 'DEMO-1', step: '開發', event: 'done', status: '進行中', link: '', at: '', title: '（範例）登入頁加上忘記密碼', owner: '小美', doer: '小明' };
  async function templateConn(pj, me, x, b, prev, base, test = false) {
    if (!b.templateId) {
      const t = prev?.template;
      if (t) {
        if (t.url && b.url !== undefined) throw invalid('範本固定的網址可用「換新版」更新');
        if (b.url !== undefined) {
          const checked = secureTemplateUrl(b.url, base);
          if (!checked.ok) badUrl(checked);
        }
        if (t.kind !== 'any' && b.kind !== undefined && b.kind !== t.kind) throw invalid('用途由範本指定');
        if (t.auth !== 'any' && b.auth !== undefined && (b.auth?.type !== t.auth || t.header && b.auth.header !== undefined && b.auth.header !== t.header)) throw invalid('驗證方式由範本指定');
        if (!t.allowBodyEdit && b.body !== undefined && JSON.stringify(bodyIn(b.body, prev.kind)) !== JSON.stringify(prev.body)) throw invalid('送出內容由範本指定');
      }
      return { conn: await connIn(x, b, prev, base, test) };
    }
    const t = (await templatesOf(pj)).find(y => y.id === b.templateId);
    if (!t) throw invalid('找不到這個連線範本');
    if (b.templateRevision !== t.revision) throw new ApiError(409, 'TEMPLATE_CHANGED', '範本已有新版，請重新開啟');
    if (prev && (prev.template?.id !== t.id || prev.template.revision >= t.revision)) throw invalid('只能換成本連線範本的新版');
    if (b.url !== undefined && t.url) throw invalid('範本固定的網址請填寫格');
    let url;
    try { url = t.url ? expandTemplateUrl(t.url, b.templateValues) : b.url; } catch (e) { throw invalid(e.message); }
    const checked = secureTemplateUrl(url, base);
    if (!checked.ok) badUrl(checked);
    const auth = t.auth === 'any' ? b.auth : { ...b.auth, type: t.auth, ...(t.header ? { header: t.header } : {}) };
    const kind = t.kind === 'any' ? (KINDS.includes(b.kind) ? b.kind : 'notify') : t.kind;
    const body = t.allowBodyEdit && b.body !== undefined ? b.body : t.body;
    const input = { ...b, url: checked.url, auth, kind, body };
    const conn = await connIn(x, input, prev, base, test);
    conn.template = t;
    if (!prev) return { conn };
    // Proof binds the successful test to the exact outgoing configuration and prior version.
    const digest = await sign('template-test|' + JSON.stringify([pj, me.id, prev.id, prev.template.revision, t.id, t.revision,
      checked.url, kind, conn.method || 'POST', conn.body, auth?.type, auth?.user, auth?.header, auth?.secret,
      authOf(prev).secretEnc, input.headers, prev.headers]));
    if (!test && b.templateTest !== digest) throw new ApiError(409, 'TEMPLATE_TEST_REQUIRED', '換範本前要用這份設定重新測試成功');
    return { conn, digest };
  }

  async function templateUsage(pj) {
    if (pj !== null) return (await extOf(pj)).conns;
    const rows = await db.all("SELECT value FROM app_settings WHERE key >= 'flowExt:' AND key < 'flowExt;'");
    return rows.flatMap(row => parse(row.value).conns || []);
  }
  async function templateList(pj) {
    const usage = await templateUsage(pj);
    // 全平台清單連內建的一起列（只能複製）
    const list = [...await storedTemplates(pj), ...(pj ? [] : BUILTIN_CONNECTION_TEMPLATES)];
    return { items: list.map(t => ({ ...t, usedBy: usage.filter(c => c.template?.id === t.id).map(({ id, name }) => ({ id, name })) })) };
  }
  async function editTemplate(pj, id, b, me, base) {
    const list = await storedTemplates(pj), prev = id && list.find(t => t.id === id);
    if (id && !prev) throw new ApiError(404, 'NOT_FOUND', '找不到可修改的範本');
    if (prev && b.revision !== prev.revision) throw new ApiError(409, 'TEMPLATE_CHANGED', '範本已有新版，請重新開啟');
    const name = text(b.name, 41);
    if (!name || name.length > 40 || list.some(t => t.id !== id && t.name === name)) throw invalid('範本名稱須為 1～40 字，不能重複');
    if (!prev && list.length >= 20) throw invalid('最多 20 個自訂範本');
    if (![...KINDS, 'any'].includes(b.kind) || !AUTHS.includes(b.auth)) throw invalid('請選用途與驗證方式');
    if (b.secret !== undefined || b.headers !== undefined || b.password !== undefined || b.key !== undefined) throw invalid('範本不能存金鑰、密碼或標頭值');
    const header = b.auth === 'header' ? text(b.header, 65) : '';
    if (b.auth === 'header' && (!HEADER_NAME.test(header) || reservedHeader(header.toLowerCase()))) throw invalid('請填可自訂的標頭名稱');
    const url = readTemplateUrl(b.url, value => secureTemplateUrl(value, base), invalid);
    const body = bodyIn(b.body, b.kind === 'any' ? 'act' : b.kind);
    if (!body) throw invalid('請選預設送出內容');
    const saved = { id: prev?.id || randId('tpl'), revision: (prev?.revision || 0) + 1, name, scope: pj === null ? 'platform' : 'project',
      ...url, kind: b.kind, auth: b.auth, ...(header ? { header } : {}), body, allowBodyEdit: b.allowBodyEdit === true };
    await setJson(templateKey(pj), prev ? list.map(t => t.id === id ? saved : t) : [...list, saved]);
    await event(pj ?? 'all', me, `${me.name} ${prev ? '修改' : '新增'}連線範本「${name}」`);
    return saved;
  }
  async function removeTemplate(pj, id, me) {
    const list = await storedTemplates(pj), found = list.find(t => t.id === id);
    if (!found) throw new ApiError(404, 'NOT_FOUND', '找不到可刪除的範本');
    const count = (await templateUsage(pj)).filter(c => c.template?.id === id).length;
    if (count) throw new ApiError(409, 'TEMPLATE_IN_USE', `還有 ${count} 條連線在用`);
    await setJson(templateKey(pj), list.filter(t => t.id !== id));
    await event(pj ?? 'all', me, `${me.name} 刪除連線範本「${found.name}」`);
    return { removed: id };
  }
  async function managePlatformTemplates(ctx, me) {
    await ready();
    human(me);
    if (!await isAdmin(ctx, me)) throw new ApiError(403, 'FORBIDDEN', '只有平台管理員能設定全平台範本');
  }
  route('GET', '/api/flow-ext/templates', async ({ ctx, me }) => {
    await managePlatformTemplates(ctx, me);
    return templateList(null);
  });
  route('POST', '/api/flow-ext/templates', async ({ ctx, me, req, base }) => {
    await managePlatformTemplates(ctx, me);
    return editTemplate(null, null, await readJson(req), me, base);
  });
  route('PUT', '/api/flow-ext/templates/:templateId', async ({ ctx, me, params, req, base }) => {
    await managePlatformTemplates(ctx, me);
    return editTemplate(null, params.templateId, await readJson(req), me, base);
  });
  route('DELETE', '/api/flow-ext/templates/:templateId', async ({ ctx, me, params }) => {
    await managePlatformTemplates(ctx, me);
    return removeTemplate(null, params.templateId, me);
  });
  route('POST', '/api/projects/:id/flow-ext/templates', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    return editTemplate(pj, null, await readJson(req), me, base);
  });
  route('PUT', '/api/projects/:id/flow-ext/templates/:templateId', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    return editTemplate(pj, params.templateId, await readJson(req), me, base);
  });
  route('DELETE', '/api/projects/:id/flow-ext/templates/:templateId', async ({ ctx, me, params }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    return removeTemplate(pj, params.templateId, me);
  });
  async function testConn(pj, c, base, persist) {
    const now = Date.now(), id = persist ? randId('dlv') : 'run_test';
    const out = await sendPayload(c, base, { ...sample, id, link: `${base}/#card/DEMO-1`, at: nowIso() }, id);
    if (persist) await deliveries.record({ id, project: pj, conn_id: c.id, conn_name: c.name, kind: 'test', event: 'test', tries: 1, created_at: now }, out, out.ok ? 'ok' : 'failed');
    const { targetHash, replayable, ...result } = out;
    return result;
  }
  route('GET', '/api/projects/:id/flow-ext', async ({ ctx, me, params }) => { const pj = pjOf(params); inProject(me, pj); return view(ctx, me, pj); });
  route('PUT', '/api/projects/:id/flow-ext', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const b = await readJson(req), x = await extOf(pj);
    for (const k of ['on', 'sendTitle']) if (b[k] !== undefined) {
      if (typeof b[k] !== 'boolean') throw invalid(k + ' 需為 true／false');
      if (x[k] !== b[k]) await event(pj, me, `${me.name} ${b[k] ? '打開' : '關掉'}${k === 'on' ? '流程的對外連線與腳本' : '對外送標題'}`);
      x[k] = b[k];
    }
    if (b.failTo !== undefined) {
      const t = b.failTo;
      let to = null;
      if (t !== null) {
        if (!['person', 'group', 'conn'].includes(t?.kind)) throw invalid('failTo 只能是 person、group、conn 或 null');
        const p = t.kind === 'person' ? (await peopleMap(ctx)).get(t.id) : null;
        if (t.kind === 'person' && !(p?.status === 'active' && projectsOf(p).includes(pj) && !roIn(p, pj))) throw invalid('這個人不在專案裡');
        if (t.kind === 'conn') connOf(x, t.id);
        to = { kind: t.kind, ...(t.kind === 'group' ? {} : { id: t.id }) };
      }
      if (!sameTo(x.failTo, to) && (x.failTo || to)) await event(pj, me, `${me.name} 改了流程失敗時通知誰`);
      x.failTo = to;
    }
    await save(pj, x, base);
    return view(ctx, me, pj);
  });
  route('POST', '/api/projects/:id/flow-ext/connections', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const b = await readJson(req), x = await extOf(pj);
    if (x.conns.length >= MAX_CONNS) throw invalid(`一個專案最多 ${MAX_CONNS} 條連線`);
    const { conn: c } = await templateConn(pj, me, x, b, null, base);
    Object.assign(c, { by: me.id, at: nowIso() });
    x.conns = [...x.conns, c];
    if (b.turnOn === true && !x.on) { x.on = true; await event(pj, me, `${me.name} 打開流程的對外連線與腳本`); } // 「完成並打開」
    await save(pj, x, base);
    await event(pj, me, `${me.name} 新增連線「${c.name}」（${c.host}）`);
    return { ...await view(ctx, me, pj), created: c.id };
  });
  route('PUT', '/api/projects/:id/flow-ext/connections/:connId', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const b = await readJson(req), x = await extOf(pj), was = connOf(x, params.connId);
    const { conn: c } = await templateConn(pj, me, x, b, was, base);
    const changed = authOf(c).secretEnc !== authOf(was).secretEnc;
    if (b.enabled !== undefined) { // 單條暫停／打開
      if (typeof b.enabled !== 'boolean') throw invalid('enabled 需為 true／false');
      if (b.enabled) { if (isOff(was)) c.resumedAt = Date.now(); delete c.enabled; delete c.offBy; delete c.offAt; delete c.offAuto; } else if (!isOff(was)) Object.assign(c, { enabled: false, offBy: me.id, offAt: nowIso() });
    }
    x.conns = x.conns.map(y => (y === was ? c : y));
    await save(pj, x, base);
    await event(pj, me, `${me.name} ${b.enabled === false && !isOff(was) ? '暫停' : b.enabled === true && isOff(was) ? '打開' : '修改'}連線「${c.name}」${changed ? '、換金鑰' : ''}`);
    return view(ctx, me, pj);
  });
  route('DELETE', '/api/projects/:id/flow-ext/connections/:connId', async ({ ctx, me, params, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const x = await extOf(pj), c = connOf(x, params.connId);
    x.conns = x.conns.filter(y => y !== c);
    if (sameTo(x.failTo, { kind: 'conn', id: c.id })) x.failTo = null;
    const st = await getJson(statKey(pj)); if (st?.[c.id]) { delete st[c.id]; await setJson(statKey(pj), st); }
    await save(pj, x, base);
    await event(pj, me, `${me.name} 刪除連線「${c.name}」`);
    return view(ctx, me, pj);
  });
  route('POST', '/api/projects/:id/flow-ext/connections/:connId/test', async ({ ctx, me, params, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const c = connOf(await extOf(pj), params.connId);
    return testConn(pj, c, base, true);
  });
  // 新增、修改到一半先送一則測試（不存）；修改時沒重填的秘密用存著的
  route('POST', '/api/projects/:id/flow-ext/test', async ({ ctx, me, params, req, base }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const b = await readJson(req), x = await extOf(pj), prev = b.connId ? connOf(x, b.connId) : null;
    const { conn, digest } = await templateConn(pj, me, x, b, prev, base, true);
    const result = await testConn(pj, conn, base, false);
    return result.ok && digest ? { ...result, templateTest: digest } : result;
  });

  // 紀錄：專案負責人能看內容；一般成員只看得到可見連線的投遞結果。
  const logPath = '/api/projects/:id/flow-ext/deliveries';
  const dateText = t => new Date(t).toISOString();
  const historyCutoff = () => Date.now() - RETENTION_MS;
  const canReplay = (r, x) => ['notify', 'event', 'replay'].includes(r.kind) && r.replayable === 1
    && ['ok', 'failed'].includes(r.state) && x.on && x.conns.some(k => k.id === r.conn_id && k.kind !== 'act' && !isOff(k));
  async function historyScope(ctx, me, pj) {
    inProject(me, pj);
    await ready();
    const full = me.kind === 'human' && !roIn(me, pj) && await isManager(ctx, me, pj), x = await extOf(pj);
    return { x, full, visible: x.conns.filter(c => !isOff(c)).map(c => c.id) };
  }
  const summary = (r, x, full) => ({ id: r.id, state: r.state, card: r.card_key, at: dateText(r.updated_at),
    ...(full ? { kind: r.kind, event: r.event, name: r.conn_name, tries: r.tries, canReplay: canReplay(r, x) } : {}) });
  route('GET', logPath, async ({ ctx, me, params, url }) => {
    const pj = pjOf(params), { x, full, visible } = await historyScope(ctx, me, pj);
    const conn = url.searchParams.get('connection'), cursor = url.searchParams.get('before');
    if (!full && (!visible.length || conn && !visible.includes(conn))) return { items: [], next: null };
    const before = cursor && /^(\d{13}):([\w-]{6,80})$/.exec(cursor);
    if (cursor && !before) throw invalid('紀錄游標格式不對');
    const args = [pj, historyCutoff()];
    let where = 'project=? AND created_at>=?';
    if (conn) { where += ' AND conn_id=?'; args.push(conn); }
    if (!full) { where += ' AND conn_id IN (SELECT value FROM json_each(?))'; args.push(JSON.stringify(visible)); }
    if (before) { where += ' AND (created_at,id)<(?,?)'; args.push(Number(before[1]), before[2]); }
    const rows = await db.all(`SELECT id, conn_id, conn_name, kind, event, state, card_key, tries, replayable, updated_at, created_at
      FROM flow_deliveries WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 21`, ...args);
    const last = rows.length > 20 ? rows[19] : null;
    return { items: rows.slice(0, 20).map(r => summary(r, x, full)), next: last ? `${last.created_at}:${last.id}` : null };
  });
  async function historyItem(pj, id) {
    const r = await deliveries.get(id);
    if (!r || r.project !== pj || r.created_at < historyCutoff()) throw new ApiError(404, 'NOT_FOUND', '找不到這筆紀錄');
    return r;
  }
  route('GET', logPath + '/:deliveryId', async ({ ctx, me, params }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const r = await historyItem(pj, params.deliveryId), x = await extOf(pj);
    return { ...summary(r, x, true), request: parse(r.request, null), response: r.response, status: r.status, ms: r.ms, error: r.error };
  });
  route('POST', logPath + '/:deliveryId/replay', async ({ ctx, me, params }) => {
    const pj = pjOf(params);
    await manage(ctx, me, pj);
    const r = await historyItem(pj, params.deliveryId), x = await extOf(pj), saved = parse(r.request, null);
    if (!canReplay(r, x) || !saved?.body || !r.target_hash) throw new ApiError(409, 'CANNOT_REPLAY', '這筆紀錄不能再送一次');
    const c = connOf(x, r.conn_id);
    if (await sha256(await decrypt(c.urlEnc)) !== r.target_hash || (c.method || 'POST') !== saved.method) throw new ApiError(409, 'CANNOT_REPLAY', '連線網址或方法已變更，原紀錄不能重送');
    const id = randId('dlv');
    await deliveries.queue({ id, project: pj, conn_id: c.id, conn_name: c.name, kind: 'replay', event: r.event,
      card_seq: r.card_seq, card_key: r.card_key, max_tries: 1, created_at: Date.now(),
      input: { payload: saved.body, targetHash: r.target_hash, method: saved.method } });
    background(() => sendDelivery(id));
    return { id, state: 'queued' };
  });

  // ---- 卡片走到就排工作：每件事用 dedupe 只排一次，重算幾次都一樣 ----
  const ev = (c, stepId, name, value, byId = 'system', reason = null) => db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', c.seq, stepId, null, name, null, JSON.stringify(value), reason, byId, nowIso());
  const log = (c, line, by = 'system', via = '系統') => db.run('INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (?,?,?,?,?)', c.seq, nowIso(), by, via, line.slice(0, 500));
  // 等外面觸發的回報網址（路徑）；只給專案負責人看
  const hookPath = async id => `/api/flow-callback/${id}/${await sign('flow-callback|' + id)}`;
  async function dispatch(c, f, steps, ctx, me = null) {
    const { flow } = f;
    const x = await extOf(c.project), subscribed = x.conns.some(k => k.kind !== 'act' && !isOff(k) && k.events?.length); // 連線自己勾了事件，流程沒設通知也要送
    if (!hasExt(flow) && !subscribed) { for (const s of steps) if (s.decision) { s.decision.sentCount = 0; delete s.decision.range; } return; }
    const have = f.runs = await db.all('SELECT * FROM flow_runs WHERE card_seq = ? ORDER BY created_at DESC', c.seq), keys = new Set(have.map(r => r.dedupe)), resets = resetsOf(f.v2.events), now = Date.now(), add = [], autoRows = [];
    const scripts = flow.steps.some(s => s.auto?.type === 'script') ? await scriptsOf(ctx, c.project) : [];
    const row = (s, kind, evn, ref, dedupe, o = {}) => {
      if (keys.has(dedupe)) return null;
      keys.add(dedupe);
      const r = { id: randId('run'), project: c.project, card_seq: c.seq, step_id: s.id, kind, ev: evn, ref, dedupe, state: 'queued', tries: 0, max_tries: 3, next_at: now, launcher_id: null, claim_hash: null, result: null, created_at: now, updated_at: now, ...o };
      add.push(r);
      return r;
    };
    const closed = ['已封存', '已完成'].includes(c.status) && !f.v2.lock.state; // 套流程之前就完成的卡不動
    if (!closed) for (const s of flow.steps) {
      const cur = steps.find(y => y.stepId === s.id), seq = resets.seq.get(s.id) || 0;
      if (!cur || cur.status === 'notRun') continue;
      // 連線自己勾的「什麼時候送」跟流程步驟上的通知一起算（暫停的、不是送通知的不算）
      const subs = x.conns.filter(k => k.kind !== 'act' && !isOff(k) && (k.events || []).length).flatMap(k => k.events.filter(e => (e.step === '*' || e.step === s.id) && (!e.flow || e.flow === flow.id || flow.id?.startsWith(e.flow + '-'))).map(e => ({ id: 'c_' + k.id + '_' + e.ev, ev: e.ev, to: { kind: 'conn', id: k.id } })));
      const hooks = [...(s.hooks || []), ...subs.filter((h, i) => subs.findIndex(y => y.id === h.id) === i && !(s.hooks || []).some(y => y.ev === h.ev && sameTo(y.to, h.to)))];
      const stuck = cur.status === 'stuck' || cur.auto?.state === 'failed' || (cur.status === 'ready' && cur.phase === 'before') || (cur.conditions || []).some(y => y.state === 'escalated'), tag = 'stuck:' + seq + ':' + (cur.auto?.gen || 0);
      // 專案的「失敗通知誰」：卡住、自動最後失敗各一次；這一步自己已經通知同一個對象就不送第二次
      if (stuck && x.failTo && !hooks.some(h => h.ev === 'stuck' && sameTo(h.to, x.failTo))) row(s, 'notify', 'stuck', JSON.stringify(x.failTo), `f:${c.seq}:${s.id}:${tag}`, x.failTo.kind === 'conn' && !x.on ? { state: 'off', next_at: null } : {});
      for (const h of hooks) {
        const conn = h.to.kind === 'conn' ? x.conns.find(k => k.id === h.to.id) : null;
        if (conn && !matchesCard(conn, c)) continue;
        const k = `h:${c.seq}:${s.id}:${h.id}:`, o = { ...(conn ? { max_tries: maxTries(conn) } : {}), ...(h.to.kind === 'conn' && !x.on ? { state: 'off', next_at: null } : {}) };
        const fire = tag => row(s, 'notify', h.ev, JSON.stringify(h.ev === 'start' && cur.doerWoken && h.to.kind !== 'conn' && h.to.kind !== 'group' ? { ...h.to, skip: cur.doer.participantId } : h.to), k + tag, o); // skip：輪到他的那則已經叫醒，開始通知不再發一次
        if (h.ev === 'start' && ['ready', 'review', 'done'].includes(cur.status)) fire('start:' + seq);
        else if (h.ev === 'done' && cur.status === 'done') fire('done:' + Math.max(seq, cur.decision ? f.v2.events.filter(e => e.ev === 'choose' && e.step_id === s.id).at(-1)?.seq || 0 : 0));
        else if (h.ev === 'stuck' && stuck) fire(tag);
        else if (h.ev === 'back') { const b = f.v2.events.filter(e => e.ev === 'back' && !parse(e.value).why && (parse(e.value).tos || [parse(e.value).to]).includes(s.id)).at(-1); if (b) fire('back:' + b.seq); }
      }
      if (s.auto && cur.auto?.open && cur.auto.state === 'idle') {
        const conn = s.auto.type === 'api' ? x.conns.find(y => y.id === s.auto.conn) : null, script = s.auto.type === 'script' ? scripts.find(y => y.id === s.auto.script) : null;
        const trig = s.auto.type === 'trigger'; // 等外面觸發：不送東西，專案沒有任何連線也能用；全部暫停時照樣找人
        const why = trig ? (!x.on && x.conns.length ? '專案的連線與腳本全部暫停中' : null) : !x.on ? '專案沒有打開對外連線與腳本' : s.auto.type === 'api' && !conn ? '連線被刪掉了' : s.auto.type === 'api' && isOff(conn) ? `連線「${conn.name}」暫停中` : s.auto.type === 'script' && !script ? '腳本沒有登記了，或電腦停用了' : null;
        const r = row(s, s.auto.type, 'run', s.auto.conn || s.auto.script || 'trigger', `a:${c.seq}:${s.id}:${cur.auto.gen}`, { max_tries: 1 + s.auto.retry, ...(why ? { state: 'failed', next_at: null, result: why } : trig ? { state: 'waiting', tries: 1, next_at: now + s.auto.timeoutMin * MIN } : s.auto.type === 'script' ? { launcher_id: script.launcherId, next_at: now + s.auto.timeoutMin * MIN } : {}) });
        if (r) autoRows.push([s, r, why]);
        else { // 排好了但「開始跑」那筆沒寫到（寫到一半中斷）：補上，不會卡在沒開始
          const was = have.find(y => y.dedupe === `a:${c.seq}:${s.id}:${cur.auto.gen}`);
          if (was) { await ev(c, s.id, 'autoRun', { run: was.id }); if (was.state === 'failed') await ev(c, s.id, 'autoFail', { run: was.id, final: true, note: was.result || '', kind: 'direct' }); Object.assign(cur.auto, { state: was.state === 'failed' ? 'failed' : 'running', run: was.id }); }
        }
      }
    }
    if (add.length) {
      const done = [];
      for (const r of add) {
        const w = await db.run(`INSERT INTO flow_runs (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(',')}) ON CONFLICT (dedupe) DO NOTHING`, ...Object.values(r));
        if (w.changes) done.push(r);
      }
      f.runs = [...done, ...have];
      for (const [s, r, why] of autoRows) {
        if (!done.includes(r)) continue;
        await ev(c, s.id, 'autoRun', { run: r.id });
        if (why) { await ev(c, s.id, 'autoFail', { run: r.id, final: true, note: why, kind: 'direct' }); await log(c, `流程「${s.name}」自動步驟沒有跑：${why}`); background(() => askPeople(c, s, why).then(() => recalc(c))); }
        Object.assign(steps.find(y => y.stepId === s.id).auto, { state: why ? 'failed' : 'running', run: r.id, tries: 1, ...(why ? { result: why, failKind: 'direct' } : {}) });
      }
      const go = done.filter(r => r.state === 'queued' && r.kind !== 'script');
      if (go.length) background(async () => { for (const r of go) await send(r.id); });
    }
    let lead = null;
    for (const s of steps) {
      if (s.auto) {
        const r = f.runs.find(y => y.id === s.auto.run), sc = scripts.find(y => y.id === s.auto.ref);
        s.auto.name = s.auto.type === 'trigger' ? '' : s.auto.type === 'api' ? x.conns.find(y => y.id === s.auto.ref)?.name || '（連線被刪掉）' : sc?.name || '（腳本沒有登記）';
        if (s.auto.type === 'trigger' && r?.state === 'waiting' && s.auto.state === 'running' && (lead ??= me?.kind === 'human' && !roIn(me, c.project) && await isManager(ctx, me, c.project))) s.auto.callback = await hookPath(r.id);
        if (r && s.auto.state === 'running') Object.assign(s.auto, { tries: Math.max(1, r.tries), ...(r.state === 'queued' && r.kind !== 'script' && r.tries ? { state: 'queued', nextAt: new Date(r.next_at).toISOString() } : r.next_at ? { deadline: new Date(r.next_at).toISOString() } : {}), ...(r.result ? { lastError: r.result } : {}) });
        if (sc && ['running', 'queued', 'idle'].includes(s.auto.state)) s.auto.launcher = { name: sc.launcherName, online: sc.online, lastSeenAt: sc.lastSeenAt };
      }
      if (s.decision) { const set = new Set(s.decision.range); s.decision.sentCount = f.runs.filter(r => set.has(r.step_id) && ['sending', 'waiting', 'ok'].includes(r.state)).length; delete s.decision.range; }
    }
    f.notices = f.runs.slice(0, 30).map(r => {
      const to = r.kind === 'notify' ? parse(r.ref) : null;
      if (to) delete to.skip;
      return { id: r.id, stepId: r.step_id, kind: r.kind, ...(to ? { ev: r.ev, to: to.kind === 'conn' ? { kind: 'conn', name: x.conns.find(y => y.id === to.id)?.name || '（連線被刪掉）' } : to } : {}), state: r.state, tries: r.tries, at: new Date(r.updated_at).toISOString(), ...(r.result && r.state !== 'ok' ? { error: r.result } : {}) };
    });
  }

  // ---- 找人 ----
  async function peopleFor(c, w) {
    const people = await peopleMap({}), ok = [...people.values()].filter(p => p.status === 'active' && projectsOf(p).includes(c.project) && !roIn(p, c.project));
    if (w?.kind === 'person') return ok.filter(p => p.id === w.id);
    if (w?.kind === 'role') return ok.filter(p => roleNamesIn(p, c.project).includes(w.id));
    const out = [];
    for (const p of ok) if (p.kind === 'human' && await isManager({}, p, c.project)) out.push(p);
    return out;
  }
  // 平台自動發：借卡片負責人的名義，不能是收件人自己（跟逾時提醒同一個做法）
  async function say(c, to, body, requestId, ask) {
    await ready();
    const people = await peopleMap({}), ids = to.map(p => p.id), ok = id => people.get(id)?.status === 'active' && projectsOf(people.get(id)).includes(c.project) && !roIn(people.get(id), c.project) && !ids.includes(id);
    const author = [c.owner_id, ...people.keys()].find(ok);
    if (!author) return false;
    await createMessage({}, people.get(author), { project: c.project, text: body, recipientIds: ids, replyFrom: ask && ids.length ? [ids[0]] : [], requestId });
    return true;
  }
  async function askPeople(c, s, why) {
    try {
      const some = (await peopleFor(c, s.auto.fail)).filter(p => p.kind === 'human'), to = some.length ? some : await peopleFor(c, { kind: 'lead' });
      if (to.length) await say(c, to, `[需確認] ${cardKey(c)}「${s.name}」自動步驟失敗，要你決定。\n原因：${why}\n選項：\n- 再跑一次\n- 放行（寫原因）\n- 整張停掉（寫原因）\n（到卡片上按）`, `flowauto_${c.seq}_${s.id}_${Date.now()}`, true);
    } catch (e) { console.error('flow ext notice failed:', e.message); }
  }

  // ---- 送出 ----
  async function markDelivery(pj, conn, out) {
    await stat(pj, conn.id, out.ok, out.error);
    if (out.ok || !conn.autoPause || !out.request) return;
    const recent = await db.all(`SELECT state FROM flow_deliveries WHERE project=? AND conn_id=?
      AND state IN ('ok','failed') AND request IS NOT NULL AND kind<>'test' AND created_at>=?
      ORDER BY created_at DESC, id DESC LIMIT 3`, pj, conn.id, Math.max(conn.resumedAt || 0, historyCutoff()));
    if (recent.length !== 3 || recent.some(row => row.state !== 'failed')) return;
    const k = settingKey(pj);
    // 改目前設定裡這一條，避免以舊設定蓋掉管理員剛儲存的其他連線。
    const changed = db.kind === 'postgres'
      ? await db.run(`UPDATE app_settings a SET value = jsonb_set(a.value::jsonb,
          ARRAY['conns', (j.i - 1)::text], j.conn || jsonb_build_object('enabled', false, 'offAuto', true, 'offAt', ?::text))::text
          FROM LATERAL jsonb_array_elements((SELECT value::jsonb FROM app_settings WHERE key = ?) -> 'conns')
            WITH ORDINALITY AS j(conn, i)
          WHERE a.key = ? AND a.value::jsonb -> 'conns' -> ((j.i - 1)::int) = j.conn
            AND j.conn ->> 'id' = ? AND j.conn ->> 'autoPause' IN ('true','1')
            AND COALESCE(j.conn ->> 'enabled', 'true') IN ('true','1')`, nowIso(), k, k, conn.id)
      : await db.run(`UPDATE app_settings SET value=(
      SELECT json_set(app_settings.value, j.fullkey || '.enabled', json('false'), j.fullkey || '.offAuto', json('true'), j.fullkey || '.offAt', ?)
      FROM json_each(app_settings.value, '$.conns') j WHERE json_extract(j.value, '$.id')=?
        AND json_extract(j.value, '$.autoPause')=1 AND coalesce(json_extract(j.value, '$.enabled'),1)=1)
      WHERE key=? AND EXISTS (SELECT 1 FROM json_each(app_settings.value, '$.conns') j
        WHERE json_extract(j.value, '$.id')=? AND json_extract(j.value, '$.autoPause')=1
          AND coalesce(json_extract(j.value, '$.enabled'),1)=1)`, nowIso(), conn.id, k, conn.id);
    if (changed.changes) await db.run('INSERT INTO project_events (project_id, at, actor_id, text) VALUES (?,?,?,?)',
      pj, nowIso(), 'system', `連線「${conn.name}」連續 3 筆失敗，已自動暫停`);
  }

  async function messageStatements(pj, id, body, cardSeq) {
    const evn = body.startsWith('[需確認]') ? 'message.ask' : body.startsWith('[受阻]') ? 'message.blocked' : null;
    if (!evn || !pj) return [];
    const x = await extOf(pj);
    if (!x.on) return [];
    const eligible = x.conns.filter(y => y.kind !== 'act' && !isOff(y) && y.subscriptions?.includes(evn));
    if (!eligible.length) return [];
    const card = cardSeq ? await db.get('SELECT * FROM cards WHERE seq=? AND project=?', cardSeq, pj) : null;
    const statements = [];
    for (const conn of eligible.filter(y => matchesCard(y, card))) {
      const key = 'msgdlv_' + await sha256(id + '|' + conn.id);
      statements.push(deliveries.statement({ id: key, project: pj, conn_id: conn.id, conn_name: conn.name, kind: 'event', event: evn,
        card_seq: card?.seq, card_key: card && cardKey(card), max_tries: maxTries(conn), created_at: Date.now(),
        input: { messageId: id, title: card?.title, status: card?.status, ownerId: card?.owner_id, endpoint: conn.urlEnc, at: nowIso() } }));
    }
    return statements;
  }

  async function sendDelivery(id, now = Date.now()) {
    const took = await deliveries.claim(id, now, RETRY_MS);
    const r = await deliveries.get(id);
    if (!r) return;
    if (!took.changes) {
      if (r.state === 'sending' && r.next_at <= now && r.tries >= r.max_tries) {
        await deliveries.finish(r, { ok: false, error: '送到一半中斷' }, r.card_key, null);
      }
      return;
    }
    const x = await extOf(r.project), conn = x.conns.find(y => y.id === r.conn_id), src = parse(r.input);
    const card = r.card_seq ? await db.get('SELECT * FROM cards WHERE seq=? AND project=?', r.card_seq, r.project) : null;
    const cardLabel = r.card_key || (card && cardKey(card));
    let out;
    if (!x.on || !conn || isOff(conn) || conn.kind === 'act') {
      out = { ok: false, error: '連線已暫停或刪除', stop: true };
    } else if (r.kind === 'replay') {
      out = (conn.method || 'POST') === src.method ? await post(conn, x.base, src.payload, r.id, src.targetHash)
        : { ok: false, error: '連線方法已變更，原紀錄不能重送', stop: true };
    } else if (!conn.subscriptions?.includes(r.event) || !matchesCard(conn, card) || (r.card_seq && !card) || src.endpoint !== conn.urlEnc) {
      out = { ok: false, error: '卡片或事件訂閱已變更', stop: true };
    } else {
      const people = wants(conn, 'owner') && src.ownerId ? await peopleMap({}) : null;
      const msg = wants(conn, 'message') && src.messageId ? await db.get('SELECT text FROM messages WHERE id=? AND project=?', src.messageId, r.project) : null;
      out = await sendPayload(conn, x.base, { id: r.id, type: 'event', event: r.event, card: cardLabel || '', status: src.status || '',
        title: src.title || '', owner: people?.get(src.ownerId)?.name || '', message: msg?.text || '', at: src.at || dateText(r.created_at),
        link: cardLabel && x.base ? `${x.base}/#card/${encodeURIComponent(cardLabel)}` : '' }, r.id);
    }
    const next = !out.ok && !out.stop && r.tries < r.max_tries ? now + RETRY_MS : null;
    const saved = await deliveries.finish(r, out, cardLabel, next);
    if (saved.changes && conn && out.request && !next) await markDelivery(r.project, conn, out);
  }

  async function context(r) {
    const c = await db.get('SELECT * FROM cards WHERE seq = ?', r.card_seq);
    const lock = c && await db.get('SELECT snapshot FROM card_flows WHERE card_seq = ?', c.seq);
    const flow = lock ? parse(lock.snapshot, null) : null, s = flow?.steps?.find(y => y.id === r.step_id);
    return s ? { c, flow, s, x: await extOf(c.project) } : null;
  }
  async function send(id) {
    const now = Date.now();
    const took = await db.run("UPDATE flow_runs SET state = 'sending', tries = tries + 1, next_at = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND kind <> 'script'", now + RETRY_MS, now, id);
    if (!took.changes) return;
    const r = await db.get('SELECT * FROM flow_runs WHERE id = ?', id), k = await context(r);
    if (!k) return finish(r, 'failed', '卡片或步驟不見了');
    const { c, s, x } = k;
    if (r.kind === 'api' && !await current(c, s, r)) return finish(r, 'failed', '這一步已經作廢');
    let out;
    const to = r.kind === 'notify' ? parse(r.ref) : null;
    let chosenLabel = '';
    if (r.kind === 'notify' && s.kind === 'decision' && r.ev === 'done') {
      const ch = await db.get("SELECT value FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = 'choose' ORDER BY seq DESC LIMIT 1", c.seq, s.id);
      const optId = ch ? parse(ch.value).optionId : '';
      chosenLabel = (s.decision?.options || []).find(o => o.id === optId)?.label || '';
    }
    const evLabel = s.kind === 'decision' && r.ev === 'done'
      ? (chosenLabel ? `決定後（選了「${chosenLabel}」）` : '決定後')
      : EV_TEXT[r.ev];
    if (to && to.kind !== 'conn') {
      try {
        const all = to.kind === 'group' ? [] : await peopleFor(c, to), people = all.filter(p => p.id !== to.skip);
        if (all.length && !people.length) return finish(r, 'ok', '');
        out = to.kind !== 'group' && !people.length ? { ok: false, error: '找不到要通知的人', stop: true } : await say(c, people, `[通知] ${cardKey(c)}「${s.name}」${evLabel}（流程設定的通知）`, 'flowhook_' + r.id, false) ? { ok: true } : { ok: false, error: '沒有合適的人可以代發', stop: true };
      } catch (e) { out = { ok: false, error: text(e.message, 100) || '發不出去' }; }
    } else {
      const conn = x.conns.find(y => y.id === (to ? to.id : r.ref));
      if (!x.on || !conn || isOff(conn)) out = { ok: false, error: !x.on ? '專案沒有打開對外連線與腳本' : !conn ? '連線被刪掉了' : `連線「${conn.name}」暫停中`, stop: true };
      else {
        const people = wants(conn, 'owner') || wants(conn, 'doer') ? await peopleMap({}) : null, as = wants(conn, 'doer') ? await db.get("SELECT value FROM card_step_events WHERE card_seq = ? AND step_id = ? AND ev = 'assign' ORDER BY seq DESC LIMIT 1", c.seq, s.id) : null;
        const v = { id: r.id, type: r.kind, event: r.ev, card: cardKey(c), step: s.name, status: c.status, link: x.base ? `${x.base}/#card/${encodeURIComponent(cardKey(c) || '')}` : '', at: nowIso(), title: c.title, sendTitle: x.sendTitle,
          owner: people?.get(c.owner_id)?.name || '', doer: as ? people?.get(parse(as.value).to)?.name || '' : '',
          ...(s.kind === 'decision' && r.ev === 'done' ? { eventLabel: evLabel, ...(chosenLabel ? { choice: chosenLabel } : {}) } : {}) };
        out = await sendPayload(conn, x.base, v, r.id, r.kind === 'api' && s.auto.reply === 'callback' && x.base ? { callback: `${x.base}/api/flow-callback/${r.id}/${await sign('flow-callback|' + r.id)}` } : null);
        const final = out.ok || out.stop || r.tries >= r.max_tries;
        try {
          await deliveries.record({ id: r.id, project: c.project, conn_id: conn.id, conn_name: conn.name, kind: r.kind,
            event: r.ev, card_seq: c.seq, card_key: cardKey(c), tries: r.tries, created_at: r.created_at },
          out, out.ok ? 'ok' : final ? 'failed' : 'queued');
          if (final) await markDelivery(c.project, conn, out);
        } catch (e) { console.error('flow delivery history failed:', e.message); }
      }
    }
    if (out.ok && r.kind === 'api' && s.auto.reply === 'callback') { // 回報可能比回應先到：還在 sending 才改成等
      await db.run("UPDATE flow_runs SET state = 'waiting', next_at = ?, result = NULL, updated_at = ? WHERE id = ? AND state = 'sending'", Date.now() + s.auto.timeoutMin * MIN, Date.now(), r.id);
      return;
    }
    if (out.ok) return finish(r, 'ok', r.kind === 'api' ? `對方回 ${out.status}` : '');
    return failed(r, out.error, out.stop);
  }
  // 這一步現在跑的是不是這一筆（退回、改選、再跑之後，舊的結果不算）
  async function current(c, s, r) {
    const events = await db.all('SELECT * FROM card_step_events WHERE card_seq = ? ORDER BY seq', c.seq), a = autoState(s, events, resetsOf(events));
    return a.state === 'running' && a.run === r.id;
  }
  async function failed(r, why, stop = false) {
    if (stop || r.tries >= r.max_tries) return finish(r, 'failed', why, null, stop ? 'direct' : 'retry'); // direct＝重跑沒用，不吃重跑次數
    const now = Date.now(), k = r.kind === 'script' ? await context(r) : null;
    await db.run(`UPDATE flow_runs SET state = 'queued', claim_hash = NULL, next_at = ?, result = ?, updated_at = ? WHERE id = ? AND tries = ? AND state IN ${OPEN}`, now + (k ? (k.s.auto?.timeoutMin || 60) * MIN : RETRY_MS), why, now, r.id, r.tries);
    return false;
  }
  // 結束一筆：只有還沒結案的才寫（重複回報不重算）
  async function finish(r, state, note, link = null, kind = 'direct') {
    const w = await db.run(`UPDATE flow_runs SET state = ?, next_at = NULL, result = ?, updated_at = ? WHERE id = ? AND state IN ${OPEN}`, state, text(note, 500) || null, Date.now(), r.id);
    if (!w.changes) return false;
    const k = await context(r);
    if (!k) return true;
    const { c, s } = k;
    if (r.kind === 'notify') {
      if (state !== 'failed') return true;
      await log(c, `流程「${s.name}」${EV_TEXT[r.ev]}的通知沒送出去：${note}`);
      const to = k.x.failTo; // 送「失敗通知」這一則失敗（f:）不再觸發；對象就是送不到的那個也不送，免得繞圈
      if (r.dedupe.startsWith('h:') && to && !sameTo(to, parse(r.ref)) && !(to.kind === 'conn' && !k.x.on)) {
        const now = Date.now(), n = { id: randId('run'), project: c.project, card_seq: c.seq, step_id: s.id, kind: 'notify', ev: 'notifyFail', ref: JSON.stringify(to), dedupe: `f:${c.seq}:${s.id}:notify:${r.id}`, state: 'queued', max_tries: 3, next_at: now, created_at: now, updated_at: now };
        const added = await db.run(`INSERT INTO flow_runs (${Object.keys(n).join(', ')}) VALUES (${Object.keys(n).map(() => '?').join(',')}) ON CONFLICT (dedupe) DO NOTHING`, ...Object.values(n));
        if (added.changes) background(() => send(n.id));
      }
      return true;
    }
    if (!await current(c, s, r)) { await log(c, `流程「${s.name}」舊的自動結果不採用（這一步已經重來）`); return true; }
    if (state === 'ok') {
      await ev(c, s.id, 'autoOk', { run: r.id, ...(note ? { note: text(note, 500) } : {}), ...(link ? { link } : {}) });
      await give(c, s, link || '自動：成功');
      await log(c, `流程「${s.name}」自動步驟成功${note ? '：' + note : ''}`);
    } else {
      await ev(c, s.id, 'autoFail', { run: r.id, final: true, note: text(note, 500), kind });
      await log(c, `流程「${s.name}」自動步驟失敗（試了 ${Math.max(1, r.tries)} 次）：${note}`);
      await askPeople(c, s, text(note, 200));
    }
    await recalc(c);
    return true;
  }
  // 自動步驟「要交」的算交了
  async function give(c, s, value, byId = 'system') {
    for (const cond of s.conditions.pass) {
      let n = 0;
      for (const i of cond.items || []) {
        const ref = i.key === 'written' ? 'written:' + (++n) : i.key;
        await db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', c.seq, s.id, cond.id, 'report', null, JSON.stringify({ key: i.key, ref, ...(i.label ? { label: i.label } : {}), value }), null, byId, nowIso());
      }
    }
  }
  async function recalc(c) {
    await ready();
    const people = await peopleMap({}), me = people.get(c.owner_id) || people.get(c.created_by);
    await v2after(c, { system: true }, me).catch(e => console.error('flow ext recalc failed:', e.message));
  }

  // ---- 人決定：再跑、放行、停掉 ----
  async function decide(c, step, me, choice, reason) {
    if (choice === 'retry') await ev(c, step.id, 'autoRetry', {}, me.id, reason || null);
    else if (choice === 'release') { await ev(c, step.id, 'autoRelease', { note: '放行' }, me.id, reason); await give(c, step, '放行：' + reason, me.id); }
    else await db.run('INSERT INTO card_step_events (card_seq, step_id, condition_id, ev, round, value, reason, by_id, at) VALUES (?,?,?,?,?,?,?,?,?)', c.seq, step.id, 'sys', 'stop', null, null, reason, me.id, nowIso());
    await log(c, `流程「${step.name}」自動步驟：${{ retry: '再跑一次', release: '放行', stop: '整張停掉' }[choice]}${reason ? '：' + reason : ''}`, me.id, '網頁');
  }

  // ---- 對方回報：簽章不對不碰資料庫 ----
  route('POST', '/api/flow-callback/:runId/:sig', async ({ params, req }) => {
    const nope = () => new ApiError(404, 'NOT_FOUND', '找不到');
    if (!/^run_[A-Za-z0-9_-]{6,64}$/.test(params.runId) || !/^[0-9a-f]{64}$/.test(params.sig)) throw nope();
    const good = await sign('flow-callback|' + params.runId);
    let diff = 0;
    for (let i = 0; i < 64; i++) diff |= good.charCodeAt(i) ^ params.sig.charCodeAt(i);
    if (diff) throw nope();
    const b = await readJson(req, 8192);
    if (typeof b?.ok !== 'boolean' || (b.retryable !== undefined && typeof b.retryable !== 'boolean')) throw invalid('ok、retryable 需為 true／false');
    const r = await db.get('SELECT * FROM flow_runs WHERE id = ?', params.runId);
    if (!r || !['api', 'trigger'].includes(r.kind)) throw nope();
    if (['ok', 'failed'].includes(r.state)) { if ((r.state === 'ok') === b.ok) return { ok: true, repeated: true }; throw new ApiError(409, 'CLOSED', '這一筆已經結案'); }
    if (!['sending', 'waiting'].includes(r.state)) throw new ApiError(409, 'NOT_WAITING', '現在沒有在等回報');
    if (r.kind === 'trigger') { // 這一步已經退回、重來：舊網址作廢
      if (r.next_at <= Date.now()) {
        await finish(r, 'failed', '期限到了，外面沒有打進來');
        throw new ApiError(409, 'CLOSED', '回報網址已過期');
      }
      await ready();
      const k = await context(r);
      if (!k || !await current(k.c, k.s, r)) { await finish(r, 'failed', '這一步已經重來，舊的網址不算'); throw new ApiError(409, 'CLOSED', '這一筆已經結案'); }
    }
    const mask = deliveryMask([params.sig]);
    const note = mask.text(text(b.note, 500)), link = /^https:\/\/[^\s"'<>]{1,500}$/.test(b.link || '') && !b.link.includes(params.sig) ? b.link : null;
    const completed = b.ok ? await finish(r, 'ok', note, link) : await failed(r, note || '對方回報失敗', b.retryable === false);
    if (completed) {
      const c = await db.get('SELECT * FROM cards WHERE seq=?', r.card_seq), cfg = await extOf(r.project), conn = r.kind === 'api' ? cfg.conns.find(y => y.id === r.ref) : null;
      await deliveries.record({ id: 'in_' + r.id, project: r.project, conn_id: conn?.id, conn_name: conn?.name,
        kind: 'inbound', event: 'callback', card_seq: r.card_seq, card_key: c && cardKey(c), tries: 1, created_at: Date.now() },
      { request: { body: { ok: b.ok, note } }, ...(b.ok ? {} : { error: note || '對方回報失敗' }) }, b.ok ? 'ok' : 'failed')
        .catch(e => console.error('flow callback history failed:', e.message));
    }
    return { ok: true };
  }, { open: true });

  // ---- 啟動器：登記的名稱、領工作、回報 ----
  route('POST', '/api/launcher/scripts', async ({ ctx, req }) => {
    const ln = await requireLauncher(req), b = await readJson(req);
    if (!Array.isArray(b?.scripts) || b.scripts.length > MAX_SCRIPTS) throw invalid(`scripts 要是最多 ${MAX_SCRIPTS} 筆`);
    await ready();
    const owner = (await peopleMap(ctx)).get(ln.owner_id), accepted = [], skipped = [], seen = new Set();
    for (const s of b.scripts) {
      const id = text(s?.id, 40), name = text(s?.name, 41), projects = [...new Set((Array.isArray(s?.projects) ? s.projects : []).filter(p => typeof p === 'string'))].slice(0, 10), timeoutSec = s?.timeoutSec;
      const ok = owner ? projects.filter(p => knownProject(p) && projectsOf(owner).includes(p) && !roIn(owner, p)) : [];
      const why = !/^scr_[a-z0-9]{16}$/.test(id) || seen.has(id) ? 'id' : !name || name.length > 40 ? 'name' : !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 86400 ? 'timeoutSec' : !ok.length ? 'project' : null;
      if (why) { skipped.push({ id, why }); continue; }
      seen.add(id);
      accepted.push({ id, name, projects: ok, timeoutSec });
    }
    // 別台電腦已經用的 id 不收（不能冒用別人的腳本）
    const taken = new Set((await launcherScripts()).filter(s => s.launcher.id !== ln.id).map(s => s.id));
    const mine = accepted.filter(s => { if (!taken.has(s.id)) return true; skipped.push({ id: s.id, why: 'taken' }); return false; });
    await setJson(scriptKey(ln.id), mine);
    return { accepted: mine.map(s => s.id), skipped };
  }, { open: true });
  // poll 時順便給：只有說自己支援腳本的啟動器才查
  async function runsFor(ln) {
    const rows = await db.all("SELECT id, ref, project FROM flow_runs WHERE state = 'queued' AND kind = 'script' AND launcher_id = ? AND next_at > ? ORDER BY next_at LIMIT 5", ln.id, Date.now());
    const out = [], on = new Map();
    for (const r of rows) {
      if (!on.has(r.project)) on.set(r.project, (await extOf(r.project)).on);
      if (on.get(r.project)) out.push({ id: r.id, action: 'script', scriptId: r.ref, project: r.project });
    }
    return out;
  }
  async function runOf(ln, id) {
    const r = await db.get('SELECT * FROM flow_runs WHERE id = ?', id);
    if (!r || r.kind !== 'script' || r.launcher_id !== ln.id) throw new ApiError(404, 'NOT_FOUND', '找不到這個工作');
    return r;
  }
  route('POST', '/api/launcher/runs/:id/claim', async ({ ctx, params, req }) => {
    const ln = await requireLauncher(req), r = await runOf(ln, params.id);
    if (r.state !== 'queued') throw new ApiError(409, 'CLAIMED', '已經領過或結案');
    await ready();
    const k = await context(r), s = (await scriptsOf(ctx, r.project)).find(y => y.id === r.ref && y.launcherId === ln.id);
    if (!k || !s || !k.x.on || !await current(k.c, k.s, r)) { await failed(r, !k ? '卡片或步驟不見了' : !k.x.on ? '專案沒有打開對外連線與腳本' : !s ? '腳本沒有登記了' : '這一步已經作廢', true); throw new ApiError(409, 'GONE', '這個工作已經不用跑'); }
    const key = newToken(), now = Date.now();
    const w = await db.run("UPDATE flow_runs SET state = 'sending', tries = tries + 1, claim_hash = ?, next_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'", await sha256(key), now + s.timeoutSec * 1000 + CLAIM_EXTRA_MS, now, r.id);
    if (!w.changes) throw new ApiError(409, 'CLAIMED', '已經領過');
    return { key };
  }, { open: true });
  route('POST', '/api/launcher/runs/:id/result', async ({ params, req }) => {
    const ln = await requireLauncher(req), r = await runOf(ln, params.id), b = await readJson(req, 8192);
    if (typeof b?.ok !== 'boolean') throw invalid('ok 需為 true／false');
    if (!r.claim_hash || await sha256(String(b.key || '')) !== r.claim_hash) throw new ApiError(403, 'BAD_KEY', '領取的鑰匙不對');
    if (['ok', 'failed'].includes(r.state)) { if ((r.state === 'ok') === b.ok) return { ok: true, repeated: true }; throw new ApiError(409, 'CLOSED', '這一筆已經結案'); }
    const code = Number.isInteger(b.exitCode) ? `結束碼 ${b.exitCode}` : '';
    if (b.ok) await finish(r, 'ok', code);
    else await failed(r, [Object.hasOwn(REASONS, b.reason) ? REASONS[b.reason] : '失敗', code].filter(Boolean).join('，'), b.reason === 'notRegistered' || b.reason === 'folderMissing');
    return { ok: true };
  }, { open: true });

  // ---- 排程：重送、撿回送到一半的、逾時 ----
  async function tick(now = Date.now()) {
    const rows = await db.all(`SELECT * FROM flow_runs WHERE state IN ${OPEN} AND next_at <= ? ORDER BY next_at LIMIT ${BATCH}`, now);
    // 免費 Worker 的 D1 查詢與 fetch 額度共享單次調用。卡片背景有既有流量，
    // 新投遞佇列每輪最多四筆，避免同一輪盡量把上限用滿。
    const outbound = await deliveries.due(now, Math.max(1, Math.min(4, BATCH - rows.length)));
    await deliveries.expire(now);
    if (!rows.length && !outbound.length) return 0;
    await ready();
    for (const row of outbound) {
      try { await sendDelivery(row.id, now); }
      catch (e) { console.error('flow delivery failed:', row.id, e.message); }
    }
    for (const r of rows) {
      try {
        if (r.state === 'queued' && r.kind !== 'script') await send(r.id);
        else if (r.state === 'queued') { // 沒人領也算試了一次，不會一直等
          const w = await db.run("UPDATE flow_runs SET tries = tries + 1 WHERE id = ? AND state = 'queued' AND tries = ?", r.id, r.tries);
          if (w.changes) await failed({ ...r, tries: r.tries + 1 }, '電腦一直離線，沒有人領');
        }
        else if (r.state === 'waiting') await failed(r, r.kind === 'trigger' ? '期限到了，外面沒有打進來' : '等不到對方回報');
        else await failed(r, r.kind === 'script' ? '跑太久，沒有回報' : '送到一半中斷');
      } catch (e) { console.error('flow run failed:', r.id, e.message); }
    }
    return rows.length + outbound.length;
  }
  return { dispatch, refs, decide, runsFor, tick, messageStatements };
}
