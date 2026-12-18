import { canSecretary } from './secretary-authz.js';
import { hasScope } from './chatgpt-scope.js';

const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read', 'events.subscribe'] }];
const channel = { type: 'string', enum: ['work', 'dot'] };
const signal = { type: 'string', description: 'Optional diagnostic marker from the wake-up, if available.' };
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const event = {
  name: 'aigile.test', description: 'Isolated Aigile wake-up test for Web Work or a dot. No project content.',
  delivery: ['webhook'], inputSchema: schema({ channel }, ['channel']), payloadSchema: schema({ signal }, ['signal']),
};
const pending = {
  name: 'aigile_test_pending',
  description: 'Read the pending synthetic test identifier for the subscribed channel, even without event data.',
  inputSchema: schema({ channel, signal }, ['channel']),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  securitySchemes, _meta: { securitySchemes },
};

// The callback and signing secret are credentials. Seal them together and
// keep the two independent diagnostic subscriptions on the grant itself.
const maxTTL = 30 * 60 * 1000;
const channelOf = args => ['dot', 'work'].includes(args?.channel) ? args.channel : null;
const invalid = { error: { code: -32602, message: 'Invalid webhook or arguments' } };
const denied = { error: { code: -32001, message: 'Access denied' } };
const callbackError = reason => ({ error: { code: -32015, message: 'CallbackEndpointError', data: { reason } } });
const enc = new TextEncoder();

export function safeURL(value) {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('#')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.host === 'connectors.api.openai.com' && !url.username && !url.password;
  } catch { return false; }
}

export function secretBytes(value) {
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return null;
  try {
    const raw = atob(value.slice(6));
    if (raw.length >= 24 && raw.length <= 64) return Uint8Array.from(raw, c => c.charCodeAt(0));
  } catch { /* malformed base64 */ }
  return null;
}

function matches(challenge, echo) {
  if (typeof echo !== 'string' || echo.length !== challenge.length) return false;
  let diff = 0;
  for (let i = 0; i < challenge.length; i++) diff |= challenge.charCodeAt(i) ^ echo.charCodeAt(i);
  return diff === 0;
}

export async function signedPost(eventFetch, id, { url, secret }, value) {
  if (!safeURL(url) || !eventFetch) throw new Error('Callback unavailable');
  const webhook = value.eventId || crypto.randomUUID();
  const stamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(value);
  const key = await crypto.subtle.importKey('raw', secretBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode([webhook, stamp, body].join('.')));
  const response = await eventFetch(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Aigile/1.0', 'X-MCP-Subscription-Id': id,
      'webhook-id': webhook, 'webhook-timestamp': stamp, 'webhook-signature': 'v1,' + btoa(String.fromCharCode(...new Uint8Array(mac))) } });
  if (value.type === 'verification' && response.ok) {
    const data = await response.json();
    if (!matches(value.challenge, data?.challenge)) return 0;
  } else await response.body?.cancel();
  return response.status;
}

// The latest outcome of contacting a connection's ChatGPT callback, kept on the grant:
// a verification challenge or an event delivery, whichever happened last. Only the
// outcome, a short reason or HTTP status and the time are stored; never a URL or secret.
export function callbackOutcome(codeHash, outcome, detail = null) {
  const check = { outcome, detail: detail ?? null, at: new Date().toISOString() };
  return ['UPDATE chatgpt_grants SET callback_check = ? WHERE code_hash = ?', [JSON.stringify(check), codeHash]];
}
const READY = ['verified', 'delivered'];
const NOT_READY = { verification_failed: 'verification_failed', refused: 'outbound_refused' };

// Whether background event tracking can work on this connection, and why not.
// Lookups do not depend on it: a refused callback leaves the connection usable.
export function trackingReadiness(grant, { restoring = false } = {}) {
  const off = (reason, detail = null, checkedAt = null) => ({ ready: false, reason, detail, checkedAt });
  if (!String(grant?.scope ?? '').split(' ').includes('events.subscribe')) return off('scope_missing');
  if (restoring) return off('restoring');
  let check = null;
  try { check = JSON.parse(grant.callback_check ?? 'null'); } catch { /* treated as never checked */ }
  if (!check?.at) return off('never_verified');
  if (READY.includes(check.outcome)) return { ready: true, reason: null, detail: null, checkedAt: check.at };
  return off(NOT_READY[check.outcome] ?? 'never_verified', check.detail ?? null, check.at);
}

