// Adapted from cyljacky02/aigile-oss (MIT, Copyright (c) 2026 alansid).
import './test-home.mjs';
// 可配置式 AD／LDAP Adapter 測試（協定、TLS／StartTLS、Filter、DNS SRV、DC Failover、生命週期確認）。
// 用法：npm ci && node scripts/directory-adapter-test.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockLdapServer, createTestPki, guidToOctets } from './test-ldap-server.js';

function requireTool(available, reason) {
  if (available) return;
  if (process.env.LDAPS_SMOKE_REQUIRED === '1') assert.fail('directory-adapter-test: ' + reason);
  console.log('directory-adapter-test: skipped (' + reason + ')');
  process.exit(0);
}

let ldap;
try { ldap = await import('ldapts'); } catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  requireTool(false, 'install optional ldapts with npm ci');
}

const pki = createTestPki();
requireTool(Boolean(pki), 'OpenSSL CLI is required for test certificates');

const { createLdapsDirectory } = await import('../src/node/directory-ldaps.ts');

const baseDN = 'DC=example,DC=test';
const serviceDN = `CN=Service,${baseDN}`;
const servicePassword = 'test-service-secret';
const workerGuid = 'f4c2ce4e-1f08-4358-abdc-fe3f035af4cd';
const otherGuid = 'a1b2c3d4-5678-4abc-9def-0123456789ab';

function makeEntry(overrides = {}) {
  const id = overrides.id || workerGuid;
  const sam = overrides.sAMAccountName || 'worker';
  const upn = overrides.userPrincipalName ?? `${sam}@example.test`;
  const uac = overrides.userAccountControl || '512';
  return {
    id,
    dn: `CN=${overrides.displayName || 'Test Worker'},${baseDN}`,
    password: overrides.password || 'test-worker-secret',
    attributes: {
      objectCategory: 'person',
      objectClass: ['top', 'person', 'organizationalPerson', 'user'],
      objectGUID: guidToOctets(id),
      sAMAccountName: sam,
      ...(upn ? { userPrincipalName: upn } : {}),
      displayName: overrides.displayName || 'Test Worker',
      userAccountControl: uac,
      ...(overrides.extraAttributes || {}),
    },
  };
}

function baseEnv(overrides = {}) {
  return {
    AD_ENABLED: 'true',
    AD_PROTOCOL: 'ldaps',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: 'localhost',
    AD_DIRECTORY_SCOPE: 'example.test',
    AD_BASE_DN: baseDN,
    AD_BIND_DN: serviceDN,
    AD_BIND_PASSWORD: servicePassword,
    AD_TLS_CA_PATH: pki.trustedCa,
    AD_CONNECT_TIMEOUT: '1500',
    AD_TIMEOUT: '1500',
    AD_TOTAL_TIMEOUT: '4000',
    ...overrides,
  };
}

