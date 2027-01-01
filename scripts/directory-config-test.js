// Adapted from cyljacky02/aigile-oss (MIT, Copyright (c) 2026 alansid).
// 可配置式 AD／LDAP 設定解析與舊格式相容測試。用法：node scripts/directory-config-test.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasDirectoryEnv, isDirectoryInsecureHttpAllowed, isDirectorySignInEnabled, parseDirectoryConfig } from '../src/node/directory-config.ts';
import { sanitizeDirectoryError } from '../src/node/directory-errors.ts';
import { selectSrvCandidates, selectSrvCandidateSet } from '../src/node/directory-srv.ts';

const baseNew = {
  AD_ENABLED: 'true',
  AD_DOMAIN: 'corp.example.test',
  AD_DIRECTORY_SCOPE: 'corp.example.test',
  AD_BASE_DN: 'DC=corp,DC=example,DC=test',
  AD_BIND_DN: 'CN=AIgile Lookup,OU=Service Accounts,DC=corp,DC=example,DC=test',
  AD_BIND_PASSWORD: 'super-secret-bind-password',
  AD_TLS_CA_PATH: '/run/aigile/company-ca.pem',
};

const baseLegacy = {
  AD_LDAPS_URL: 'ldaps://dc1.example.test:636',
  AD_BASE_DN: 'DC=example,DC=test',
  AD_BIND_DN: 'CN=Service,DC=example,DC=test',
  AD_BIND_PASSWORD: 'legacy-secret-password',
  AD_CA_FILE: '/run/aigile/company-ca.pem',
  AD_DIRECTORY_SCOPE: 'example.test',
};

test('未設定任何 AD 變數或明確 AD_ENABLED=false 時停用（含殘留舊 URL）', () => {
  assert.equal(hasDirectoryEnv({}), false);
  assert.equal(isDirectorySignInEnabled({}), false);
  assert.equal(parseDirectoryConfig({}), null);

  const disabledWithLegacy = { ...baseLegacy, AD_ENABLED: 'false' };
  assert.equal(hasDirectoryEnv(disabledWithLegacy), true);
  assert.equal(isDirectorySignInEnabled(disabledWithLegacy), false);
  assert.equal(parseDirectoryConfig(disabledWithLegacy), null);

  assert.equal(parseDirectoryConfig({ AD_ENABLED: 'FALSE', AD_HOST: 'not a host!!' }), null);
});

test('新格式預設值：LDAPS、auto、port 636、5000ms 連線/操作逾時、15000ms 總逾時、啟用 failover', () => {
  const cfg = parseDirectoryConfig(baseNew);
  assert.equal(cfg.mode, 'configured');
  assert.equal(cfg.protocol, 'ldaps');
  assert.equal(cfg.discoveryMode, 'auto');
  assert.equal(cfg.domain, 'corp.example.test');
  assert.deepEqual(cfg.hosts, []);
  assert.equal(cfg.port, 636);
  assert.equal(cfg.userAttribute, 'auto');
  assert.equal(cfg.searchFilter, null);
  assert.equal(cfg.allowInsecure, false);
  assert.equal(cfg.caPath, '/run/aigile/company-ca.pem');
  assert.equal(cfg.connectTimeoutMs, 5000);
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.totalTimeoutMs, 15000);
  assert.equal(cfg.failoverEnabled, true);
  assert.equal(cfg.dnsServers, null);
  assert.equal(isDirectorySignInEnabled(baseNew), true);
});

test('AD_DNS_SERVERS 解析 IPv4／IPv6／可選 Port、去重並拒絕主機名稱與無效格式', () => {
  const parsed = parseDirectoryConfig({
    ...baseNew,
    AD_DNS_SERVERS: '8.8.8.8, 1.1.1.1:5353, 8.8.8.8, [2001:db8::53]:53, ::1, [::1]',
  });
  assert.deepEqual(parsed.dnsServers, ['8.8.8.8', '1.1.1.1:5353', '[2001:db8::53]:53', '::1']);

  for (const bad of ['dns.example.test', '8.8.8.8,,1.1.1.1', '8.8.8.8:0', '8.8.8.8:70000', 'http://8.8.8.8', '[::1]:abc']) {
    assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_DNS_SERVERS: bad }), /AD_DNS_SERVERS/);
  }
});

