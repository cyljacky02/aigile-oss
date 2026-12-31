// 內容超過上限的請求要馬上回 413，不能一直不回應、也不能擋住別人寫入。分段傳送的請求沒有先說長度，要邊讀邊算。
// 用法：node scripts/request-body-limit-test.js
import assert from 'node:assert/strict';
import http from 'node:http';
import { startKit } from './browser-kit.js';

const kit = await startKit('body-limit');
try {
  const { token } = (await kit.call(null, '/api/join', 'POST', { name: 'Boss' })).body, { hostname, port } = new URL(kit.BASE), LIMIT_MS = 10_000;
  /** chunked：不先說長度 */
  const send = (path, body, chunked) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${path}：${LIMIT_MS} 毫秒沒有回應`)), LIMIT_MS), text = JSON.stringify(body);
    const request = http.request({ hostname, port, path, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(text) }) } }, response => { response.resume().on('end', () => { clearTimeout(timer); resolve(response.statusCode); }); });
    request.on('error', reject);
    for (let i = 0; i < text.length; i += 16_384) request.write(text.slice(i, i + 16_384));
    request.end();
  });
  const big = { project: '預設專案', title: 'x'.repeat(400_000), text: 'x', requestId: 'big' };
  for (const path of ['/api/cards', '/api/messages', '/api/cards/batch-parent']) for (const chunked of [true, false]) assert.equal(await send(path, big, chunked), 413, `${path} ${chunked ? '分段' : '有長度'}`);
  assert.equal(await send('/api/cards', { project: '預設專案', title: 'small', requestId: 'small' }, true), 201, '沒超過的分段請求照常');
  const [refused, other] = await Promise.all([send('/api/cards', big, true), send('/api/cards', { project: '預設專案', title: 'other', requestId: 'other' }, false)]);
  assert.deepEqual([refused, other], [413, 201], '同時寫入的人不受影響');
  console.log('request-body-limit-test：全部通過');
} finally { await kit.stop(); }