test('LDAPS 與 StartTLS 驗證可信 CA、DNS 與 IP SAN、並拒絕錯誤 CA／主機名稱／StartTLS 升級失敗且不降級', async t => {
  const ldapsDns = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  const ldapsIp = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.ipCert, entries: [makeEntry()] });
  const starttlsDns = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  const starttlsIp = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.ipCert, entries: [makeEntry()] });
  const starttlsReject = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.localhostCert, startTlsBehavior: 'reject', entries: [makeEntry()] });
  const starttlsUntrusted = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.untrustedCert, entries: [makeEntry()] });
  const starttlsHang = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.localhostCert, startTlsBehavior: 'handshake-timeout', entries: [makeEntry()] });
  const plainServer = await createMockLdapServer(ldap, { mode: 'ldap', entries: [makeEntry()] });

  t.after(async () => {
    await Promise.all([ldapsDns, ldapsIp, starttlsDns, starttlsIp, starttlsReject, starttlsUntrusted, starttlsHang, plainServer].map(s => s.close()));
  });

  const creds = { login: 'worker@example.test', password: 'test-worker-secret' };

  // 1. LDAPS + DNS localhost
  const d1 = await createLdapsDirectory(baseEnv({ AD_PORT: String(ldapsDns.port) }));
  assert.deepEqual(await d1.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });

  // 2. LDAPS + IP 127.0.0.1 (with IP SAN)
  const d2 = await createLdapsDirectory(baseEnv({ AD_HOST: '127.0.0.1', AD_PORT: String(ldapsIp.port) }));
  assert.deepEqual(await d2.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });

  // 3. LDAPS + IP against DNS-only cert -> rejected before any bind
  const beforeDns = ldapsDns.state.stats.serviceBinds;
  const dWrongIp = await createLdapsDirectory(baseEnv({ AD_HOST: '127.0.0.1', AD_PORT: String(ldapsDns.port) }));
  await assert.rejects(dWrongIp.verify(creds), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal(ldapsDns.state.stats.serviceBinds, beforeDns);

  // 4. StartTLS + DNS localhost -> upgrades before any bind (0 plaintext binds!)
  const dStartDns = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_PORT: String(starttlsDns.port) }));
  assert.deepEqual(await dStartDns.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(starttlsDns.state.stats.plaintextBinds, 0, 'StartTLS 升級前不得傳送任何明文 bind');
  assert.ok(starttlsDns.state.stats.startTlsRequests >= 2);

  // 5. StartTLS + IP 127.0.0.1 (with IP SAN) & rejected against DNS-only cert
  const dStartIp = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_HOST: '127.0.0.1', AD_PORT: String(starttlsIp.port) }));
  assert.deepEqual(await dStartIp.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(starttlsIp.state.stats.plaintextBinds, 0);

  const dStartWrongIp = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_HOST: '127.0.0.1', AD_PORT: String(starttlsDns.port) }));
  await assert.rejects(dStartWrongIp.verify(creds), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal(starttlsDns.state.stats.plaintextBinds, 0);

  // 6. StartTLS rejected by server -> never downgrades, 0 binds sent
  const dStartReject = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_PORT: String(starttlsReject.port) }));
  await assert.rejects(dStartReject.verify(creds));
  assert.equal(starttlsReject.state.stats.plaintextBinds, 0);
  assert.equal(starttlsReject.state.stats.serviceBinds, 0);

  // 7. StartTLS untrusted CA -> never binds
  const dStartUntrusted = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_PORT: String(starttlsUntrusted.port) }));
  await assert.rejects(dStartUntrusted.verify(creds), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  assert.equal(starttlsUntrusted.state.stats.plaintextBinds, 0);
  assert.equal(starttlsUntrusted.state.stats.serviceBinds, 0);

  // 8. StartTLS handshake timeout -> bounded & never binds
  const dStartHang = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'starttls', AD_PORT: String(starttlsHang.port),
    AD_CONNECT_TIMEOUT: '250', AD_TIMEOUT: '250', AD_TOTAL_TIMEOUT: '400',
  }));
  const t0 = Date.now();
  await assert.rejects(dStartHang.verify(creds));
  assert.ok(Date.now() - t0 < 2000, 'StartTLS 交握逾時應受限');
  assert.equal(starttlsHang.state.stats.plaintextBinds, 0);

  // 8b. StartTLS 交握完成後、bind 前伺服器立刻斷線 -> 嚴禁 ldapts 隱式重連明文 TCP 送出帳密
  const starttlsCloseAfter = await createMockLdapServer(ldap, {
    mode: 'starttls', tlsCert: pki.localhostCert, startTlsBehavior: 'close-after-handshake', entries: [makeEntry()],
  });
  t.after(() => starttlsCloseAfter.close());
  const dStartDrop = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'starttls', AD_PORT: String(starttlsCloseAfter.port),
    AD_CONNECT_TIMEOUT: '800', AD_TIMEOUT: '800', AD_TOTAL_TIMEOUT: '2000',
  }));
  await assert.rejects(dStartDrop.verify(creds));
  assert.equal(starttlsCloseAfter.state.stats.plaintextBinds, 0, 'StartTLS 斷線後絕不得退回明文重連送出 bind');
  assert.equal(starttlsCloseAfter.state.stats.connections, 1, 'StartTLS client 斷線後不得開啟第二條明文連線');

  // 8c. 損毀或截斷的 CA PEM 檔案必須在啟動時立即報錯，不可等到登入才失敗
  const fs = await import('node:fs');
  const path = await import('node:path');
  const corruptCaPath = path.join(pki.dir, 'corrupt-ca.pem');
  fs.writeFileSync(corruptCaPath, '-----BEGIN CERTIFICATE-----\nnot-a-certificate\n-----END CERTIFICATE-----\n');
  await assert.rejects(createLdapsDirectory(baseEnv({ AD_PORT: String(ldapsDns.port), AD_TLS_CA_PATH: corruptCaPath })), /CA/);

  const truncatedCaPath = path.join(pki.dir, 'truncated-ca.pem');
  fs.writeFileSync(truncatedCaPath, fs.readFileSync(pki.trustedCa, 'utf8') + '\n-----BEGIN CERTIFICATE-----\ntruncated');
  await assert.rejects(createLdapsDirectory(baseEnv({ AD_PORT: String(ldapsDns.port), AD_TLS_CA_PATH: truncatedCaPath })), /CA/);

  // 9. Plaintext LDAP requires explicit AD_ALLOW_INSECURE=true
  await assert.rejects(createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'ldap', AD_PORT: String(plainServer.port), AD_TLS_CA_PATH: '' })), /AD_ALLOW_INSECURE/);
  const dPlain = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'ldap', AD_ALLOW_INSECURE: 'true', AD_PORT: String(plainServer.port), AD_TLS_CA_PATH: '',
  }));
  assert.deepEqual(await dPlain.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
});

