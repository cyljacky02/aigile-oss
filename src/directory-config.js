// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 可配置式 LDAP／Active Directory 設定解析、舊格式相容、DNS SRV 選取與錯誤消毒。零外部套件相依。
import { isIP } from 'node:net';
import path from 'node:path';

export const DIRECTORY_ENV_KEYS = Object.freeze([
  'AD_ENABLED',
  'AD_ADMISSION',
  'AD_PROTOCOL',
  'AD_DISCOVERY_MODE',
  'AD_DOMAIN',
  'AD_DNS_SERVERS',
  'AD_DIRECTORY_SCOPE',
  'AD_HOST',
  'AD_HOSTS',
  'AD_PORT',
  'AD_BIND_DN',
  'AD_BIND_PASSWORD',
  'AD_BASE_DN',
  'AD_USER_ATTRIBUTE',
  'AD_SEARCH_FILTER',
  'AD_ALLOW_INSECURE',
  'AD_ALLOW_INSECURE_HTTP',
  'AD_TLS_CA_PATH',
  'AD_CONNECT_TIMEOUT',
  'AD_TIMEOUT',
  'AD_TOTAL_TIMEOUT',
  'AD_FAILOVER_ENABLED',
  'AD_LDAPS_URL',
  'AD_CA_FILE',
]);

const DEFAULT_PORTS = Object.freeze({ ldap: 389, starttls: 389, ldaps: 636 });
const PROTOCOLS = new Set(['ldap', 'ldaps', 'starttls']);
const DISCOVERY_MODES = new Set(['auto', 'manual']);
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const LDAP_ATTR = /^(?:[A-Za-z][A-Za-z0-9-]{0,63}|\d+(?:\.\d+)+)$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function rawValue(env, key) {
  const value = env?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function trimmedValue(env, key) {
  const value = rawValue(env, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBool(env, key, defaultValue) {
  const raw = rawValue(env, key);
  if (raw === undefined) return defaultValue;
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  throw new Error(`${key} must be true or false`);
}

function parsePositiveInt(env, key, defaultValue, max = 600_000) {
  const raw = rawValue(env, key);
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`${key} must be a positive integer`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

function normalizeHostname(raw, varName, { allowIp = true } = {}) {
  if (typeof raw !== 'string') throw new Error(`${varName} must be a valid host`);
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('@') || trimmed.includes('*')) {
    throw new Error(`${varName} must be a valid host without scheme, port or path`);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (allowIp && isIP(inner) === 6) return inner.toLowerCase();
    throw new Error(`${varName} must be a valid host`);
  }
  if (isIP(trimmed)) {
    if (!allowIp) throw new Error(`${varName} must be a DNS domain name, not an IP address`);
    return trimmed.toLowerCase();
  }
  if (trimmed.includes(':')) {
    throw new Error(`${varName} must not include a port; use AD_PORT instead`);
  }
  const stripped = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (!stripped || stripped.length > 253) throw new Error(`${varName} must be a valid DNS host`);
  const labels = stripped.split('.');
  if (labels.some(label => !HOST_LABEL.test(label))) {
    throw new Error(`${varName} must be a valid DNS host`);
  }
  return stripped.toLowerCase();
}

function normalizeDnsServer(raw) {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/')) {
    throw new Error('AD_DNS_SERVERS must be a comma-separated list of IP addresses (optional :port)');
  }
  const parsePort = portStr => {
    if (!/^\d+$/.test(portStr)) throw new Error('AD_DNS_SERVERS port must be an integer between 1 and 65535');
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('AD_DNS_SERVERS port must be an integer between 1 and 65535');
    }
    return port;
  };
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0) throw new Error('AD_DNS_SERVERS contains an invalid IPv6 address');
    const ip = trimmed.slice(1, close);
    if (isIP(ip) !== 6) throw new Error('AD_DNS_SERVERS contains an invalid IPv6 address');
    const rest = trimmed.slice(close + 1);
    if (!rest) return ip.toLowerCase();
    if (!rest.startsWith(':')) throw new Error('AD_DNS_SERVERS contains an invalid IPv6:port entry');
    return `[${ip.toLowerCase()}]:${parsePort(rest.slice(1))}`;
  }
  if (isIP(trimmed)) return trimmed.toLowerCase();
  const colon = trimmed.lastIndexOf(':');
  if (colon > 0 && trimmed.indexOf(':') === colon) {
    const ip = trimmed.slice(0, colon);
    const portStr = trimmed.slice(colon + 1);
    if (isIP(ip) === 4) return `${ip}:${parsePort(portStr)}`;
  }
  throw new Error('AD_DNS_SERVERS entries must be IPv4 or IPv6 addresses (optional :port)');
}