test('舊格式 AD_LDAPS_URL 與 AD_CA_FILE 保留既有預設（manual、ldaps、3000ms）', () => {
  const cfg = parseDirectoryConfig(baseLegacy);
  assert.equal(cfg.mode, 'legacy');
  assert.equal(cfg.protocol, 'ldaps');
  assert.equal(cfg.discoveryMode, 'manual');
  assert.deepEqual(cfg.hosts, ['dc1.example.test']);
  assert.equal(cfg.port, 636);
  assert.equal(cfg.caPath, '/run/aigile/company-ca.pem');
  assert.equal(cfg.connectTimeoutMs, 3000);
  assert.equal(cfg.timeoutMs, 3000);
  assert.equal(cfg.totalTimeoutMs, 15000);
  assert.equal(cfg.failoverEnabled, true);
  assert.equal(isDirectorySignInEnabled(baseLegacy), true);

  const customPort = parseDirectoryConfig({ ...baseLegacy, AD_LDAPS_URL: 'ldaps://dc1.example.test:1636' });
  assert.equal(customPort.port, 1636);
});

test('新舊同義設定一致可接受；衝突則拒絕且不回顯秘密', () => {
  const consistent = parseDirectoryConfig({
    ...baseLegacy,
    AD_ENABLED: 'true',
    AD_PROTOCOL: 'ldaps',
    AD_DISCOVERY_MODE: 'manual',
    AD_HOST: 'DC1.EXAMPLE.TEST',
    AD_PORT: '636',
    AD_TLS_CA_PATH: '/run/aigile/company-ca.pem',
  });
  assert.equal(consistent.protocol, 'ldaps');
  assert.deepEqual(consistent.hosts, ['dc1.example.test']);
  assert.equal(consistent.port, 636);

  const conflicts = [
    { ...baseLegacy, AD_PROTOCOL: 'starttls' },
    { ...baseLegacy, AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: 'corp.example.test' },
    { ...baseLegacy, AD_HOST: 'dc2.example.test' },
    { ...baseLegacy, AD_HOSTS: 'dc1.example.test,dc2.example.test' },
    { ...baseLegacy, AD_PORT: '1636' },
    { ...baseLegacy, AD_TLS_CA_PATH: '/run/aigile/other-ca.pem' },
    { ...baseLegacy, AD_DOMAIN: 'corp.example.test' },
  ];
  for (const env of conflicts) {
    assert.throws(() => parseDirectoryConfig(env), err => {
      assert.ok(!err.message.includes(baseLegacy.AD_BIND_PASSWORD));
      return true;
    });
  }
});

test('新格式部分設定但未明確啟用時拒絕，不靜默回退本機登入', () => {
  for (const partial of [
    { AD_HOST: 'dc1.example.test' },
    { AD_DOMAIN: 'corp.example.test' },
    { AD_PROTOCOL: 'starttls' },
    { AD_BASE_DN: 'DC=example,DC=test' },
    { AD_BIND_PASSWORD: 'do-not-echo-this-secret' },
  ]) {
    assert.throws(() => parseDirectoryConfig(partial), err => {
      assert.match(err.message, /AD_ENABLED/);
      assert.ok(!err.message.includes('do-not-echo-this-secret'));
      return true;
    });
  }
});