test('DNS SRV 自動探索：查詢 _ldap._tcp.dc._msdcs.<AD_DOMAIN>、套用設定 Port、有界快取與到期／故障刷新', async t => {
  // 用 localhost 與 127.0.0.1 分別掛兩台同埠的 server 比較容易撞埠；這裡用 StartTLS/LDAP 測試相同 port 或各起獨立 server + 驗證 priority/weight 與快取
  // 先起一台 LDAPS server（localhost cert）測 auto 模式忽略 SRV port 389 而改用 AD_PORT
  const goodDc = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  t.after(() => goodDc.close());

  let clock = 10_000;
  const queriedNames = [];
  let srvResponse = [
    { name: 'localhost.', port: 389, priority: 10, weight: 50 }, // SRV 回 389，LDAPS 必須改用 AD_PORT (goodDc.port)
  ];

  const dir = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'corp.example.test',
    AD_HOST: '',
    AD_PORT: String(goodDc.port),
  }), {
    now: () => clock,
    srvCacheTtlMs: 5000,
    resolveSrv: async name => {
      queriedNames.push(name);
      return srvResponse;
    },
  });

  // 第一次查詢觸發 DNS SRV
  assert.deepEqual(await dir.verify({ login: 'worker@example.test', password: 'test-worker-secret' }), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.deepEqual(queriedNames, ['_ldap._tcp.dc._msdcs.corp.example.test']);

  // 快取有效期內重複查詢不重打 DNS
  clock += 2000;
  assert.equal((await dir.lookupByLogin('worker@example.test')).id, workerGuid);
  assert.equal(queriedNames.length, 1);

  // 快取過期後自動刷新 DNS
  clock += 4000;
  assert.equal((await dir.lookupByLogin('worker@example.test')).id, workerGuid);
  assert.equal(queriedNames.length, 2);

  // 快取中的 DC 全數故障時，於剩餘 totalTimeout 內自動刷新一次 DNS 並改連新 DC
  let failOnceClock = 20_000;
  let srvPhase = 0;
  const dirCacheRecover = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'corp.example.test',
    AD_HOST: '',
    AD_PORT: String(goodDc.port),
    AD_CONNECT_TIMEOUT: '800',
    AD_TIMEOUT: '800',
    AD_TOTAL_TIMEOUT: '4000',
  }), {
    now: () => failOnceClock,
    srvCacheTtlMs: 60_000,
    resolveSrv: async () => {
      srvPhase++;
      if (srvPhase === 2) goodDc.state.searchBehavior = 'ok';
      return [{ name: 'localhost', port: 389, priority: 10, weight: 10 }];
    },
  });
  assert.equal((await dirCacheRecover.lookupByLogin('worker@example.test')).id, workerGuid);
  assert.equal(srvPhase, 1);
  goodDc.state.searchBehavior = 'unavailable';
  assert.equal((await dirCacheRecover.lookupByLogin('worker@example.test')).id, workerGuid);
  assert.equal(srvPhase, 2, '快取候選全數故障時應刷新一次 DNS SRV');

  // 停用 failover 時，即使 SRV 快取仍有效且第一台 DC 故障，也不得觸發快取刷新並切換到其他 DC
  let noFailoverSrvCalls = 0;
  const dirAutoNoFailover = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'corp.example.test',
    AD_HOST: '',
    AD_PORT: String(goodDc.port),
    AD_FAILOVER_ENABLED: 'false',
    AD_CONNECT_TIMEOUT: '800',
    AD_TIMEOUT: '800',
    AD_TOTAL_TIMEOUT: '3000',
  }), {
    now: () => failOnceClock,
    srvCacheTtlMs: 60_000,
    resolveSrv: async () => {
      noFailoverSrvCalls++;
      return [
        { name: 'localhost', port: 389, priority: 10, weight: 10 },
        { name: 'dc2.invalid', port: 389, priority: 20, weight: 10 },
      ];
    },
  });
  assert.equal((await dirAutoNoFailover.lookupByLogin('worker@example.test')).id, workerGuid);
  assert.equal(noFailoverSrvCalls, 1);
  goodDc.state.searchBehavior = 'unavailable';
  await assert.rejects(dirAutoNoFailover.lookupByLogin('worker@example.test'));
  assert.equal(noFailoverSrvCalls, 1, 'AD_FAILOVER_ENABLED=false 時不得透過 SRV 刷新切換到其他 DC');
  goodDc.state.searchBehavior = 'ok';

  // DNS SRV 空結果或查詢失敗 -> 回報目錄不可用
  const emptySrv = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: 'empty.example.test', AD_HOST: '', AD_PORT: String(goodDc.port),
  }), { resolveSrv: async () => [] });
  await assert.rejects(emptySrv.lookupByLogin('worker@example.test'), /no usable domain controllers/i);

  const errSrv = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: 'fail.example.test', AD_HOST: '', AD_PORT: String(goodDc.port),
  }), { resolveSrv: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); } });
  await assert.rejects(errSrv.lookupByLogin('worker@example.test'), { code: 'ENOTFOUND' });
});