function parseDnsServers(env) {
  const raw = rawValue(env, 'AD_DNS_SERVERS');
  if (raw === undefined) return null;
  const parts = raw.split(',');
  const servers = [];
  const seen = new Set();
  for (const part of parts) {
    if (!part.trim()) throw new Error('AD_DNS_SERVERS must not contain empty entries');
    const normalized = normalizeDnsServer(part);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      servers.push(normalized);
    }
  }
  if (servers.length === 0) throw new Error('AD_DNS_SERVERS must contain at least one IP address');
  return servers;
}

function parseLegacyUrl(raw) {
  let url;
  try { url = new URL(raw.trim()); } catch {}
  if (url?.protocol !== 'ldaps:' || !url.hostname || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('AD_LDAPS_URL must be ldaps://host[:port]');
  }
  const host = normalizeHostname(url.hostname, 'AD_LDAPS_URL');
  const port = url.port ? Number(url.port) : 636;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('AD_LDAPS_URL must specify a valid port between 1 and 65535');
  }
  return { host, port };
}

function validateSearchFilterSyntax(raw) {
  if (CONTROL_CHARS.test(raw)) throw new Error('AD_SEARCH_FILTER must not contain control characters');
  const trimmed = raw.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) {
    throw new Error('AD_SEARCH_FILTER must be a parenthesized RFC 4515 LDAP filter');
  }
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) throw new Error('AD_SEARCH_FILTER has unbalanced parentheses');
      if (depth === 0 && i !== trimmed.length - 1) {
        throw new Error('AD_SEARCH_FILTER must be a single RFC 4515 LDAP filter expression');
      }
    }
  }
  if (depth !== 0) throw new Error('AD_SEARCH_FILTER has unbalanced parentheses');
  if (trimmed === '()' || /^\([&|!]\)$/.test(trimmed)) {
    throw new Error('AD_SEARCH_FILTER must not be empty');
  }
  return trimmed;
}

export function hasDirectoryEnv(env) {
  if (!env) return false;
  return DIRECTORY_ENV_KEYS.some(key => rawValue(env, key) !== undefined);
}

export function isDirectorySignInEnabled(env) {
  if (!env) return false;
  const enabled = parseBool(env, 'AD_ENABLED', undefined);
  if (enabled !== undefined) return enabled;
  return rawValue(env, 'AD_LDAPS_URL') !== undefined;
}

export function isDirectoryInsecureHttpAllowed(env) {
  if (!isDirectorySignInEnabled(env)) return false;
  return parseBool(env, 'AD_ALLOW_INSECURE_HTTP', false);
}

