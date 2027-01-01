// 推播通知：加密解得開、只收認得的推播服務、只推給被要求回覆的人、裝置登出就不送
import './test-home.mjs'; // 不寫到真的家目錄
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { allowedEndpoint, b64url, encryptPayload, generateVapidKeys, importVapid, sendPush, unb64url } from '../src/messages/web-push.ts';
import { pushContent } from '../src/messages/push.ts';

const enc = new TextEncoder();
const concat = (...p) => Uint8Array.from(p.flatMap(x => [...x]));
const hkdf = async (salt, ikm, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
  await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));

// 扮瀏覽器：照 RFC 8291 解開
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
const auth = crypto.getRandomValues(new Uint8Array(16));
const body = await encryptPayload('輪到你了', b64url(uaPublic), b64url(auth));
const salt = body.slice(0, 16), idLen = body[20], serverPublic = body.slice(21, 21 + idLen);
const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH',
  public: await crypto.subtle.importKey('raw', serverPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, ua.privateKey, 256));
const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPublic, serverPublic), 32);
const aes = await crypto.subtle.importKey('raw', await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['decrypt']);
const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12) }, aes, body.slice(21 + idLen)));
assert.equal(plain.at(-1), 2);
assert.equal(new TextDecoder().decode(plain.slice(0, -1)), '輪到你了');

// VAPID 簽章驗得過
const keys = await generateVapidKeys();
const vapid = { publicKey: keys.publicKey, key: await importVapid(keys.publicKey, keys.privateKey), subject: 'mailto:a@example.com' };
let sent;
const status = await sendPush({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: b64url(uaPublic), auth: b64url(auth) }, { title: 't' }, vapid,
  async (url, init) => { sent = { url, init }; return new Response(null, { status: 201 }); });
assert.equal(status, 201);
const jwt = /t=([^,]+),/.exec(sent.init.headers.Authorization)[1], [head, claims, sig] = jwt.split('.');
const verifyKey = await crypto.subtle.importKey('raw', unb64url(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, unb64url(sig), enc.encode(`${head}.${claims}`)));
assert.equal(JSON.parse(new TextDecoder().decode(unb64url(claims))).aud, 'https://fcm.googleapis.com');

for (const ok of ['https://fcm.googleapis.com/x', 'https://web.push.apple.com/x', 'https://wns2-pn1p.notify.windows.com/x', 'https://updates.push.services.mozilla.com/x']) assert.ok(allowedEndpoint(ok), ok);
for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evil.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://fcm.googleapis.com:8443/x', 'https://u@fcm.googleapis.com/x', 'x']) assert.ok(!allowedEndpoint(bad), bad);

const base = { messageId: 'msg_1', authorName: '助手', projectName: '平台', projectPath: '/p/plat' };
assert.deepEqual(pushContent({ ...base, text: '[需確認] 要不要今晚發？', requestId: 'r1' }),
  { title: '要你回覆：平台', body: '助手：要不要今晚發？', url: '/p/plat/messages#msg-msg_1', tag: 'msg_1' });
const turn = pushContent({ ...base, text: '[通知] PLAT-12「設計確認」輪到你做', requestId: 'flowdoer_1' });
assert.equal(turn.title, '輪到你：PLAT-12');
assert.equal(turn.url, '/p/plat/messages#card/PLAT-12');
assert.equal(pushContent({ ...base, text: '[通知] PLAT-9 部署請你同意', requestId: 'flowv2_x' }).title, '要你同意：PLAT-9');

// 整條路：開通知 → 有人要你回覆就推 → 一般提到不推 → 失效的訂閱清掉 → 登出就不推
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-push-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const pushed = [];
let pushStatus = 201;
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000',
  vapidPublicKey: keys.publicKey, vapidPrivateKey: keys.privateKey,
  pushFetch: async url => { pushed.push(url); return new Response(null, { status: pushStatus }); } } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  await app.flushBackground();
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
const wang = (await call(null, '/api/join', 'POST', { name: '王小明', role: 'UX' })).body;
const W = wang.participant.participantId;
await call(boss.token, `/api/participants/${W}/projects`, 'PUT', { projects: ['預設專案'] });
const device = (await call(null, '/api/auth/code', 'POST', { code: wang.token })).body.token;
assert.ok(device, '換得到裝置登入');