test('多台 DC Failover、停用 Failover、TLS 錯誤備援、防鎖定（錯密碼／停用／不明結果／服務帳號錯密不重試）與總逾時上限', async t => {
  const net = await import('node:net');

  // 建立一對共享相同 port 的本機伺服器輔助函式（綁在 127.0.0.1 與 ::1，跨平台且無需額外網卡）
  async function createDualDcPair(mode, opts1 = {}, opts2 = {}) {
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const sharedPort = probe.address().port;
    await new Promise(r => probe.close(r));
    const s1 = await createMockLdapServer(ldap, { mode, host: '127.0.0.1', port: sharedPort, entries: [makeEntry()], ...opts1 });
    const s2 = await createMockLdapServer(ldap, { mode, host: '::1', port: sharedPort, entries: [makeEntry()], ...opts2 });
    return { port: sharedPort, s1, s2, hosts: '127.0.0.1,[::1]' };
  }

  const pair = await createDualDcPair('ldap', {}, {});
  t.after(async () => { await pair.s1.close(); await pair.s2.close(); });

  const envDual = overrides => baseEnv({
    AD_PROTOCOL: 'ldap',
    AD_ALLOW_INSECURE: 'true',
    AD_TLS_CA_PATH: '',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: '',
    AD_HOSTS: pair.hosts,
    AD_PORT: String(pair.port),
    AD_CONNECT_TIMEOUT: '800',
    AD_TIMEOUT: '800',
    AD_TOTAL_TIMEOUT: '3000',
    ...overrides,
  });

  const creds = { login: 'worker@example.test', password: 'test-worker-secret' };

  // 1. DC1 暫時不可用 (52 Unavailable) -> 自動備援到 DC2，搜尋與員工 bind 都在 DC2 完成！
  pair.s1.state.searchBehavior = 'unavailable';
  const dirFailover = await createLdapsDirectory(envDual());
  assert.deepEqual(await dirFailover.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(pair.s1.state.stats.userBinds, 0, 'DC1 失敗時員工 bind 不可送往 DC1');
  assert.equal(pair.s2.state.stats.searches, 1);
  assert.equal(pair.s2.state.stats.userBinds, 1, '搜尋與員工 bind 都在同一台 DC2 完成');

  // 2. AD_FAILOVER_ENABLED=false -> DC1 失敗時不嘗試 DC2
  const s2Before = pair.s2.state.stats.connections;
  const dirNoFailover = await createLdapsDirectory(envDual({ AD_FAILOVER_ENABLED: 'false' }));
  await assert.rejects(dirNoFailover.verify(creds));
  assert.equal(pair.s2.state.stats.connections, s2Before, '停用 failover 時不得連到 DC2');

  // 3. 員工密碼錯誤 -> 在 DC1 回 null，絕不跨 DC2 重試！
  pair.s1.state.searchBehavior = 'ok';
  const s2ConnBeforeWrong = pair.s2.state.stats.connections;
  assert.equal(await dirFailover.verify({ login: 'worker@example.test', password: 'wrong-password' }), null);
  assert.equal(pair.s2.state.stats.connections, s2ConnBeforeWrong, '員工錯密碼不可重試 DC2');

  // 4. 公司目錄停用 -> 在 DC1 回 null，絕不跨 DC2 重試！
  pair.s1.state.entries[0].attributes.userAccountControl = '514';
  const s2ConnBeforeDisabled = pair.s2.state.stats.connections;
  assert.equal(await dirFailover.verify(creds), null);
  assert.equal(pair.s2.state.stats.connections, s2ConnBeforeDisabled, '公司目錄停用時不可重試 DC2');
  pair.s1.state.entries[0].attributes.userAccountControl = '512';

  // 5. 員工密碼送出後斷線 / 逾時（結果不明）-> 拋錯且絕不重送到 DC2！
  pair.s1.state.bindBehavior = 'user-drop';
  const s2ConnBeforeDrop = pair.s2.state.stats.connections;
  await assert.rejects(dirFailover.verify(creds));
  assert.equal(pair.s2.state.stats.connections, s2ConnBeforeDrop, '員工 bind 結果不明時絕不可跨 DC2 重送密碼');

  pair.s1.state.bindBehavior = 'user-timeout';
  const s2ConnBeforeTimeout = pair.s2.state.stats.connections;
  await assert.rejects(dirFailover.verify(creds));
  assert.equal(pair.s2.state.stats.connections, s2ConnBeforeTimeout, '員工 bind 逾時絕不可跨 DC2 重送密碼');
  pair.s1.state.bindBehavior = 'ok';

  // 6. 服務帳號憑證錯誤 (49) -> 明確診斷且不盲目跨 DC2 重試！
  pair.s1.state.bindBehavior = 'service-invalid-cred';
  const s2ConnBeforeSvc = pair.s2.state.stats.connections;
  await assert.rejects(dirFailover.verify(creds), { code: 'AD_SERVICE_AUTH_FAILED' });
  assert.equal(pair.s2.state.stats.connections, s2ConnBeforeSvc, '服務帳號帳密錯誤不應盲目重試 DC2');
  pair.s1.state.bindBehavior = 'ok';

  // 7. TLS 驗證失敗於 DC1（不可信憑證）-> 絕不用該連線，在相同 TLS 政策下備援至可信 DC2！
  const tlsPair = await createDualDcPair('ldaps', { tlsCert: pki.untrustedCert }, { tlsCert: pki.ip6Cert });
  t.after(async () => { await tlsPair.s1.close(); await tlsPair.s2.close(); });
  const dirTlsFailover = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'ldaps',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: '',
    AD_HOSTS: tlsPair.hosts,
    AD_PORT: String(tlsPair.port),
    AD_CONNECT_TIMEOUT: '1500',
    AD_TIMEOUT: '1500',
    AD_TOTAL_TIMEOUT: '4000',
  }));
  assert.deepEqual(await dirTlsFailover.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(tlsPair.s1.state.stats.serviceBinds, 0, 'TLS 驗證失敗的 DC1 絕不得送出任何 bind');
  assert.equal(tlsPair.s2.state.stats.serviceBinds, 1);
  assert.equal(tlsPair.s2.state.stats.userBinds, 1);

  // 8. StartTLS 失敗於 DC1（拒絕升級）-> 不降級，備援至支援 StartTLS 的 DC2！
  const startTlsPair = await createDualDcPair('starttls', { tlsCert: pki.ipCert, startTlsBehavior: 'reject' }, { tlsCert: pki.ip6Cert });
  t.after(async () => { await startTlsPair.s1.close(); await startTlsPair.s2.close(); });
  const dirStartTlsFailover = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'starttls',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: '',
    AD_HOSTS: startTlsPair.hosts,
    AD_PORT: String(startTlsPair.port),
    AD_CONNECT_TIMEOUT: '1500',
    AD_TIMEOUT: '1500',
    AD_TOTAL_TIMEOUT: '4000',
  }));
  assert.deepEqual(await dirStartTlsFailover.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(startTlsPair.s1.state.stats.plaintextBinds, 0);
  assert.equal(startTlsPair.s1.state.stats.serviceBinds, 0);
  assert.equal(startTlsPair.s2.state.stats.plaintextBinds, 0);
  assert.equal(startTlsPair.s2.state.stats.userBinds, 1);

  // 8b. 員工 bind 尚未送出前（DC1 搜尋成功，但第 2 條員工 bind 連線在 TLS 交握前斷線）-> 尚未傳送密碼，安全備援至 DC2 完成搜尋與 bind
  const preBindDropPair = await createDualDcPair('ldaps', { tlsCert: pki.ipCert, dropConnectionOnCount: 2 }, { tlsCert: pki.ip6Cert });
  t.after(async () => { await preBindDropPair.s1.close(); await preBindDropPair.s2.close(); });
  const dirPreBindFailover = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'ldaps',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: '',
    AD_HOSTS: preBindDropPair.hosts,
    AD_PORT: String(preBindDropPair.port),
    AD_CONNECT_TIMEOUT: '1500',
    AD_TIMEOUT: '1500',
    AD_TOTAL_TIMEOUT: '4000',
  }));
  assert.deepEqual(await dirPreBindFailover.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(preBindDropPair.s1.state.stats.userBinds, 0, 'DC1 在送出員工密碼前已斷線，0 次員工 bind');
  assert.equal(preBindDropPair.s2.state.stats.searches, 1, '備援後 DC2 重新完成搜尋');
  assert.equal(preBindDropPair.s2.state.stats.userBinds, 1, '備援後 DC2 完成員工 bind');

  // 9. 整體逾時 AD_TOTAL_TIMEOUT 有界約束
  pair.s1.state.searchBehavior = 'timeout';
  pair.s2.state.searchBehavior = 'timeout';
  const dirBounded = await createLdapsDirectory(envDual({
    AD_CONNECT_TIMEOUT: '2000',
    AD_TIMEOUT: '2000',
    AD_TOTAL_TIMEOUT: '450',
  }));
  const t0 = Date.now();
  await assert.rejects(dirBounded.lookupByLogin('worker@example.test'), { code: 'ETIMEDOUT' });
  assert.ok(Date.now() - t0 < 1800, '總逾時 AD_TOTAL_TIMEOUT 應限制整體耗時');
});

