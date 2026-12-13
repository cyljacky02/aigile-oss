// Shared helpers for the #30 live acceptance scripts (seed-live.mjs, collect-evidence.mjs).
// Everything goes through Aigile's public HTTP API. Credentials come from the environment
// or from the 0600 state file written by seed-live.mjs; nothing secret is printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function env(name, { required = false, fallback } = {}) {
  const value = process.env[name];
  if (value === undefined || value === '') {
    if (required) throw new Error(`missing environment variable ${name}`);
    return fallback;
  }
  return value;
}

export function baseUrl() {
  const raw = env('AIGILE_BASE_URL', { required: true });
  const url = new URL(raw);
  return url.origin;
}

// The state file keeps generated test-user passwords and fixture IDs between runs.
// It lives outside the checkout and is created with mode 0600.
export function statePath(base) {
  const host = new URL(base).host.replace(/[^A-Za-z0-9.-]/g, '_');
  return env('AIGILE_SEED_STATE', { fallback: path.join(os.homedir(), '.local', 'state', 'aigile-acceptance', `${host}-seed.json`) });
}
export function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
export const randomPassword = () => 'Zz30-' + crypto.randomBytes(18).toString('base64url');

export class HttpError extends Error {
  constructor(method, url, status, body) {
    const detail = body && typeof body === 'object' ? JSON.stringify(body.error ?? body).slice(0, 300) : String(body ?? '').slice(0, 300);
    super(`${method} ${url.split('?')[0]} -> ${status} ${detail}`);
    this.status = status;
    this.body = body;
  }
}

export function client(base, { userAgent = 'aigile-acceptance/30' } = {}) {
  async function call(token, method, url, body, { raw = false, contentType, ok = [] } = {}) {
    const headers = { 'user-agent': userAgent };
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      if (raw) { payload = body; headers['content-type'] = contentType || 'application/octet-stream'; }
      else if (body instanceof URLSearchParams) { payload = body.toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
      else { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    }
    let response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
      if (response.status !== 429 || attempt >= 5) break;
      const wait = Number(response.headers.get('retry-after')) || 2 ** attempt;
      await new Promise(resolve => setTimeout(resolve, Math.min(wait, 30) * 1000));
    }
    const text = await response.text();
    let parsed = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    if (response.status >= 400 && !ok.includes(response.status)) throw new HttpError(method, url, response.status, parsed);
    return { status: response.status, body: parsed };
  }
  return {
    call,
    get: (token, url, opts) => call(token, 'GET', url, undefined, opts).then(r => r.body),
    post: (token, url, body, opts) => call(token, 'POST', url, body, opts).then(r => r.body),
    put: (token, url, body, opts) => call(token, 'PUT', url, body, opts).then(r => r.body),
    patch: (token, url, body, opts) => call(token, 'PATCH', url, body, opts).then(r => r.body),
    del: (token, url, body, opts) => call(token, 'DELETE', url, body, opts).then(r => r.body),
  };
}

export async function passwordLogin(http, username, password) {
  const response = await http.call(null, 'POST', '/api/auth/password', { username, password }, { ok: [400] });
  if (response.status !== 200) return null;
  return response.body.token;
}

// Logs the workspace administrator in. On a fresh station the default account must change its
// username and password first; that only happens when AIGILE_ADMIN_NEW_USER/PASSWORD are given.
export async function adminLogin(http) {
  const user = env('AIGILE_ADMIN_USER', { fallback: 'admin' });
  const password = env('AIGILE_ADMIN_PASSWORD', { required: true });
  let token = await passwordLogin(http, user, password);
  let current = password;
  if (!token) {
    const newUser = env('AIGILE_ADMIN_NEW_USER');
    const newPassword = env('AIGILE_ADMIN_NEW_PASSWORD');
    if (newUser && newPassword) token = await passwordLogin(http, newUser, newPassword);
    if (!token) throw new Error('administrator login failed (check AIGILE_ADMIN_USER / AIGILE_ADMIN_PASSWORD)');
    current = newPassword;
  }
  const me = await http.get(token, '/api/me');
  if (me.mustChangeCredentials) {
    const newUser = env('AIGILE_ADMIN_NEW_USER');
    const newPassword = env('AIGILE_ADMIN_NEW_PASSWORD');
    if (!newUser || !newPassword) {
      throw new Error('the administrator still uses the default credentials; set AIGILE_ADMIN_NEW_USER and AIGILE_ADMIN_NEW_PASSWORD to change them');
    }
    await http.put(token, '/api/me/password', { username: newUser, currentPassword: current, newPassword, newPasswordAgain: newPassword });
    current = newPassword;
  }
  await http.post(token, '/api/auth/reauth', { password: current });
  return { token, me: await http.get(token, '/api/me') };
}

// Redaction for evidence output: drops credentials and free text, keeps IDs, states and times.
const SECRET_KEYS = /token|secret|password|hash|sealed|challenge|authorization|cookie|signature|api[_-]?key|^code$|refresh|access/i;
const TEXT_KEYS = /^(text|body|note|notes|title|preview|payload|result_text|digest|evidence|summary|reason_text|content|prompt|message|description|duties|comment|question|recommendation|blocker|reason|criteria|next|args|arguments|receipt)$/i;
const LONG_OPAQUE = /^[A-Za-z0-9_\-+/=.:]{40,}$/;
// Identifier fields (alert, work, subscription, event ids) stay readable so rows can be joined.
const ID_KEYS = /(^id$|Id$|Ids$|^alerts$|^ruleRuns$|^item_id$|_id$)/;
export function redact(value, key = '', keepText = new Set()) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(item => redact(item, key, keepText));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k, keepText);
    return out;
  }
  if (typeof value !== 'string') return value;
  if (/^[A-Z][A-Z_]{2,40}$/.test(value)) return value; // error codes such as VERSION_CONFLICT
  if (SECRET_KEYS.test(key) && !/^(accessed|accepted|refreshBefore)/i.test(key) && !/At$/.test(key)) return value ? '[redacted]' : value;
  if (/^(Bearer |dv_|h:|sk-|whsec_)/.test(value)) return '[redacted]';
  if (ID_KEYS.test(key) && value.length <= 80) return value;
  if (LONG_OPAQUE.test(value) && !/^https?:/.test(value)) return '[redacted]';
  if (TEXT_KEYS.test(key) && !keepText.has(key)) {
    // Short enum-like values (e.g. result: "allowed") stay; free text becomes a length + fingerprint.
    if (/^[a-z_.:-]{1,40}$/.test(value)) return value;
    return `[text len=${value.length} sha256=${crypto.createHash('sha256').update(value).digest('hex').slice(0, 10)}]`;
  }
  if (value.length > 200) return `[long len=${value.length}]`;
  return value;
}

export function parseArgs(argv) {
  const positional = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [k, v] = arg.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(arg);
  }
  return { positional, flags };
}
