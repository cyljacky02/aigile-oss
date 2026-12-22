// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// Node 的可配置式 LDAP／Active Directory 介接。支援 LDAPS、StartTLS、opt-in 明文 LDAP、DNS SRV 與 DC Failover。
// 帳密只交給一次 simple bind，不追蹤轉介、不自動重新 bind、不自動降級加密。
import { X509Certificate } from 'node:crypto';
import { Resolver, resolveSrv as dnsResolveSrv } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import net, { isIP } from 'node:net';
import tls, { createSecureContext } from 'node:tls';
import { parseDirectoryConfig, sanitizeDirectoryError, selectSrvCandidateSet } from './directory-config.js';

const GUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const BASE_ATTRIBUTES = ['objectGUID', 'sAMAccountName', 'userPrincipalName', 'displayName', 'userAccountControl'];
const DEFAULT_SRV_CACHE_TTL_MS = 60_000;
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

const reverse = s => s.match(/../g).reverse().join('');

function guidFromOctets(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== 16) throw new Error('Missing or invalid AD objectGUID');
  const hex = bytes.toString('hex');
  return [reverse(hex.slice(0, 8)), reverse(hex.slice(8, 12)), reverse(hex.slice(12, 16)), hex.slice(16, 20), hex.slice(20)].join('-');
}

function guidOctets(id) {
  const [a, b, c, d, e] = id.split('-');
  return Buffer.from(reverse(a) + reverse(b) + reverse(c) + d + e, 'hex');
}

function firstString(value) {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value)) return value.find(v => typeof v === 'string' && v.trim());
  return undefined;
}

function normalizeEntryAttributes(entry) {
  return Object.fromEntries(Object.entries(entry).map(([k, v]) => [k.toLowerCase(), v]));
}

function readIdentity(entry, extraLoginAttr = null) {
  const attr = normalizeEntryAttributes(entry);
  const rawGuid = Array.isArray(attr.objectguid) ? attr.objectguid[0] : attr.objectguid;
  const id = guidFromOctets(rawGuid);
  const flags = firstString(attr.useraccountcontrol);
  if (typeof flags !== 'string' || !/^\d{1,10}$/.test(flags)) throw new Error('Missing or invalid AD userAccountControl');
  const name = [firstString(attr.displayname), firstString(attr.samaccountname)].find(Boolean);
  const loginCandidates = [firstString(attr.userprincipalname), firstString(attr.samaccountname)];
  if (extraLoginAttr) loginCandidates.push(firstString(attr[extraLoginAttr.toLowerCase()]));
  const login = loginCandidates.find(Boolean);
  return { id, displayName: name?.trim().slice(0, 200) || id, enabled: !(Number(flags) & 2), login };
}

function validateDiagnosticAttributes(entry, extraLoginAttr = null) {
  const attr = normalizeEntryAttributes(entry);
  const parsed = readIdentity(entry, extraLoginAttr);
  if (!firstString(attr.displayname) && !firstString(attr.samaccountname)) {
    throw new NonRetryableDirectoryError('Service account cannot read display attribute (displayName/sAMAccountName)', 'AD_ATTRIBUTE_READ_FAILED');
  }
  if (extraLoginAttr) {
    if (!firstString(attr[extraLoginAttr.toLowerCase()])) {
      throw new NonRetryableDirectoryError(`Service account cannot read configured AD_USER_ATTRIBUTE (${extraLoginAttr})`, 'AD_ATTRIBUTE_READ_FAILED');
    }
  } else if (!firstString(attr.userprincipalname) && !firstString(attr.samaccountname)) {
    throw new NonRetryableDirectoryError('Service account cannot read login attribute (userPrincipalName/sAMAccountName)', 'AD_ATTRIBUTE_READ_FAILED');
  }
  return parsed;
}

function ldapUrlFor(protocol, host, port) {
  const scheme = protocol === 'ldaps' ? 'ldaps' : 'ldap';
  const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
  return `${scheme}://${formattedHost}:${port}`;
}

function tlsOptionsFor(host, ca) {
  return {
    ca,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    host,
    ...(isIP(host) ? {} : { servername: host }),
  };
}