test('lookupById 生命週期狀態確認：單台查無不誤撤、全體已知候選一致查無才確認不存在、異常／停用 failover 視為不可確認', async t => {
  const net = await import('node:net');
  const probe = net.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const sharedPort = probe.address().port;
  await new Promise(r => probe.close(r));

  const dc1 = await createMockLdapServer(ldap, { mode: 'ldap', host: '127.0.0.1', port: sharedPort, entries: [makeEntry()] });
  const dc2 = await createMockLdapServer(ldap, { mode: 'ldap', host: '::1', port: sharedPort, entries: [makeEntry()] });
  t.after(async () => { await dc1.close(); await dc2.close(); });

  const diagnostics = [];
  const makeDir = (overrides = {}) => createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'ldap',
    AD_ALLOW_INSECURE: 'true',
    AD_TLS_CA_PATH: '',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: '',
    AD_HOSTS: '127.0.0.1,[::1]',
    AD_PORT: String(sharedPort),
    AD_SEARCH_FILTER: '(department=MustNotApplyToLookupById)',
    AD_CONNECT_TIMEOUT: '800',
    AD_TIMEOUT: '800',
    AD_TOTAL_TIMEOUT: '3000',
    ...overrides,
  }), { onDiagnostic: event => diagnostics.push(event) });

  const dir = await makeDir();

  // 1. DC1 查得啟用（忽略 AD_SEARCH_FILTER）-> 立刻回 enabled: true，不需再查 DC2
  const dc2Before = dc2.state.stats.searches;
  assert.deepEqual(await dir.lookupById(workerGuid), { id: workerGuid, displayName: 'Test Worker', enabled: true, login: 'worker@example.test' });
  assert.equal(dc2.state.stats.searches, dc2Before);

  // 2. DC1 查無（模擬複寫延遲），DC2 查得啟用 -> 回 enabled: true，不誤判停用！
  dc1.state.entries = [];
  assert.deepEqual(await dir.lookupById(workerGuid), { id: workerGuid, displayName: 'Test Worker', enabled: true, login: 'worker@example.test' });

  // 3. DC1 查無，DC2 明確查得停用 (514) -> 回 enabled: false
  dc2.state.entries[0].attributes.userAccountControl = '514';
  assert.deepEqual(await dir.lookupById(workerGuid), { id: workerGuid, displayName: 'Test Worker', enabled: false, login: 'worker@example.test' });

  // 4. DC1 查無，DC2 故障 -> 視為不可確認（拋錯並記錄診斷），不可回 null！
  dc2.state.searchBehavior = 'unavailable';
  diagnostics.length = 0;
  await assert.rejects(dir.lookupById(workerGuid));
  assert.ok(diagnostics.some(d => d.event === 'lookupById_unconfirmed' && d.absentCount === 1 && d.totalCandidates === 2));

  // 5. DC1 故障，DC2 查無 -> 視為不可確認（拋錯），不可回 null！
  dc1.state.searchBehavior = 'unavailable';
  dc2.state.searchBehavior = 'ok';
  dc2.state.entries = [];
  await assert.rejects(dir.lookupById(workerGuid));

  // 6. DC1 與 DC2 全數成功且一致查無 -> 確認不存在，回 null！
  dc1.state.searchBehavior = 'ok';
  assert.equal(await dir.lookupById(workerGuid), null);

  // 7. 停用 failover 但已知候選有多台且 DC1 查無 -> 無法確認全體候選，視為不可確認！
  const dirNoFailover = await makeDir({ AD_FAILOVER_ENABLED: 'false' });
  await assert.rejects(dirNoFailover.lookupById(workerGuid));

  // 8. manual 單台 DC 成功查無 -> 所有已知候選（1 台）皆成功確認不存在，回 null！
  const dirSingle = await makeDir({ AD_HOSTS: undefined, AD_HOST: '127.0.0.1' });
  assert.equal(await dirSingle.lookupById(workerGuid), null);

  // 9. 資料異常（壞掉的 userAccountControl 或 GUID 不符）-> 不可確認（拋錯）
  dc1.state.entries = [makeEntry()];
  dc1.state.searchBehavior = 'malformed';
  await assert.rejects(dirSingle.lookupById(workerGuid), { code: 'AD_MALFORMED_IDENTITY' });
  dc1.state.searchBehavior = 'wrong-guid';
  await assert.rejects(dirSingle.lookupById(workerGuid), { code: 'AD_MALFORMED_IDENTITY' });
  dc1.state.searchBehavior = 'ok';

  // 10. SRV 候選清單遭截斷（truncated）時，即使受查 DC 查無身分也不得回傳 null 觸發撤權
  const ldapsDc = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.localhostCert, entries: [] });
  t.after(() => ldapsDc.close());
  const dirTruncated = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'corp.example.test',
    AD_HOST: '',
    AD_PORT: String(ldapsDc.port),
  }), {
    maxSrvCandidates: 1,
    resolveSrv: async () => [
      { name: 'localhost', port: 389, priority: 10, weight: 10 },
      { name: 'dc2.example.test', port: 389, priority: 20, weight: 10 },
    ],
  });
  await assert.rejects(dirTruncated.lookupById(workerGuid));
  // 但若受查 DC 明確查得身分（啟用或停用），仍可立即回報
  ldapsDc.state.entries = [makeEntry()];
  assert.equal((await dirTruncated.lookupById(workerGuid)).enabled, true);

  // 11. 快取 DC 失敗觸發 SRV 刷新後，即使刷新後的 DC 查無身分，因本次操作已有先前失敗 DC，也不得回傳 null
  let refreshClock = 50_000;
  let refreshCount = 0;
  const dirRefreshAbsent = await createLdapsDirectory(baseEnv({
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'corp.example.test',
    AD_HOST: '',
    AD_PORT: String(ldapsDc.port),
  }), {
    now: () => refreshClock,
    srvCacheTtlMs: 60_000,
    resolveSrv: async () => {
      refreshCount++;
      if (refreshCount === 2) {
        ldapsDc.state.searchBehavior = 'ok';
        ldapsDc.state.entries = [];
      }
      return [{ name: 'localhost', port: 389, priority: 10, weight: 10 }];
    },
  });
  assert.equal((await dirRefreshAbsent.lookupById(workerGuid)).enabled, true);
  assert.equal(refreshCount, 1);
  ldapsDc.state.searchBehavior = 'unavailable';
  await assert.rejects(dirRefreshAbsent.lookupById(workerGuid));
  assert.equal(refreshCount, 2, '刷新後的空結果不得在本次含故障的操作中確認不存在');
});