export function registerTestEvents({ db, route, eventFetch, encrypt, decrypt, tokenKey, audit, allowed,
  requireHuman, myAi, workspaceOf, json, readJson }) {
  const can = (g, action) => canSecretary(db, { agentId: g.ai_id, ownerId: g.owner_id,
    workspaceId: g.workspace_id, project: g.project, action });
  const record = (g, action, detail) => audit({ id: g.ai_id, workspace_id: g.workspace_id },
    'chatgpt.test.' + action, g.ai_id, g.project, { owner: g.owner_id, ...detail });
  async function save(g, channel, sub) {
    const next = { ...JSON.parse(g.test_events), [channel]: sub };
    const update = await db.run('UPDATE chatgpt_grants SET test_events = ? WHERE code_hash = ? AND test_events = ? AND expires_at > ?',
      JSON.stringify(next), g.code_hash, g.test_events, Date.now());
    return update.changes === 1;
  }

  async function subscription(g, method, params) {
    const args = params?.arguments, channel = channelOf(args), delivery = params?.delivery;
    if (!channel || Object.keys(args).length !== 1 || params.name !== event.name || !safeURL(delivery?.url)) return invalid;
    const id = 'sub_' + (await tokenKey(JSON.stringify([g.code_hash, params.name, channel, delivery.url]))).slice(2, 34);
    const current = JSON.parse(g.test_events)[channel];
    if (method === 'events/unsubscribe') {
      if (current?.id === id) {
        if (!await save(g, channel, undefined)) return denied;
        await db.batch([record(g, 'unsubscribe', { channel, id })]);
      }
      return { result: {} };
    }
    const ttl = params.ttlMs ?? maxTTL;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || delivery.mode !== 'webhook' || !secretBytes(delivery.secret)) return invalid;
    const active = current?.expires > Date.now();
    if ((active && current.id !== id) || !await can(g, 'monitor')) return denied;
    let status = null, reason = 'challenge_failed';
    try {
      status = await signedPost(eventFetch, id, delivery, { type: 'verification', challenge: crypto.randomUUID() });
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') reason = 'timeout';
    }
    if (status < 200 || status >= 300) {
      await db.batch([record(g, 'verification', { channel, id, reason }), callbackOutcome(g.code_hash, 'verification_failed', reason)]);
      return callbackError(reason);
    }
    await db.batch([callbackOutcome(g.code_hash, 'verified')]);
    const expires = Math.min(Date.now() + Math.min(ttl, maxTTL), g.expires_at);
    const sealed = await encrypt(JSON.stringify({ url: delivery.url, secret: delivery.secret }));
    if (!await allowed(g) || !await can(g, 'monitor') || !await save(g, channel, { ...(active ? current : {}), id, expires, sealed })) return denied;
    const refreshBefore = new Date(expires).toISOString();
    await db.batch([record(g, active ? 'renew' : 'subscribe', { channel, id, status, refreshBefore })]);
    return { result: { id, refreshBefore, cursor: null, truncated: false } };
  }
  async function read(g, args) {
    const channel = channelOf(args);
    if (!channel || Object.keys(args).some(k => !['channel', 'signal'].includes(k)) ||
      (args.signal != null && typeof args.signal !== 'string')) return null;
    const sub = JSON.parse(g.test_events)[channel];
    if (!sub?.item || sub.expires <= Date.now() || !await can(g, 'read')) return null;
    const signal = !args.signal ? 'absent' : args.signal === sub.signal ? 'matched' : 'different';
    await db.batch([record(g, 'read', { channel, id: sub.id, eventId: sub.eventId, item: sub.item, signal })]);
    return sub.item;
  }

  route('POST', '/api/chatgpt/test-events/:id', async ({ me, req, params }) => {
    requireHuman(me);
    const ai = await myAi(me, params.id, { allowExternal: true });
    const channel = channelOf(await readJson(req, 1024));
    if (!channel) return json(400, { error: 'invalid_channel' });
    const g = await db.get('SELECT * FROM chatgpt_grants WHERE ai_id = ? AND owner_id = ? AND workspace_id = ?',
      ai.id, me.id, workspaceOf(me));
    if (!g?.access_hash || !hasScope(g, 'events.subscribe') || !await allowed(g) || !await can(g, 'monitor')) {
      return json(403, { error: 'access_denied' });
    }
    const current = JSON.parse(g.test_events)[channel];
    if (!current || current.expires <= Date.now()) return json(409, { error: 'subscription_required' });
    if (current.item) return json(409, { error: 'already_sent' });
    const destination = JSON.parse(await decrypt(current.sealed));
    const eventId = crypto.randomUUID(), item = crypto.randomUUID(), signal = crypto.randomUUID();
    const sub = { ...current, eventId, item, signal };
    if (sub.expires <= Date.now() || !await save(g, channel, sub)) return json(409, { error: 'subscription_changed' });
    const timestamp = new Date().toISOString();
    const detail = { channel, id: sub.id, eventId, item, timestamp };
    await db.batch([record(g, 'send', { ...detail, requestedBy: me.id })]);
    let status = null;
    try {
      status = await signedPost(eventFetch, sub.id, destination,
        { eventId, name: event.name, timestamp, data: { signal }, cursor: null });
    } catch { /* Never log URLs, secrets, or raw receiver errors. */ }
    const receipt = { ...detail, status, accepted: status >= 200 && status < 300 };
    await db.batch([record(g, 'callback', receipt), callbackOutcome(g.code_hash, receipt.accepted ? 'delivered' : 'refused', receipt.accepted ? null : status)]);
    return receipt;
  });
  return { event, pending, subscription, read };
}