// 驗證 CA PEM 內每一張 X.509 憑證結構皆合法（避免 createSecureContext 靜默放行損毀 PEM）
async function loadTrustedCa(caPath) {
  try {
    const ca = await readFile(caPath, 'utf8');
    const blocks = ca.match(PEM_CERT_BLOCK) ?? [];
    const beginCount = (ca.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
    const endCount = (ca.match(/-----END CERTIFICATE-----/g) ?? []).length;
    if (blocks.length === 0 || beginCount !== blocks.length || endCount !== blocks.length) {
      throw new Error('Invalid PEM certificate markers');
    }
    for (const block of blocks) {
      new X509Certificate(block);
    }
    createSecureContext({ ca });
    return ca;
  } catch {
    throw new Error('AD_TLS_CA_PATH / AD_CA_FILE must point to a readable PEM CA bundle');
  }
}

// 接收延遲執行的 thunk，確保剩餘時間 <= 0 時絕不送出網路請求或密碼
function runWithTimeout(startFn, ms, onTimeout, message) {
  if (ms <= 0) {
    try { onTimeout?.(); } catch {}
    const err = new Error(message);
    err.code = 'ETIMEDOUT';
    return Promise.reject(err);
  }
  let promise;
  try {
    promise = Promise.resolve().then(startFn);
  } catch (err) {
    return Promise.reject(err);
  }
  let timer;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { onTimeout?.(); } catch {}
      const err = new Error(message);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
  });
  const guarded = promise.catch(err => {
    if (timedOut) return undefined;
    throw err;
  });
  return Promise.race([guarded, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function closeClient(client) {
  try { await client.unbind(); } catch {}
  if (client?.socket && !client.socket.destroyed) {
    try { client.socket.destroy(); } catch {}
  }
}

class NonRetryableDirectoryError extends Error {
  constructor(message, code) {
    super(message);
    this.nonRetryable = true;
    if (code) this.code = code;
  }
}

function createCustomDnsLookup(resolver) {
  return (hostname, optionsOrCb, maybeCb) => {
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    const opts = typeof optionsOrCb === 'number'
      ? { family: optionsOrCb }
      : (typeof optionsOrCb === 'object' && optionsOrCb !== null ? optionsOrCb : {});
    const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const all = Boolean(opts.all);

    const ipVersion = isIP(hostname);
    if (ipVersion) {
      queueMicrotask(() => {
        if (all) cb(null, [{ address: hostname, family: ipVersion }]);
        else cb(null, hostname, ipVersion);
      });
      return;
    }

    (async () => {
      const results = [];
      let firstError = null;
      if (family === 4) {
        try {
          for (const address of await resolver.resolve4(hostname)) results.push({ address, family: 4 });
        } catch (err) { firstError = err; }
      } else if (family === 6) {
        try {
          for (const address of await resolver.resolve6(hostname)) results.push({ address, family: 6 });
        } catch (err) { firstError = err; }
      } else {
        const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
        if (v4.status === 'fulfilled') {
          for (const address of v4.value) results.push({ address, family: 4 });
        } else {
          firstError = v4.reason;
        }
        if (v6.status === 'fulfilled') {
          for (const address of v6.value) results.push({ address, family: 6 });
        } else if (!firstError) {
          firstError = v6.reason;
        }
      }

      if (results.length === 0) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = firstError?.code || 'ENOTFOUND';
        cb(err);
        return;
      }
      if (all) cb(null, results);
      else cb(null, results[0].address, results[0].family);
    })().catch(cb);
  };
}

function createIsolatedDnsResolver(dnsServers, timeoutMs) {
  if (!dnsServers?.length) return null;
  const resolver = new Resolver({ timeout: Math.min(timeoutMs, 5000), tries: 1 });
  resolver.setServers(dnsServers);
  return {
    resolveSrv: name => resolver.resolveSrv(name),
    lookup: createCustomDnsLookup(resolver),
  };
}

function createSrvDiscovery({ config, resolveSrv, now, random, srvCacheTtlMs, maxSrvCandidates, remainingMs }) {
  const srvRecordName = config.domain ? `_ldap._tcp.dc._msdcs.${config.domain}` : null;
  let srvCache = null;

  async function resolveCandidates(deadline, { forceRefresh = false } = {}) {
    if (config.discoveryMode === 'manual') {
      const candidates = config.hosts.map(host => ({ host, port: config.port }));
      return { candidates, fromCache: false, truncated: false, totalUnique: candidates.length, srvRecords: null };
    }

    if (!forceRefresh && srvCache && now() < srvCache.expiresAt) {
      const selected = selectSrvCandidateSet(srvCache.records, { port: config.port, random, maxCandidates: maxSrvCandidates });
      if (selected.candidates.length > 0) {
        return { ...selected, fromCache: true, srvRecords: srvCache.records };
      }
    }

    const stepMs = Math.min(config.connectTimeoutMs, remainingMs(deadline));
    let records;
    try {
      records = await runWithTimeout(() => resolveSrv(srvRecordName), stepMs, null, 'AD DNS SRV lookup timed out');
    } catch (err) {
      throw sanitizeDirectoryError(err, [config.bindPassword]);
    }

    const selected = selectSrvCandidateSet(records, { port: config.port, random, maxCandidates: maxSrvCandidates });
    if (selected.candidates.length === 0) {
      srvCache = null;
      const err = new Error('AD DNS SRV lookup returned no usable domain controllers');
      err.code = 'AD_NO_DC';
      throw err;
    }
    srvCache = { records, fetchedAt: now(), expiresAt: now() + srvCacheTtlMs };
    return { ...selected, fromCache: false, srvRecords: records };
  }

  return { srvRecordName, resolveCandidates };
}

function createLdapTransport({ config, ca, ldap, searchAttributes, extraLoginAttr, remainingMs, customLookup = null }) {
  const {
    Client,
    AndFilter,
    SearchRequest,
    MessageResponseStatus,
    InvalidCredentialsError,
    InappropriateAuthError,
    StrongAuthRequiredError,
    ConfidentialityRequiredError,
    AuthMethodNotSupportedError,
    InsufficientAccessError,
    NoSuchObjectError,
    InvalidDNSyntaxError,
    InvalidSyntaxError,
    UnwillingToPerformError,
    ConstraintViolationError,
    SizeLimitExceededError,
  } = ldap;

  // 單一對照表將不可重試的服務帳號／目錄設定／截斷錯誤統一轉為 NonRetryableDirectoryError
  const nonRetryableServiceRules = [
    [[InvalidCredentialsError], 'AD service account credentials rejected (InvalidCredentials)', 'AD_SERVICE_AUTH_FAILED'],
    [[StrongAuthRequiredError, ConfidentialityRequiredError],
      config.protocol === 'ldap'
        ? 'AD rejected plaintext bind (domain policy may require LDAP Signing or TLS)'
        : 'AD rejected bind due to authentication strength or confidentiality policy',
      'AD_STRONG_AUTH_REQUIRED'],
    [[InsufficientAccessError], 'AD service account lacks required directory permissions', 'AD_INSUFFICIENT_ACCESS'],
    [[NoSuchObjectError, InvalidDNSyntaxError, InvalidSyntaxError], 'AD search base DN or directory configuration is invalid', 'AD_CONFIG_ERROR'],
    [[SizeLimitExceededError], 'AD search exceeded size limit; result set is incomplete', 'AD_SIZE_LIMIT_EXCEEDED'],
    [[InappropriateAuthError, AuthMethodNotSupportedError, UnwillingToPerformError, ConstraintViolationError], 'AD rejected service account operation', 'AD_SERVICE_REJECTED'],
  ];

  function classifyServiceError(err) {
    if (err?.nonRetryable) return err;
    for (const [types, message, code] of nonRetryableServiceRules) {
      if (types.some(Type => err instanceof Type)) {
        return new NonRetryableDirectoryError(message, code);
      }
    }
    return err;
  }

  function makeClient(dc, deadline) {
    const rem = remainingMs(deadline);
    if (rem <= 0) {
      const err = new Error('AD operation exceeded total timeout');
      err.code = 'ETIMEDOUT';
      throw err;
    }
    const connectTimeout = Math.max(1, Math.min(config.connectTimeoutMs, rem));
    const timeout = Math.max(1, Math.min(config.timeoutMs, rem));
    const socketFactories = customLookup ? {
      createConnection: (port, host) => net.connect({ port, host, lookup: customLookup }),
      createSecureConnection: (...args) => {
        // StartTLS 升級既有 socket 時 ldapts 只傳單一 options 物件；LDAPS 建新連線時傳 (port, host, tlsOptions)
        if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) return tls.connect(args[0]);
        const [port, host, tlsOpts] = args;
        return tls.connect({ port, host, ...tlsOpts, lookup: customLookup });
      },
    } : {};
    const client = new Client({
      url: ldapUrlFor(config.protocol, dc.host, dc.port),
      connectTimeout,
      timeout,
      autoRebind: false,
      ...socketFactories,
      ...(config.protocol === 'ldaps' ? { tlsOptions: tlsOptionsFor(dc.host, ca) } : {}),
    });

    // 追蹤每次搜尋的 LDAP 狀態碼（防止 ldapts 在設定 sizeLimit 時靜默吞掉 SizeLimitExceeded）
    // 並確保 StartTLS 升級後的 client 絕不會在未加密 socket 上送出任何 LDAP 訊息
    client._requireEncryptedSend = false;
    client._lastSearchStatus = null;
    if (typeof client._send === 'function') {
      const origSend = client._send.bind(client);
      client._send = async message => {
        if (client._requireEncryptedSend && (!client.startTLSUpgraded || !client.isConnected || client.socket?.encrypted !== true)) {
          const err = new Error('StartTLS connection lost before LDAP operation; refusing plaintext fallback');
          err.code = 'AD_STARTTLS_DOWNGRADE_BLOCKED';
          throw err;
        }
        const res = await origSend(message);
        if (message instanceof SearchRequest) {
          client._lastSearchStatus = res?.status ?? null;
        }
        return res;
      };
    }
    return client;
  }

  async function openClient(dc, deadline, stageHooks = null) {
    const client = makeClient(dc, deadline);
    try {
      const connectStep = Math.min(config.connectTimeoutMs, remainingMs(deadline));
      await runWithTimeout(
        () => client._connect(),
        connectStep,
        () => closeClient(client),
        config.protocol === 'ldaps' ? 'AD LDAPS connect/TLS timed out' : 'AD TCP connect timed out',
      );
      // 禁止 StartTLS client 在連線中斷後由 ldapts 內部（_sendBind / _ensureConnected）隱式重連明文 TCP
      if (config.protocol === 'starttls') {
        client._connect = async () => {
          const err = new Error('StartTLS client must not reconnect on plaintext socket');
          err.code = 'AD_STARTTLS_RECONNECT_BLOCKED';
          throw err;
        };
      }
      stageHooks?.onConnect?.();
      if (config.protocol === 'ldaps') {
        stageHooks?.onTls?.();
      } else if (config.protocol === 'starttls') {
        const tlsStep = Math.min(config.timeoutMs, remainingMs(deadline));
        await runWithTimeout(
          () => client.startTLS(tlsOptionsFor(dc.host, ca)),
          tlsStep,
          () => closeClient(client),
          'AD StartTLS upgrade timed out',
        );
        if (!client.startTLSUpgraded || client.socket?.encrypted !== true) {
          throw new Error('AD StartTLS upgrade did not complete');
        }
        client._requireEncryptedSend = true;
        stageHooks?.onTls?.();
      }
      return client;
    } catch (err) {
      await closeClient(client);
      throw err;
    }
  }

  async function serviceBindAndSearch(client, filters, deadline, { sizeLimit = 2, allowSizeLimitExceeded = false, onBind = null } = {}) {
    const bindStepMs = Math.min(config.timeoutMs, remainingMs(deadline));
    await runWithTimeout(
      () => client.bind(config.bindDN, config.bindPassword),
      bindStepMs,
      () => closeClient(client),
      'AD service bind timed out',
    );
    onBind?.();
    client._lastSearchStatus = null;
    const searchStepMs = Math.min(config.timeoutMs, remainingMs(deadline));
    const result = await runWithTimeout(
      () => client.search(config.baseDN, {
        scope: 'sub',
        sizeLimit,
        timeLimit: Math.max(1, Math.ceil(searchStepMs / 1000)),
        attributes: searchAttributes,
        explicitBufferAttributes: ['objectGUID', 'objectguid', 'OBJECTGUID'],
        filter: new AndFilter({ filters }),
      }),
      searchStepMs,
      () => closeClient(client),
      'AD search timed out',
    );
    if (!allowSizeLimitExceeded && client._lastSearchStatus === MessageResponseStatus.SizeLimitExceeded) {
      throw new NonRetryableDirectoryError('AD search exceeded size limit; result set is incomplete', 'AD_SIZE_LIMIT_EXCEEDED');
    }
    return result;
  }

  async function searchOnDc(dc, filters, deadline) {
    const client = await openClient(dc, deadline);
    try {
      const { searchEntries } = await serviceBindAndSearch(client, filters, deadline, { sizeLimit: 2 });
      // AD 可能附上其他命名內容的轉介，只採用設定範圍內回傳的項目。多筆符合時拒絕，不任選一人。
      if (searchEntries.length > 1) {
        throw new NonRetryableDirectoryError('AD search matched multiple identities', 'AD_AMBIGUOUS_IDENTITY');
      }
      if (searchEntries.length === 0) return null;
      try {
        return readIdentity(searchEntries[0], extraLoginAttr);
      } catch (err) {
        throw new NonRetryableDirectoryError(err.message, 'AD_MALFORMED_IDENTITY');
      }
    } catch (err) {
      throw classifyServiceError(err);
    } finally {
      await closeClient(client);
    }
  }

  return { classifyServiceError, openClient, serviceBindAndSearch, searchOnDc };
}