test('AD_DNS_SERVERS 使用獨立 DNS Resolver 完成真實 UDP SRV 與 DC 主機解析，支援 LDAPS／StartTLS 且不影響全域 DNS', async t => {
  const dgram = await import('node:dgram');
  const dns = await import('node:dns');

  // 啟動本機極簡 UDP DNS 測試伺服器：回應 _ldap._tcp.dc._msdcs.dns-test.invalid (SRV) 與 dc1.dns-test.invalid (A -> 127.0.0.1)
  const encodeName = name => {
    const parts = name.replace(/\.$/, '').split('.');
    const bufs = [];
    for (const p of parts) {
      const b = Buffer.from(p, 'ascii');
      bufs.push(Buffer.from([b.length]), b);
    }
    bufs.push(Buffer.from([0]));
    return Buffer.concat(bufs);
  };
  const decodeName = (msg, offset) => {
    const labels = [];
    let pos = offset;
    while (pos < msg.length && msg[pos] !== 0) {
      const len = msg[pos++];
      labels.push(msg.subarray(pos, pos + len).toString('ascii'));
      pos += len;
    }
    return { name: labels.join('.').toLowerCase(), next: pos + 1 };
  };

  const queries = [];
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    const id = msg.readUInt16BE(0);
    const { name, next } = decodeName(msg, 12);
    const qtype = msg.readUInt16BE(next);
    const qclass = msg.readUInt16BE(next + 2);
    const question = msg.subarray(12, next + 4);
    queries.push({ name, qtype });

    const answers = [];
    if (name === '_ldap._tcp.dc._msdcs.dns-test.invalid' && qtype === 33) {
      const target = encodeName('dc1.dns-test.invalid');
      const rdata = Buffer.alloc(6 + target.length);
      rdata.writeUInt16BE(10, 0); // priority
      rdata.writeUInt16BE(10, 2); // weight
      rdata.writeUInt16BE(389, 4); // SRV port (應被 AD_PORT 覆寫)
      target.copy(rdata, 6);
      const rr = Buffer.alloc(12 + rdata.length);
      rr.writeUInt16BE(0xc00c, 0); // pointer to question name
      rr.writeUInt16BE(33, 2);
      rr.writeUInt16BE(1, 4);
      rr.writeUInt32BE(60, 6);
      rr.writeUInt16BE(rdata.length, 10);
      rdata.copy(rr, 12);
      answers.push(rr);
    } else if (name === 'dc1.dns-test.invalid' && qtype === 1) {
      const rr = Buffer.alloc(16);
      rr.writeUInt16BE(0xc00c, 0);
      rr.writeUInt16BE(1, 2); // A
      rr.writeUInt16BE(1, 4);
      rr.writeUInt32BE(60, 6);
      rr.writeUInt16BE(4, 10);
      rr[12] = 127; rr[13] = 0; rr[14] = 0; rr[15] = 1;
      answers.push(rr);
    }

    const header = Buffer.alloc(12);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(0x8180, 2); // QR=1, RD=1, RA=1, NOERROR
    header.writeUInt16BE(1, 4); // QDCOUNT
    header.writeUInt16BE(answers.length, 6); // ANCOUNT
    udp.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
  });
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const dnsPort = udp.address().port;

  const dcCert = pki.makeCert('dc1-dns', 'dc1.dns-test.invalid', 'DNS:dc1.dns-test.invalid');
  const ldapsDc = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: dcCert, entries: [makeEntry()] });
  const startTlsDc = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: dcCert, entries: [makeEntry()] });
  t.after(async () => {
    udp.close();
    await ldapsDc.close();
    await startTlsDc.close();
  });

  const globalServersBefore = dns.getServers();
  const creds = { login: 'worker@example.test', password: 'test-worker-secret' };

  // 1. LDAPS + auto + AD_DNS_SERVERS -> 透過獨立 DNS 查 SRV 與 A 紀錄，並通過 DNS:dc1.dns-test.invalid 憑證驗證
  const dirLdaps = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'ldaps',
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'dns-test.invalid',
    AD_DNS_SERVERS: `127.0.0.1:${dnsPort}`,
    AD_HOST: '',
    AD_PORT: String(ldapsDc.port),
  }));
  assert.deepEqual(await dirLdaps.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });

  // 2. StartTLS + auto + AD_DNS_SERVERS -> 同樣透過獨立 DNS 完成 TCP 連線與 StartTLS 憑證驗證
  const dirStartTls = await createLdapsDirectory(baseEnv({
    AD_PROTOCOL: 'starttls',
    AD_DISCOVERY_MODE: 'auto',
    AD_DOMAIN: 'dns-test.invalid',
    AD_DNS_SERVERS: `127.0.0.1:${dnsPort}`,
    AD_HOST: '',
    AD_PORT: String(startTlsDc.port),
  }));
  assert.deepEqual(await dirStartTls.verify(creds), { id: workerGuid, displayName: 'Test Worker', login: 'worker@example.test' });
  assert.equal(startTlsDc.state.stats.plaintextBinds, 0);

  assert.ok(queries.some(q => q.name === '_ldap._tcp.dc._msdcs.dns-test.invalid' && q.qtype === 33), '應向自訂 DNS 查詢 SRV');
  assert.ok(queries.some(q => q.name === 'dc1.dns-test.invalid' && q.qtype === 1), '應向自訂 DNS 解析 DC 主機 A 紀錄');
  assert.deepEqual(dns.getServers(), globalServersBefore, '不得改動 Node 全域 DNS 設定');
});