export function parseDirectoryConfig(env, options = {}) {
  if (!env || !hasDirectoryEnv(env)) return null;

  const explicitEnabled = parseBool(env, 'AD_ENABLED', undefined);
  if (explicitEnabled === false) return null;

  const rawLegacyUrl = rawValue(env, 'AD_LDAPS_URL');
  const isLegacyOnly = explicitEnabled === undefined && rawLegacyUrl !== undefined;

  if (explicitEnabled === undefined && rawLegacyUrl === undefined) {
    const present = DIRECTORY_ENV_KEYS.filter(key => rawValue(env, key) !== undefined);
    throw new Error(`Partial AD configuration detected (${present.join(', ')}); set AD_ENABLED=true to enable directory sign-in or AD_ENABLED=false to disable it`);
  }

  const legacy = rawLegacyUrl !== undefined ? parseLegacyUrl(rawLegacyUrl) : null;

  const rawProtocol = trimmedValue(env, 'AD_PROTOCOL');
  const protocol = rawProtocol ? rawProtocol.toLowerCase() : 'ldaps';
  if (!PROTOCOLS.has(protocol)) {
    throw new Error('AD_PROTOCOL must be one of ldap, ldaps, starttls');
  }
  if (legacy && protocol !== 'ldaps') {
    throw new Error('AD_PROTOCOL conflicts with AD_LDAPS_URL (expected ldaps)');
  }

  const rawDiscovery = trimmedValue(env, 'AD_DISCOVERY_MODE');
  const discoveryMode = rawDiscovery ? rawDiscovery.toLowerCase() : (legacy ? 'manual' : 'auto');
  if (!DISCOVERY_MODES.has(discoveryMode)) {
    throw new Error('AD_DISCOVERY_MODE must be auto or manual');
  }
  if (legacy && discoveryMode !== 'manual') {
    throw new Error('AD_DISCOVERY_MODE conflicts with AD_LDAPS_URL (expected manual)');
  }

  const rawDomain = trimmedValue(env, 'AD_DOMAIN');
  const rawHost = rawValue(env, 'AD_HOST');
  const rawHosts = rawValue(env, 'AD_HOSTS');

  if (rawHost !== undefined && rawHosts !== undefined) {
    throw new Error('Set either AD_HOST or AD_HOSTS, not both');
  }

  let domain = null;
  let hosts = [];
  if (discoveryMode === 'auto') {
    if (rawHost !== undefined || rawHosts !== undefined) {
      throw new Error('AD_HOST and AD_HOSTS cannot be used when AD_DISCOVERY_MODE=auto');
    }
    if (!rawDomain) throw new Error('AD_DISCOVERY_MODE=auto requires AD_DOMAIN');
    domain = normalizeHostname(rawDomain, 'AD_DOMAIN', { allowIp: false });
  } else {
    if (rawDomain !== undefined) {
      throw new Error('AD_DOMAIN conflicts with manual discovery mode');
    }
    if (rawHost !== undefined) {
      hosts = [normalizeHostname(rawHost, 'AD_HOST')];
    } else if (rawHosts !== undefined) {
      const parts = rawHosts.split(',');
      if (parts.length === 0) throw new Error('AD_HOSTS must contain at least one host');
      const seen = new Set();
      for (const part of parts) {
        if (!part.trim()) throw new Error('AD_HOSTS must not contain empty entries');
        const host = normalizeHostname(part, 'AD_HOSTS');
        if (!seen.has(host)) {
          seen.add(host);
          hosts.push(host);
        }
      }
    } else if (legacy) {
      hosts = [legacy.host];
    } else {
      throw new Error('AD_DISCOVERY_MODE=manual requires AD_HOST or AD_HOSTS');
    }

    if (legacy) {
      if (hosts.length !== 1 || hosts[0] !== legacy.host) {
        throw new Error('AD_HOST/AD_HOSTS conflicts with AD_LDAPS_URL host');
      }
    }
  }

  const explicitPort = rawValue(env, 'AD_PORT') !== undefined ? parsePositiveInt(env, 'AD_PORT', undefined, 65535) : undefined;
  if (legacy && explicitPort !== undefined && explicitPort !== legacy.port) {
    throw new Error('AD_PORT conflicts with AD_LDAPS_URL port');
  }
  const port = explicitPort ?? legacy?.port ?? DEFAULT_PORTS[protocol];

  const allowInsecure = parseBool(env, 'AD_ALLOW_INSECURE', false);
  const allowInsecureHttp = parseBool(env, 'AD_ALLOW_INSECURE_HTTP', false);
  if (protocol === 'ldap' && !allowInsecure) {
    throw new Error('AD_PROTOCOL=ldap requires AD_ALLOW_INSECURE=true to explicitly allow plaintext Simple Bind');
  }
  if (protocol !== 'ldap' && allowInsecure) {
    throw new Error('AD_ALLOW_INSECURE=true is only allowed with AD_PROTOCOL=ldap and never disables TLS verification');
  }

  const rawCaFile = trimmedValue(env, 'AD_CA_FILE');
  const rawTlsCaPath = trimmedValue(env, 'AD_TLS_CA_PATH');
  if (rawCaFile && rawTlsCaPath && path.resolve(rawCaFile) !== path.resolve(rawTlsCaPath)) {
    throw new Error('AD_TLS_CA_PATH conflicts with AD_CA_FILE');
  }
  const caPath = protocol === 'ldap' ? null : (rawTlsCaPath ?? rawCaFile ?? null);
  if (protocol !== 'ldap' && !caPath) {
    throw new Error('Set AD_TLS_CA_PATH (or legacy AD_CA_FILE) to a readable PEM CA bundle for LDAPS/StartTLS');
  }

  const baseDN = trimmedValue(env, 'AD_BASE_DN');
  const bindDN = trimmedValue(env, 'AD_BIND_DN');
  const bindPassword = rawValue(env, 'AD_BIND_PASSWORD');
  const scope = trimmedValue(env, 'AD_DIRECTORY_SCOPE');

  if (!baseDN || !baseDN.includes('=') || CONTROL_CHARS.test(baseDN)) {
    throw new Error('AD_BASE_DN must be a valid directory search base DN');
  }
  if (!bindDN || !bindDN.includes('=') || CONTROL_CHARS.test(bindDN)) {
    throw new Error('AD_BIND_DN must be a valid read-only bind DN');
  }
  if (!bindPassword || bindPassword.includes('\0')) {
    throw new Error('AD_BIND_PASSWORD is required when directory sign-in is enabled');
  }
  if (!scope || CONTROL_CHARS.test(scope)) {
    throw new Error('AD_DIRECTORY_SCOPE is required when directory sign-in is enabled');
  }

  const rawUserAttr = trimmedValue(env, 'AD_USER_ATTRIBUTE');
  let userAttribute = 'auto';
  if (rawUserAttr && rawUserAttr.toLowerCase() !== 'auto') {
    if (!LDAP_ATTR.test(rawUserAttr)) {
      throw new Error('AD_USER_ATTRIBUTE must be auto or a valid LDAP attribute name');
    }
    userAttribute = rawUserAttr;
  }

  // invite：沿用邀請或管理員連結；auto：通過 AD_BASE_DN／AD_SEARCH_FILTER 與密碼驗證的人首登即建立帳號
  const admission = (trimmedValue(env, 'AD_ADMISSION') || 'invite').toLowerCase();
  if (admission !== 'invite' && admission !== 'auto') throw new Error('AD_ADMISSION must be invite or auto');

  const rawSearchFilter = rawValue(env, 'AD_SEARCH_FILTER');
  const searchFilter = rawSearchFilter !== undefined && rawSearchFilter.trim() !== ''
    ? validateSearchFilterSyntax(rawSearchFilter)
    : null;

  const baseDefaultTimeout = options.timeoutMs ?? (isLegacyOnly ? 3000 : 5000);
  const connectTimeoutMs = parsePositiveInt(env, 'AD_CONNECT_TIMEOUT', options.connectTimeoutMs ?? baseDefaultTimeout);
  const timeoutMs = parsePositiveInt(env, 'AD_TIMEOUT', baseDefaultTimeout);
  const defaultTotalTimeout = options.totalTimeoutMs ?? (options.timeoutMs !== undefined ? Math.max(options.timeoutMs * 3, options.timeoutMs) : 15_000);
  const totalTimeoutMs = parsePositiveInt(env, 'AD_TOTAL_TIMEOUT', defaultTotalTimeout);
  const failoverEnabled = parseBool(env, 'AD_FAILOVER_ENABLED', true);
  const dnsServers = parseDnsServers(env);

  return {
    mode: isLegacyOnly ? 'legacy' : 'configured',
    protocol,
    discoveryMode,
    domain,
    dnsServers,
    hosts,
    port,
    baseDN,
    bindDN,
    bindPassword,
    scope,
    userAttribute,
    searchFilter,
    admission,
    allowInsecure,
    allowInsecureHttp,
    caPath,
    connectTimeoutMs,
    timeoutMs,
    totalTimeoutMs,
    failoverEnabled,
  };
}

