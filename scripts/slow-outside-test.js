// 外部服務很慢時，其他人照樣能寫：推播、公司目錄；新站第一次啟動時同時來的請求；沒登入的請求不能塞住別人。
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { generateVapidKeys } from '../src/messages/web-push.ts';
import { contractKit } from './contract-kit.mjs';

const SLOW = 2500, SOON = 1200;
const vapid = await generateVapidKeys();
let lookups = 0;
const directory = { scope: 'corp', admission: 'invite', allowInsecureHttp: true, verify: async () => null, lookupByLogin: async () => null,
  lookupById: async id => { lookups++; await wait(id === 'slow' ? SLOW : 1); return { id, enabled: true, displayName: id }; } };
const kit = await contractKit('slow-outside', { directory, vapidPublicKey: vapid.publicKey, vapidPrivateKey: vapid.privateKey, pushFetch: async () => { await wait(SLOW); throw new Error('push service is down'); } });
const { db, call, ok, person } = kit;
const quick = async (what, who) => {
  const started = performance.now();
  await ok(who, '/api/me/prefs', 'PUT', { style: 'b' });
  const took = performance.now() - started;
  assert.ok(took < SOON, `${what}：另一個人的寫入等了 ${Math.round(took)} 毫秒`);
};
let refresh; // 失敗時也要等它做完才關資料庫，不然它會先因為資料表不見而當掉，蓋掉真正的錯誤
try {
  const admin = await kit.signIn(await person('Admin')), other = await person('Other');

  const { p256dh, auth } = await (async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const text = bytes => Buffer.from(bytes).toString('base64url');
    return { p256dh: text(await crypto.subtle.exportKey('raw', pair.publicKey)), auth: text(crypto.getRandomValues(new Uint8Array(16))) };
  })();
  await ok(admin, '/api/push', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh, auth } });
  const presses = [1, 2, 3].map(() => call(admin, '/api/push/test', 'POST', {}));
  await wait(100);
  await quick('推播服務連不上', other);
  await Promise.all(presses);

  for (const [id, who] of [['slow', admin.id], ['fast', other.id]]) {
    await db.run('INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at, checked_at) VALUES (?,?,?,?,?,?)', 'corp', id, who, id, Date.now(), 0);
  }
  refresh = kit.app.refreshDirectory();
  for (let i = 0; lookups < 2 && i < 100; i++) await wait(20); // 機器忙的時候，兩筆查詢會晚一點才開始
  assert.equal(lookups, 2);
  await quick('公司目錄有一個人查得慢', other);
  await refresh;

  // 沒登入、Token 不對的請求在排隊之前就擋掉
  const flood = Array.from({ length: 200 }, () => call({ token: 'wrong' }, '/api/messages', 'POST', {}));
  await quick('一堆沒登入的請求', other);
  assert.ok((await Promise.all(flood)).every(r => r.status === 401));
} finally { await refresh?.catch(() => {}); await kit.close(); }

// 新站的第一批請求同時到：預設管理員只建一次，沒有人卡住
const fresh = await contractKit('first-requests', { defaultAdmin: '1' });
try {
  const started = performance.now();
  const results = await Promise.all(Array.from({ length: 5 }, () => fresh.call(null, '/api/auth/password', 'POST', { username: 'admin', password: 'admin' })));
  assert.deepEqual(results.map(r => r.status), [200, 200, 200, 200, 200]);
  assert.ok(performance.now() - started < 10_000, '第一批請求互相等');
  assert.equal(Number((await fresh.db.get("SELECT COUNT(*) AS n FROM participants WHERE kind = 'human'")).n), 1);
} finally { await fresh.close(); }
console.log('slow-outside-test：外部服務慢、沒登入的請求、新站第一批請求都不會擋住寫入');