test('搜尋到兩個人、結果被截斷都拒絕；空的帳密不連線；沒有時間就不開始', async t => {
  const dc = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  t.after(() => dc.close());
  const creds = { login: 'worker@example.test', password: 'test-worker-secret' };
  const directory = await createLdapsDirectory(baseEnv({ AD_PORT: String(dc.port) }));
  for (const [behavior, code] of [['duplicate', 'AD_AMBIGUOUS_IDENTITY'], ['size-limit-one', 'AD_SIZE_LIMIT_EXCEEDED']]) {
    dc.state.searchBehavior = behavior;
    await assert.rejects(directory.verify(creds), { code });
    await assert.rejects(directory.lookupById(workerGuid), { code });
  }
  assert.equal(dc.state.stats.userBinds, 0, '不確定是誰就不送密碼');

  const before = dc.state.stats.connections;
  for (const bad of ['', 'a\0b', undefined, 7]) {
    assert.equal(await directory.verify({ ...creds, password: bad }), null);
    assert.equal(await directory.verify({ ...creds, login: bad }), null);
    assert.equal(await directory.lookupByLogin(bad), null);
  }
  assert.equal(dc.state.stats.connections, before, '空密碼在 LDAP 是匿名登入，不能送出去');

  let clock = 0, asked = 0;
  const late = await createLdapsDirectory(baseEnv({ AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: 'example.test', AD_HOST: '' }),
    { now: () => (clock += 10_000), resolveSrv: async () => { asked++; return []; } });
  await assert.rejects(late.lookupByLogin('worker'), { code: 'ETIMEDOUT' });
  assert.equal(asked, 0);
});