export function selectSrvCandidateSet(records, { port, random = Math.random, maxCandidates = 64 } = {}) {
  if (!Array.isArray(records) || records.length === 0) {
    return { candidates: [], totalUnique: 0, truncated: false };
  }
  const valid = [];
  for (const record of records) {
    if (!record || typeof record.name !== 'string') continue;
    const trimmed = record.name.trim();
    if (!trimmed || trimmed === '.') continue;
    let host;
    try { host = normalizeHostname(trimmed, 'SRV target', { allowIp: false }); } catch { continue; }
    const priority = Number(record.priority);
    const weight = Number(record.weight);
    if (!Number.isInteger(priority) || priority < 0 || !Number.isInteger(weight) || weight < 0) continue;
    valid.push({ host, priority, weight });
  }
  if (!valid.length) {
    return { candidates: [], totalUnique: 0, truncated: false };
  }

  const totalUnique = new Set(valid.map(item => item.host)).size;
  const groups = new Map();
  for (const item of valid) {
    let bucket = groups.get(item.priority);
    if (!bucket) { bucket = []; groups.set(item.priority, bucket); }
    bucket.push(item);
  }

  const ordered = [];
  const seen = new Set();
  const priorities = Array.from(groups.keys()).sort((a, b) => a - b);

  for (const priority of priorities) {
    const remaining = groups.get(priority).slice();
    while (remaining.length > 0 && ordered.length < maxCandidates) {
      // RFC 2782: weight 0 排在前面，依累計權重挑選
      remaining.sort((a, b) => (a.weight === 0 ? 0 : 1) - (b.weight === 0 ? 0 : 1));
      const totalWeight = remaining.reduce((sum, item) => sum + item.weight, 0);
      const rawRand = Number(random());
      const rNorm = Number.isFinite(rawRand) ? Math.min(Math.max(rawRand, 0), 1 - Number.EPSILON) : 0;

      let chosenIndex = 0;
      if (totalWeight === 0) {
        chosenIndex = Math.floor(rNorm * remaining.length);
      } else {
        const hasZero = remaining[0].weight === 0;
        const target = hasZero ? Math.floor(rNorm * (totalWeight + 1)) : 1 + Math.floor(rNorm * totalWeight);
        let running = 0;
        for (let i = 0; i < remaining.length; i++) {
          running += remaining[i].weight;
          if (running >= target) { chosenIndex = i; break; }
        }
      }
      const [chosen] = remaining.splice(chosenIndex, 1);
      if (!seen.has(chosen.host)) {
        seen.add(chosen.host);
        ordered.push({ host: chosen.host, port });
      }
    }
  }
  return { candidates: ordered, totalUnique, truncated: totalUnique > ordered.length };
}

export function selectSrvCandidates(records, options = {}) {
  return selectSrvCandidateSet(records, options).candidates;
}

export function sanitizeDirectoryError(error, secrets = []) {
  const rawMessage = typeof error?.message === 'string' ? error.message : String(error ?? 'Directory error');
  let message = rawMessage;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      message = message.split(secret).join('[REDACTED]');
    }
  }
  message = message.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240) || 'Directory error';
  const safe = new Error(message);
  if (typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) safe.code = error.code;
  if (typeof error?.name === 'string' && error.name !== 'Error') safe.causeName = error.name;
  return safe;
}
