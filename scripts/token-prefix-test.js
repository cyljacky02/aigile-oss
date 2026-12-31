// 隨機產生的登入碼和 AI Token 剛好以 dv_ 開頭時，不能被當成裝置登入而一發出來就不能用。
// 用法：node scripts/token-prefix-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('token-prefix');
const { ok, person } = kit;
const { getRandomValues } = crypto;
const unlucky = [0x76, 0xff, 0xc0]; // 編成 base64url 是 dv_A
/** 下一個 Token（32 個位元組）的隨機數剛好是 dv_ 開頭；work 做完要真的抽到過 */
async function withUnluckyToken(work) {
  let hit = false;
  crypto.getRandomValues = bytes => {
    getRandomValues.call(crypto, bytes);
    if (!hit && bytes.length === 32) { hit = true; bytes.set(unlucky); }
    return bytes;
  };
  try { return await work(); }
  finally { crypto.getRandomValues = getRandomValues; assert.ok(hit); }
}
try {
  assert.equal(Buffer.from(unlucky).toString('base64url').slice(0, 3), 'dv_');
  const boss = await withUnluckyToken(() => person('Boss', ['預設專案'])); // 人類登入碼
  await ok(boss, '/api/me?brief=1');
  const made = await withUnluckyToken(() => ok(boss, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: 'Bot', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }));
  await ok({ name: 'Bot', token: made.token }, '/api/me?brief=1');
  const { token } = await withUnluckyToken(() => ok(boss, `/api/my-ais/${made.participantId}/reissue`, 'POST'));
  await ok({ name: 'Bot', token }, '/api/me?brief=1');
  await kit.signIn(boss); // 裝置登入照舊用 dv_
  assert.ok(boss.token.startsWith('dv_')); await ok(boss, '/api/me?brief=1');
  console.log('token-prefix-test：全部通過');
} finally {
  await kit.close();
}