const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/wang', keys: { p256dh: b64url(uaPublic), auth: b64url(auth) }, label: 'Chrome · Windows' };
assert.equal((await call(wang.token, '/api/push', 'POST', sub)).status, 400, '登入碼不能開通知，要裝置登入');
assert.equal((await call(device, '/api/push', 'POST', { ...sub, endpoint: 'https://127.0.0.1/x' })).status, 400);
assert.equal((await call(device, '/api/push', 'POST', sub)).status, 200);
const error = async (token, p, method, body) => { const r = await call(token, p, method, body); return [r.status, r.body.error?.code, r.body.error?.message]; };
for (const [body, message] of [[{}, '這個瀏覽器的推播服務不支援'], [{ ...sub, endpoint: 5 }, '這個瀏覽器的推播服務不支援'], [{ ...sub, endpoint: sub.endpoint + 'x'.repeat(1000) }, '這個瀏覽器的推播服務不支援'],
  [{ endpoint: sub.endpoint }, '推播訂閱資料不完整'], [{ ...sub, keys: { p256dh: 'x', auth: 'x' } }, '推播訂閱資料不完整']]) {
  assert.deepEqual(await error(device, '/api/push', 'POST', body), [400, 'INVALID_REQUEST', message]);
}
assert.deepEqual(await error(wang.token, '/api/push/test', 'POST'), [400, 'PUSH_NEEDS_DEVICE', '請重新登入這台裝置後再開通知']);
const other = (await call(null, '/api/auth/code', 'POST', { code: wang.token })).body.token;
assert.deepEqual(await error(other, '/api/push/test', 'POST'), [404, 'NOT_FOUND', '這台裝置還沒開通知']);
const elsewhere = (await call(other, '/api/push')).body.items;
assert.deepEqual([elsewhere.length, elsewhere[0].current, 'endpoint' in elsewhere[0]], [1, false, false], '別台裝置看不到推播網址');
let list = (await call(device, '/api/push')).body;
assert.equal(list.publicKey, keys.publicKey);
assert.equal(list.items.length, 1);
assert.equal(list.items[0].current, true);

let n = 0;
const post = body => call(boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: `push_${++n}`, ...body });
assert.ok((await post({ text: '[需確認] 今晚要發嗎？', recipientIds: [W], replyFrom: [W] })).status < 300);
assert.equal(pushed.length, 1, '要你回覆會推');
await post({ text: '[通知] 知會一下', recipientIds: [W], replyFrom: [] });
assert.equal(pushed.length, 1, '知會不推');

assert.equal((await call(device, '/api/push/test', 'POST')).status, 200);
assert.equal(pushed.length, 2);
pushStatus = 500;
assert.deepEqual(await error(device, '/api/push/test', 'POST'), [502, 'PUSH_FAILED', '推播服務沒有收下，請關掉通知再開一次']);
pushStatus = 201;
assert.equal(pushed.length, 3);

assert.equal((await call(boss.token, `/api/push/${list.items[0].id}`, 'DELETE')).status, 404, '不能移掉別人的裝置');

await call(device, '/api/auth/logout', 'POST');
await post({ text: '[需確認] 還在嗎？', recipientIds: [W], replyFrom: [W] });
assert.equal(pushed.length, 3, '登出的裝置不推');

const again = (await call(null, '/api/auth/code', 'POST', { code: wang.token })).body.token;
await call(again, '/api/push', 'POST', sub);
pushStatus = 410;
await post({ text: '[需確認] 訂閱失效', recipientIds: [W], replyFrom: [W] });
assert.equal((await call(again, '/api/push')).body.items.length, 0, '失效的訂閱清掉');

// 每人最多 10 台：再開就移掉最舊的
for (let i = 0; i < 11; i++) {
  const extra = (await call(null, '/api/auth/code', 'POST', { code: wang.token })).body.token;
  assert.equal((await call(extra, '/api/push', 'POST', { ...sub, endpoint: sub.endpoint + i, label: '  ' + '裝置'.repeat(40) })).status, 200);
}
const devices = (await call(again, '/api/push')).body.items;
assert.deepEqual([devices.length, devices[0].label.length], [10, 60]);

console.log('push-test ok');
process.exit(0);