async function loadRuntime(env, options = {}) {
  const config = parseDirectoryConfig(env, options);
  if (!config) return null;

  const ca = config.protocol === 'ldap' ? null : await loadTrustedCa(config.caPath);

  let ldap;
  try {
    ldap = await import('ldapts');
  } catch {
    throw new Error('Directory sign-in requires ldapts. Run npm ci with optional dependencies enabled.');
  }

  const { EqualityFilter, FilterParser, InvalidCredentialsError } = ldap;

  let extraFilter = null;
  if (config.searchFilter) {
    try {
      extraFilter = FilterParser.parseString(config.searchFilter);
    } catch {
      throw new Error('AD_SEARCH_FILTER is not a valid RFC 4515 LDAP filter');
    }
  }

  const eq = (attribute, value) => new EqualityFilter({ attribute, value });
  const extraLoginAttr = config.userAttribute === 'auto' ? null : config.userAttribute;
  const searchAttributes = extraLoginAttr
    ? Array.from(new Set([...BASE_ATTRIBUTES, extraLoginAttr]))
    : BASE_ATTRIBUTES;

  const now = options.now ?? (() => Date.now());
  const onDiagnostic = options.onDiagnostic ?? null;
  const remainingMs = deadline => Math.max(0, deadline - now());
  const activeTargets = candidates => (config.failoverEnabled ? candidates : candidates.slice(0, 1));

  const isolatedDns = createIsolatedDnsResolver(config.dnsServers, config.connectTimeoutMs);
  const { srvRecordName, resolveCandidates } = createSrvDiscovery({
    config,
    resolveSrv: options.resolveSrv ?? isolatedDns?.resolveSrv ?? dnsResolveSrv,
    now,
    random: options.random ?? Math.random,
    srvCacheTtlMs: options.srvCacheTtlMs ?? DEFAULT_SRV_CACHE_TTL_MS,
    maxSrvCandidates: options.maxSrvCandidates ?? 64,
    remainingMs,
  });

  const { classifyServiceError, openClient, serviceBindAndSearch, searchOnDc } = createLdapTransport({
    config, ca, ldap, searchAttributes, extraLoginAttr, remainingMs, customLookup: isolatedDns?.lookup ?? null,
  });

  function loginFilters(login) {
    const attr = extraLoginAttr ?? (login.includes('@') ? 'userPrincipalName' : 'sAMAccountName');
    const filters = [eq('objectCategory', 'person'), eq('objectClass', 'user')];
    if (extraFilter) filters.push(extraFilter);
    filters.push(eq(attr, login));
    return filters;
  }

  function idFilters(id) {
    // 生命週期查詢不套用 AD_SEARCH_FILTER 或可變登入屬性
    return [eq('objectCategory', 'person'), eq('objectClass', 'user'), eq('objectGUID', guidOctets(id))];
  }

  async function runWithFailover(deadline, tryDc, secrets = [config.bindPassword]) {
    const first = await resolveCandidates(deadline);
    const attemptList = async candidates => {
      let lastError = null;
      for (const dc of activeTargets(candidates)) {
        if (remainingMs(deadline) <= 0) {
          const err = new Error('AD operation exceeded total timeout');
          err.code = 'ETIMEDOUT';
          lastError = lastError ?? err;
          break;
        }
        try {
          const result = await tryDc(dc);
          return { ok: true, result };
        } catch (err) {
          if (err?.nonRetryable) throw sanitizeDirectoryError(err, secrets);
          lastError = err;
          onDiagnostic?.({ event: 'dc_failover', host: dc.host, port: dc.port, code: err?.code || null });
        }
      }
      return { ok: false, lastError };
    };

    const tried = new Set(activeTargets(first.candidates).map(dc => `${dc.host}:${dc.port}`));
    const outcome = await attemptList(first.candidates);
    if (outcome.ok) return outcome.result;

    // 僅在啟用 failover 且快取的 SRV 候選全數在可重試階段失敗時，於剩餘總逾時預算內刷新一次 DNS SRV
    if (config.failoverEnabled && config.discoveryMode === 'auto' && first.fromCache && remainingMs(deadline) > 0) {
      try {
        const refreshed = await resolveCandidates(deadline, { forceRefresh: true });
        const freshCandidates = refreshed.candidates.filter(dc => !tried.has(`${dc.host}:${dc.port}`));
        const retryTargets = freshCandidates.length > 0 ? freshCandidates : refreshed.candidates;
        const secondOutcome = await attemptList(retryTargets);
        if (secondOutcome.ok) return secondOutcome.result;
        throw sanitizeDirectoryError(secondOutcome.lastError ?? outcome.lastError, secrets);
      } catch (err) {
        throw sanitizeDirectoryError(err, secrets);
      }
    }

    throw sanitizeDirectoryError(outcome.lastError ?? new Error('AD directory unavailable'), secrets);
  }

  async function lookupByIdAgainst(resolution, id, deadline, { allowConfirmedAbsent = true } = {}) {
    const filters = idFilters(id);
    let absentCount = 0;
    let hadFailure = false;
    let lastError = null;

    for (const dc of activeTargets(resolution.candidates)) {
      if (remainingMs(deadline) <= 0) {
        hadFailure = true;
        const err = new Error('AD lookupById exceeded total timeout');
        err.code = 'ETIMEDOUT';
        lastError = lastError ?? err;
        break;
      }
      try {
        const entry = await searchOnDc(dc, filters, deadline);
        if (entry) {
          if (entry.id.toLowerCase() !== id.toLowerCase()) {
            throw new NonRetryableDirectoryError('AD lookupById returned mismatched objectGUID', 'AD_MALFORMED_IDENTITY');
          }
          return { status: 'found', entry };
        }
        absentCount++;
      } catch (err) {
        if (err?.nonRetryable) throw sanitizeDirectoryError(err, [config.bindPassword]);
        hadFailure = true;
        lastError = err;
        onDiagnostic?.({ event: 'lookupById_dc_error', host: dc.host, port: dc.port, code: err?.code || null });
      }
    }

    if (allowConfirmedAbsent && !resolution.truncated && !hadFailure && absentCount === resolution.candidates.length && resolution.candidates.length > 0) {
      return { status: 'confirmed_absent' };
    }
    return {
      status: 'unconfirmed',
      absentCount,
      hadFailure,
      truncated: Boolean(resolution.truncated),
      lastError,
      totalCandidates: resolution.totalUnique ?? resolution.candidates.length,
    };
  }

  function failUnconfirmed(id, outcome) {
    onDiagnostic?.({
      event: 'lookupById_unconfirmed',
      id,
      absentCount: outcome.absentCount,
      totalCandidates: outcome.totalCandidates,
      truncated: outcome.truncated,
      failoverEnabled: config.failoverEnabled,
    });
    throw sanitizeDirectoryError(
      outcome.lastError ?? new Error('AD directory status unconfirmed across all candidate DCs'),
      [config.bindPassword],
    );
  }

  const adapter = {
    scope: config.scope,
    protocol: config.protocol,
    allowInsecureHttp: config.allowInsecureHttp,
    admission: config.admission,

    async lookupByLogin(login) {
      if (typeof login !== 'string' || !login || login.includes('\0')) return null;
      const deadline = now() + config.totalTimeoutMs;
      return runWithFailover(deadline, dc => searchOnDc(dc, loginFilters(login), deadline));
    },

    async verify({ login, password }) {
      if (typeof login !== 'string' || !login || login.includes('\0') || typeof password !== 'string' || !password || password.includes('\0')) {
        return null;
      }
      const deadline = now() + config.totalTimeoutMs;
      const filters = loginFilters(login);
      const secrets = [config.bindPassword, password];

      // 搜尋與員工 bind 在同一 DC 完成；僅在員工密碼尚未送出前的連線／TLS／服務故障才允許備援至下一台 DC
      return runWithFailover(deadline, async dc => {
        const identity = await searchOnDc(dc, filters, deadline);
        if (!identity?.enabled) return null;

        // 建立員工 bind 連線（此時尚未送出員工密碼；若連線或 StartTLS 失敗仍可安全備援至下一台 DC 重新搜尋並 bind）
        const client = await openClient(dc, deadline);
        let passwordSent = false;
        try {
          const bindStepMs = Math.min(config.timeoutMs, remainingMs(deadline));
          if (bindStepMs <= 0) {
            const err = new Error('AD operation exceeded total timeout');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          // AD 接受加上大括號的 objectGUID。即使名稱或 DN 在查詢後被改掉，仍綁定同一個人。
          await runWithTimeout(
            () => {
              passwordSent = true;
              return client.bind(`{${identity.id}}`, password);
            },
            bindStepMs,
            () => closeClient(client),
            'AD employee bind timed out',
          );
          return { id: identity.id, displayName: identity.displayName, login: identity.login };
        } catch (err) {
          if (err instanceof InvalidCredentialsError) return null;
          if (passwordSent) {
            // 員工密碼已送出但結果不明（逾時／斷線／其他錯誤）：嚴禁跨 DC 重送！
            const safe = sanitizeDirectoryError(err, secrets);
            safe.nonRetryable = true;
            throw safe;
          }
          throw err;
        } finally {
          await closeClient(client);
        }
      }, secrets);
    },

    async lookupById(id) {
      if (typeof id !== 'string' || !GUID.test(id)) return null;
      const deadline = now() + config.totalTimeoutMs;
      const first = await resolveCandidates(deadline);
      const outcome = await lookupByIdAgainst(first, id, deadline, { allowConfirmedAbsent: true });
      if (outcome.status === 'found') return outcome.entry;
      if (outcome.status === 'confirmed_absent') return null;

      // 僅在啟用 failover 且快取 DC 全數故障（無任何成功查詢）時刷新一次 DNS SRV；
      // 因本次操作已有未能完成查詢的 DC，刷新後僅能確認 found（啟用／停用），絕不以查無確認不存在
      if (config.failoverEnabled && config.discoveryMode === 'auto' && first.fromCache && outcome.absentCount === 0 && remainingMs(deadline) > 0) {
        const refreshed = await resolveCandidates(deadline, { forceRefresh: true });
        const second = await lookupByIdAgainst(refreshed, id, deadline, { allowConfirmedAbsent: false });
        if (second.status === 'found') return second.entry;
        failUnconfirmed(id, second);
      }

      failUnconfirmed(id, outcome);
    },
  };

  async function diagnoseDc(dc, deadline) {
    const stages = {
      connect: { ok: undefined },
      tls: { ok: config.protocol === 'ldap' ? null : undefined },
      bind: { ok: undefined },
      search: { ok: undefined },
      attributes: { ok: undefined },
    };
    let client = null;
    try {
      client = await openClient(dc, deadline, {
        onConnect: () => { stages.connect = { ok: true }; },
        onTls: () => { stages.tls = { ok: true }; },
      });

      const filters = [eq('objectCategory', 'person'), eq('objectClass', 'user')];
      if (extraFilter) filters.push(extraFilter);
      const { searchEntries } = await serviceBindAndSearch(client, filters, deadline, {
        sizeLimit: 1,
        allowSizeLimitExceeded: true,
        onBind: () => { stages.bind = { ok: true }; },
      });
      stages.search = { ok: true, sampleCount: searchEntries.length };

      if (searchEntries.length === 0) {
        stages.attributes = {
          ok: 'unverified',
          reason: 'No matching user entries returned under AD_BASE_DN to verify required attributes',
        };
      } else {
        try {
          validateDiagnosticAttributes(searchEntries[0], extraLoginAttr);
        } catch (err) {
          throw err?.nonRetryable ? err : new NonRetryableDirectoryError(`Service account cannot read required directory attributes: ${err.message}`, 'AD_ATTRIBUTE_READ_FAILED');
        }
        stages.attributes = { ok: true };
      }

      return { host: dc.host, port: dc.port, ok: true, stages, stopFailover: false };
    } catch (rawErr) {
      const classified = classifyServiceError(rawErr);
      const stopFailover = Boolean(classified?.nonRetryable);
      const safeErr = sanitizeDirectoryError(classified, [config.bindPassword]);
      const failPayload = { ok: false, error: safeErr.message, ...(safeErr.code ? { code: safeErr.code } : {}) };
      if (stages.connect.ok !== true) stages.connect = failPayload;
      else if (config.protocol !== 'ldap' && stages.tls.ok !== true) stages.tls = failPayload;
      else if (stages.bind.ok !== true) stages.bind = failPayload;
      else if (stages.search.ok !== true) stages.search = failPayload;
      else stages.attributes = failPayload;
      return { host: dc.host, port: dc.port, ok: false, stages, error: safeErr.message, code: safeErr.code || null, stopFailover };
    } finally {
      if (client) await closeClient(client);
    }
  }

  return { config, adapter, resolveCandidates, diagnoseDc, activeTargets, srvRecordName, now };
}

export async function createLdapsDirectory(env, options = {}) {
  const runtime = await loadRuntime(env, options);
  return runtime ? runtime.adapter : null;
}

export async function diagnoseDirectory(env, options = {}) {
  const runtime = await loadRuntime(env, options);
  if (!runtime) {
    return { enabled: false, ok: false, error: 'Directory sign-in is disabled (set AD_ENABLED=true or AD_LDAPS_URL)' };
  }
  const { config, adapter, resolveCandidates, diagnoseDc, activeTargets, srvRecordName, now } = runtime;
  const warnings = [];
  if (config.protocol === 'ldap' && config.allowInsecure) {
    warnings.push('Plaintext LDAP mode is enabled (AD_ALLOW_INSECURE=true). Service account and employee passwords may be transmitted in cleartext, and AD LDAP Signing policies may reject Simple Bind.');
  }
  if (config.allowInsecureHttp) {
    warnings.push('Insecure HTTP company sign-in is enabled (AD_ALLOW_INSECURE_HTTP=true). Browser credentials and rescue links may be transmitted in cleartext over HTTP; use only on a trusted isolated intranet.');
  }

  if (config.admission === 'auto' && !config.searchFilter) {
    warnings.push('AD_ADMISSION=auto without AD_SEARCH_FILTER: every enabled user object under AD_BASE_DN, including service accounts, can create an account on first sign-in.');
  }

  const deadline = now() + config.totalTimeoutMs;
  const summary = {
    mode: config.mode,
    protocol: config.protocol,
    discoveryMode: config.discoveryMode,
    domain: config.domain,
    dnsServers: config.dnsServers,
    srvRecord: srvRecordName,
    port: config.port,
    baseDN: config.baseDN,
    bindDN: config.bindDN,
    scope: config.scope,
    userAttribute: config.userAttribute,
    searchFilterConfigured: Boolean(config.searchFilter),
    admission: config.admission,
    caConfigured: Boolean(config.caPath),
    allowInsecureHttp: config.allowInsecureHttp,
    failoverEnabled: config.failoverEnabled,
    connectTimeoutMs: config.connectTimeoutMs,
    timeoutMs: config.timeoutMs,
    totalTimeoutMs: config.totalTimeoutMs,
  };

  let discovery;
  try {
    const resolved = await resolveCandidates(deadline, { forceRefresh: true });
    discovery = {
      ok: true,
      srvCount: resolved.srvRecords ? resolved.srvRecords.length : null,
      truncated: Boolean(resolved.truncated),
      candidates: resolved.candidates,
    };
    if (resolved.truncated) {
      warnings.push(`DNS SRV returned ${resolved.totalUnique} unique DCs; candidate list was capped at ${resolved.candidates.length}.`);
    }
  } catch (err) {
    const safe = sanitizeDirectoryError(err, [config.bindPassword]);
    return {
      enabled: true,
      ok: false,
      config: summary,
      warnings,
      discovery: { ok: false, error: safe.message, code: safe.code || null, candidates: [] },
      controllers: [],
      adapter,
    };
  }

  const controllers = [];
  for (const dc of activeTargets(discovery.candidates)) {
    const result = await diagnoseDc(dc, deadline);
    controllers.push(result);
    if (result.stopFailover) break;
  }

  const ok = controllers.some(c => c.ok);
  if (ok && controllers.some(c => c.ok && c.stages.attributes?.ok === 'unverified')) {
    warnings.push('No sample user entry matched under AD_BASE_DN; readability of objectGUID, userAccountControl, and display/login attributes is UNVERIFIED.');
  }
  return {
    enabled: true,
    ok,
    config: summary,
    warnings,
    discovery,
    controllers,
    adapter,
  };
}