test('協定預設 Port、明文 opt-in 與禁止用 AD_ALLOW_INSECURE 關閉 TLS 驗證', () => {
  const starttls = parseDirectoryConfig({ ...baseNew, AD_PROTOCOL: 'starttls' });
  assert.equal(starttls.protocol, 'starttls');
  assert.equal(starttls.port, 389);

  // 明文未 opt-in 拒絕
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_PROTOCOL: 'ldap' }), /AD_ALLOW_INSECURE/);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_PROTOCOL: 'ldap', AD_ALLOW_INSECURE: 'false' }), /AD_ALLOW_INSECURE/);

  // 明文 opt-in 允許且不強制 CA
  const plain = parseDirectoryConfig({
    ...baseNew,
    AD_PROTOCOL: 'ldap',
    AD_ALLOW_INSECURE: 'true',
    AD_TLS_CA_PATH: '',
  });
  assert.equal(plain.protocol, 'ldap');
  assert.equal(plain.port, 389);
  assert.equal(plain.allowInsecure, true);
  assert.equal(plain.allowInsecureHttp, false);
  assert.equal(plain.caPath, null);
  assert.equal(isDirectoryInsecureHttpAllowed(baseNew), false);

  // AD_ALLOW_INSECURE_HTTP 與 AD_ALLOW_INSECURE 獨立控制
  const httpOptIn = parseDirectoryConfig({ ...baseNew, AD_ALLOW_INSECURE_HTTP: 'true' });
  assert.equal(httpOptIn.protocol, 'ldaps');
  assert.equal(httpOptIn.allowInsecure, false);
  assert.equal(httpOptIn.allowInsecureHttp, true);
  assert.equal(isDirectoryInsecureHttpAllowed({ ...baseNew, AD_ALLOW_INSECURE_HTTP: 'true' }), true);
  assert.equal(isDirectoryInsecureHttpAllowed({ AD_ENABLED: 'false', AD_ALLOW_INSECURE_HTTP: 'true' }), false);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_ALLOW_INSECURE_HTTP: '1' }), /AD_ALLOW_INSECURE_HTTP/);

  // LDAPS / StartTLS 禁止設定 AD_ALLOW_INSECURE=true
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_PROTOCOL: 'ldaps', AD_ALLOW_INSECURE: 'true' }), /AD_ALLOW_INSECURE/);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_PROTOCOL: 'starttls', AD_ALLOW_INSECURE: 'true' }), /AD_ALLOW_INSECURE/);
});

test('manual 模式支援單一 AD_HOST、多台 AD_HOSTS、IPv4／IPv6、互斥檢查與去重', () => {
  const single = parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOST: '192.0.2.10' });
  assert.deepEqual(single.hosts, ['192.0.2.10']);

  const ipv6 = parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOST: '[2001:db8::10]' });
  assert.deepEqual(ipv6.hosts, ['2001:db8::10']);

  const multi = parseDirectoryConfig({
    ...baseNew,
    AD_DISCOVERY_MODE: 'manual',
    AD_DOMAIN: '',
    AD_HOSTS: 'dc1.example.test, dc2.example.test, DC1.EXAMPLE.TEST, 192.0.2.11',
  });
  assert.deepEqual(multi.hosts, ['dc1.example.test', 'dc2.example.test', '192.0.2.11']);

  // 互斥與缺漏
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOST: 'dc1.example.test', AD_HOSTS: 'dc2.example.test' }), /AD_HOST.*AD_HOSTS/);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '' }), /AD_HOST/);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'auto', AD_HOST: 'dc1.example.test' }), /AD_HOST/);
  assert.throws(() => parseDirectoryConfig({ ...baseNew, AD_DISCOVERY_MODE: 'auto', AD_DOMAIN: '' }), /AD_DOMAIN/);
});