test('快取的 DC 全部故障、重新查到的 DC 說沒有這個人：不能當作不存在', async t => {
  const dc = await createMockLdapServer(ldap, { mode: 'ldaps', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  t.after(() => dc.close());
  let round = 0;
  const directory = await createLdapsDirectory(baseEnv({ AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: 'example.test', AD_HOST: '', AD_PORT: String(dc.port) }), {
    resolveSrv: async () => { if (++round === 2) { dc.state.searchBehavior = 'ok'; dc.state.entries.length = 0; } return [{ name: 'localhost', port: 636, priority: 0, weight: 0 }]; },
  });
  assert.equal((await directory.lookupById(workerGuid)).id, workerGuid);
  dc.state.searchBehavior = 'unavailable';
  await assert.rejects(directory.lookupById(workerGuid), /unconfirmed/);
  assert.equal(round, 2);
});

test('StartTLS 每一層都單獨擋得住明文：沒有真的升級、升級後斷線要重連、連線不再是加密的', async t => {
  const dc = await createMockLdapServer(ldap, { mode: 'starttls', tlsCert: pki.localhostCert, entries: [makeEntry()] });
  t.after(() => dc.close());
  const creds = { login: 'worker@example.test', password: 'test-worker-secret' };
  const directory = await createLdapsDirectory(baseEnv({ AD_PROTOCOL: 'starttls', AD_PORT: String(dc.port) }));
  const { startTLS, bind } = ldap.Client.prototype;
  /** 換掉 ldapts 的一步再登入；回傳錯誤和這次開了幾條連線 */
  async function signIn(changes) {
    const before = dc.state.stats.connections;
    Object.assign(ldap.Client.prototype, changes);
    try { await directory.verify(creds); return {}; }
    catch ({ message, code }) {
      await new Promise(resolve => setTimeout(resolve, 50)); // 等伺服器那邊算到連線
      return { message, code, connections: dc.state.stats.connections - before };
    }
    finally { Object.assign(ldap.Client.prototype, { startTLS, bind }); }
  }
  assert.deepEqual(await signIn({ startTLS: async () => {} }), { message: 'AD StartTLS upgrade did not complete', code: undefined, connections: 1 });
  assert.deepEqual(await signIn({ bind(...args) { // 斷線後 ldapts 會清掉 socket，下一個動作就重連
    this.socket.destroy();
    this.socket = undefined;
    return bind.apply(this, args);
  } }), { message: 'StartTLS client must not reconnect on plaintext socket', code: 'AD_STARTTLS_RECONNECT_BLOCKED', connections: 1 });
  const unencrypted = await signIn({ bind(...args) { this.startTLSUpgraded = false; return bind.apply(this, args); } });
  assert.equal(unencrypted.code, 'AD_STARTTLS_DOWNGRADE_BLOCKED');
  assert.deepEqual([dc.state.stats.plaintextBinds, dc.state.stats.serviceBinds], [0, 0], '密碼沒有送出去');
  assert.equal((await directory.verify(creds)).id, workerGuid, '沒有動手腳就能登入');
});

test.after(() => pki.cleanup());
