// Adapted from cyljacky02/aigile-oss (MIT, Copyright (c) 2026 alansid).
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { freePort, spawnLogged, untilStarted } from './browser-kit.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-directory-https-'));
const server = fileURLToPath(new URL('../server.js', import.meta.url));
const adapter = 'data:text/javascript,' + encodeURIComponent(`
  export async function createLdapsDirectory(env) {
    return { scope: 'test', allowInsecureHttp: env.AD_ALLOW_INSECURE_HTTP === 'true', verify: async () => null };
  }
`);
const loader = 'data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier.endsWith('/src/node/directory-ldaps.ts')) return { url: ${JSON.stringify(adapter)}, shortCircuit: true };
    return next(specifier, context);
  }
`);
const preload = 'data:text/javascript,' + encodeURIComponent(`
  import { register } from 'node:module';
  register(${JSON.stringify(loader)});
`);
const children = [];
async function start(mode, trust, allowHttp = 'false') {
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const child = spawnLogged(children, process.execPath, ['--import', preload, server], {
    PORT: String(port), HOST: '127.0.0.1', DATA_DIR: path.join(dir, mode),
    DATABASE_URL: '', TRUST_PROXY: trust, AD_ALLOW_INSECURE_HTTP: allowHttp,
    AIGILE_TEST_PROJECTS: '1',
  });
  await untilStarted(child, () => fetch(base + '/api/health').then(res => res.ok), 'Node 公司登入');
  return base;
}
function rejectBeforeBody(base, method, protocol) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + '/api/auth/' + method, { method: 'POST', headers: {
      'Content-Length': '100', Expect: '100-continue', 'X-Forwarded-Proto': protocol,
    } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try { resolve([res.statusCode, JSON.parse(text).error.code]); } catch (error) { reject(error); }
      });
    });
    req.on('continue', () => req.destroy(new Error('公司登入在拒絕 HTTP 前允許傳送內容')));
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('未收到 HTTPS 檢查回應')));
    req.flushHeaders();
  });
}
const signIn = (base, protocol) => fetch(base + '/api/auth/directory', { method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': protocol },
  body: JSON.stringify({ username: 'employee', password: 'fixture-password' }),
});

try {
  const direct = await start('direct', '0');
  for (const method of ['directory', 'invite', 'reauth', 'rescue']) {
    assert.deepEqual(await rejectBeforeBody(direct, method, 'http'), [403, 'HTTPS_REQUIRED']);
  }
  const proxy = await start('proxy', '1');
  assert.deepEqual(await rejectBeforeBody(proxy, 'directory', 'http'), [403, 'HTTPS_REQUIRED']);
  assert.equal((await (await signIn(proxy, 'https')).json()).error.code, 'LOGIN_FAILED');
  const internal = await start('internal', '0', 'true');
  assert.equal((await (await fetch(internal + '/api/health')).json()).directoryAllowHttp, true);
  assert.equal((await (await signIn(internal, 'http')).json()).error.code, 'LOGIN_FAILED');
  console.log('directory-https-test: TLS before request content, trusted proxy and explicit intranet opt-in passed');
} finally {
  await Promise.all(children.map(async child => {
    const exited = child.exitCode === null && once(child, 'exit');
    child.kill();
    if (exited) await exited;
  }));
  fs.rmSync(dir, { recursive: true, force: true });
}