test('驗證無效協定、布林、Host、Port、逾時、屬性、Filter 與必要欄位', () => {
  const badCases = [
    [{ ...baseNew, AD_ENABLED: '1' }, /AD_ENABLED/],
    [{ ...baseNew, AD_PROTOCOL: 'ldapi' }, /AD_PROTOCOL/],
    [{ ...baseNew, AD_DISCOVERY_MODE: 'dns' }, /AD_DISCOVERY_MODE/],
    [{ ...baseNew, AD_ALLOW_INSECURE: 'yes' }, /AD_ALLOW_INSECURE/],
    [{ ...baseNew, AD_FAILOVER_ENABLED: '0' }, /AD_FAILOVER_ENABLED/],
    [{ ...baseNew, AD_DOMAIN: '192.0.2.10' }, /AD_DOMAIN/],
    [{ ...baseNew, AD_DOMAIN: 'ldaps://corp.example.test' }, /AD_DOMAIN/],
    [{ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOST: 'ldaps://dc1.example.test' }, /AD_HOST/],
    [{ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOST: 'dc1.example.test:636' }, /AD_HOST/],
    [{ ...baseNew, AD_DISCOVERY_MODE: 'manual', AD_DOMAIN: '', AD_HOSTS: 'dc1.example.test,,dc2.example.test' }, /AD_HOSTS/],
    [{ ...baseNew, AD_PORT: '0' }, /AD_PORT/],
    [{ ...baseNew, AD_PORT: '65536' }, /AD_PORT/],
    [{ ...baseNew, AD_PORT: '636abc' }, /AD_PORT/],
    [{ ...baseNew, AD_CONNECT_TIMEOUT: '0' }, /AD_CONNECT_TIMEOUT/],
    [{ ...baseNew, AD_TIMEOUT: '-5' }, /AD_TIMEOUT/],
    [{ ...baseNew, AD_TOTAL_TIMEOUT: '1.5' }, /AD_TOTAL_TIMEOUT/],
    [{ ...baseNew, AD_USER_ATTRIBUTE: 'uid)(objectClass=*' }, /AD_USER_ATTRIBUTE/],
    [{ ...baseNew, AD_SEARCH_FILTER: 'department=IT' }, /AD_SEARCH_FILTER/],
    [{ ...baseNew, AD_SEARCH_FILTER: '((department=IT)' }, /AD_SEARCH_FILTER/],
    [{ ...baseNew, AD_SEARCH_FILTER: '(a=1)(b=2)' }, /AD_SEARCH_FILTER/],
    [{ ...baseNew, AD_TLS_CA_PATH: '' }, /AD_TLS_CA_PATH/],
    [{ ...baseNew, AD_DIRECTORY_SCOPE: '' }, /AD_DIRECTORY_SCOPE/],
    [{ ...baseNew, AD_BASE_DN: 'no-equals-here' }, /AD_BASE_DN/],
    [{ ...baseNew, AD_BIND_DN: 'no-equals-here' }, /AD_BIND_DN/],
    [{ ...baseNew, AD_BIND_PASSWORD: '' }, /AD_BIND_PASSWORD/],
  ];
  for (const [env, pattern] of badCases) {
    assert.throws(() => parseDirectoryConfig(env), pattern);
  }
});

test('selectSrvCandidates 依 SRV priority／weight 排序、去重、並一律套用設定 Port 而非 SRV Port', () => {
  const records = [
    { name: 'dc-slow.example.test.', port: 389, priority: 20, weight: 10 },
    { name: 'DC-A.example.test', port: 389, priority: 10, weight: 10 },
    { name: 'dc-b.example.test.', port: 3268, priority: 10, weight: 90 },
    { name: 'dc-a.example.test', port: 389, priority: 20, weight: 100 }, // 重複應去重
    { name: '.', port: 0, priority: 0, weight: 0 }, // RFC 2782 無效目標應忽略
  ];
  // random -> 0.99 讓同 priority 裡 weight 90 的 dc-b 排在 dc-a 前
  const high = selectSrvCandidates(records, { port: 636, random: () => 0.99 });
  assert.deepEqual(high, [
    { host: 'dc-b.example.test', port: 636 },
    { host: 'dc-a.example.test', port: 636 },
    { host: 'dc-slow.example.test', port: 636 },
  ]);
  // random -> 0.01 讓同 priority 裡 weight 10 的 dc-a 排在 dc-b 前
  const low = selectSrvCandidates(records, { port: 636, random: () => 0.01 });
  assert.deepEqual(low, [
    { host: 'dc-a.example.test', port: 636 },
    { host: 'dc-b.example.test', port: 636 },
    { host: 'dc-slow.example.test', port: 636 },
  ]);

  // 候選清單超過上限時明確標記 truncated
  const capped = selectSrvCandidateSet(records, { port: 636, maxCandidates: 2, random: () => 0.01 });
  assert.equal(capped.candidates.length, 2);
  assert.equal(capped.totalUnique, 3);
  assert.equal(capped.truncated, true);
});

test('sanitizeDirectoryError 遮罩秘密與控制字元並保留安全錯誤碼', () => {
  const err = new Error('Bind failed for secret123\r\nwith raw\x00detail');
  err.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
  const safe = sanitizeDirectoryError(err, ['secret123']);
  assert.equal(safe.code, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  assert.ok(!safe.message.includes('secret123'));
  assert.ok(!/[\r\n\x00]/.test(safe.message));
});
