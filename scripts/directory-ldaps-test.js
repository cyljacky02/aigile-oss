// Adapted from cyljacky02/aigile-oss (MIT, Copyright (c) 2026 alansid).
// LDAPS 傳輸與 AD 回應格式以本機 TLS 測試替身驗證。用法：npm ci && node scripts/directory-ldaps-test.js
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

function requireTool(available, reason) {
  if (available) return;
  if (process.env.LDAPS_SMOKE_REQUIRED === '1') assert.fail('directory-ldaps-test: ' + reason);
  console.log('directory-ldaps-test: skipped (' + reason + ')');
  process.exit(0);
}
let ldap;
try { ldap = await import('ldapts'); } catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  requireTool(false, 'install optional ldapts with npm ci');
}
requireTool(spawnSync('openssl', ['version']).status === 0, 'OpenSSL CLI is required for test certificates');
const { createLdapsDirectory } = await import('../src/node/directory-ldaps.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-ldaps-'));
const openssl = (...args) => {
  const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || String(r.error));
};
const ca = name => openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.pem`);
const read = file => fs.readFileSync(path.join(dir, file));
const guid = 'f4c2ce4e-1f08-4358-abdc-fe3f035af4cd';
const octets = Buffer.from('4ecec2f4081f5843abdcfe3f035af4cd', 'hex');
const baseDN = 'DC=example,DC=test', serviceDN = `CN=Service,${baseDN}`, userDN = `CN=Test Worker,${baseDN}`;
const attributes = { objectGUID: octets, sAMAccountName: 'worker', displayName: 'Test Worker', userAccountControl: '512' };

const { BerWriter, BerReader, BindRequest, SearchRequest } = ldap;
function message(id, op, write) {
  const w = new BerWriter();
  w.startSequence(); w.writeInt(id); w.startSequence(op);
  write(w);
  w.endSequence(); w.endSequence();
  return w.buffer;
}
const result = (id, op, code) => message(id, op, w => { w.writeEnumeration(code); w.writeString(''); w.writeString(''); });
let server;
const sockets = new Set();
let appRequests = 0, mode = 'active';
try {
  ca('test-ca'); ca('untrusted-ca');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  fs.writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'test-ca.pem', '-CAkey', 'test-ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'ext.cnf', '-out', 'server.pem');
  server = tls.createServer({ key: read('server.key'), cert: read('server.pem') }, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0), serviceBound = false;
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const r = new BerReader(pending);
        if (pending.length < 2 + (r.buffer[1] & 128 ? r.buffer[1] & 127 : 0)) return;
        r.readSequence();
        const end = r.offset + r.length;
        if (pending.length < end) return;
        const id = r.readInt(), op = r.peek();
        pending = pending.subarray(end);
        if (op === 0x42) { socket.end(); return; }
        appRequests++;
        if (mode === 'timeout') continue;
        r.readSequence(op);
        if (op === 0x60) {
          const req = new BindRequest({ messageId: id });
          req.parse(r);
          serviceBound = req.dn === serviceDN && req.password === 'test-service-secret';
          const userBound = req.dn === `{${guid}}` && req.password === 'test-worker-secret';
          socket.write(result(id, 0x61, serviceBound || userBound ? 0 : 49));
        } else if (op === 0x63) {
          assert.equal(serviceBound, true);
          const req = new SearchRequest({ messageId: id });
          req.parse(r);
          assert.equal(req.baseDN, baseDN);
          const filter = req.filter.filters[2];
          const match = filter.attribute === 'objectguid' ? Buffer.from(filter.value).equals(octets)
            : filter.attribute === 'userprincipalname' && filter.value === 'worker@example.test';
          if (match && mode !== 'deleted') socket.write(message(id, 0x64, w => {
            w.writeString(userDN); w.startSequence();
            for (const [key, value] of Object.entries(attributes)) {
              w.startSequence(); w.writeString(key); w.startSequence(0x31);
              if (Buffer.isBuffer(value)) w.writeBuffer(value, 0x04);
              else w.writeString(key === 'userAccountControl' && mode === 'disabled' ? '514' : value);
              w.endSequence(); w.endSequence();
            }
            w.endSequence();
          }));
          socket.write(result(id, 0x65, 0));
        }
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, resolve); });
  const url = `ldaps://localhost:${server.address().port}`;
  const env = { AD_LDAPS_URL: url, AD_BASE_DN: baseDN, AD_BIND_DN: serviceDN, AD_BIND_PASSWORD: 'test-service-secret', AD_CA_FILE: path.join(dir, 'test-ca.pem'), AD_DIRECTORY_SCOPE: 'example.test' };
  const directory = await createLdapsDirectory(env, { timeoutMs: 500 });
  const credentials = { login: 'worker@example.test', password: 'test-worker-secret' };
  const identity = { id: guid, displayName: 'Test Worker', login: 'worker' };
  assert.deepEqual(await directory.verify(credentials), identity);
  assert.equal(await directory.verify({ ...credentials, password: 'wrong' }), null);
  assert.equal(await directory.verify({ ...credentials, login: '*)(objectClass=*)' }), null);
  assert.deepEqual(await directory.lookupById(guid), { ...identity, enabled: true });
  mode = 'disabled';
  assert.equal(await directory.verify(credentials), null);
  assert.deepEqual(await directory.lookupById(guid), { ...identity, enabled: false });
  mode = 'deleted';
  assert.equal(await directory.lookupById(guid), null);
  mode = 'timeout';
  await assert.rejects(directory.verify(credentials));
  mode = 'active';
  const before = appRequests;
  const wrongCA = await createLdapsDirectory({ ...env, AD_CA_FILE: path.join(dir, 'untrusted-ca.pem') });
  await assert.rejects(wrongCA.verify(credentials), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  const wrongName = await createLdapsDirectory({ ...env, AD_LDAPS_URL: url.replace('localhost', '127.0.0.1') });
  await assert.rejects(wrongName.verify(credentials), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal(appRequests, before, '憑證驗證失敗時不送出 LDAP 帳密');
  await assert.rejects(createLdapsDirectory({ ...env, AD_LDAPS_URL: url.replace('ldaps:', 'ldap:') }), /AD_LDAPS_URL/);
  console.log('LDAPS 測試通過：正確帳密、無效帳密、目錄狀態、逾時、錯誤 CA 和主機名稱');
  const { checkDirectoryBrowser } = await import('./directory-browser-check.mjs');
  await checkDirectoryBrowser(env, credentials, identity);
} finally {
  for (const socket of sockets) socket.destroy();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
}
