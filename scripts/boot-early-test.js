// 開頁加速
// 1. 長快取：tour.js、style.css、early.js、i18n.js 網址帶內容版本（?v=）；?v= 等於目前版本才快取一年，沒帶或舊版本的每次都問（沒變回 304）
// 2. 建置出來帶雜湊的檔快取一年；舊分頁要已經不在的檔名時回 404，不能把網頁當成程式快取
// 3. early.js（在 <head>）在 React 入口下載時先發開頁請求（me、專案、成員、團隊、訊息視窗）；React 接手用，不重發
// 4. 不先等 /api/me：AI 的 Token 照樣擋在登入頁；網址帶登入碼時不先發
// 5. 再開一次：靜態檔直接用瀏覽器快取
// 需要 Chrome 或 Edge；找不到就略過畫面部分。用法：node scripts/boot-early-test.js
import assert from 'node:assert/strict';
import { LONG_CACHE } from '../src/asset-versions.js';
import { startKit, findBrowser, until } from './browser-kit.js';

const ASSET_FILES = ['/tour.js', '/style.css', '/early.js', '/i18n/i18n.js'];
const kit = await startKit('boot-early');
try {
  const liu = (await kit.call(null, '/api/join', 'POST', { name: '林小安', role: 'PO' })).body;
  // 1. 網頁網址帶版本；快取標頭
  const html = await (await fetch(kit.BASE + '/')).text();
  const vers = Object.fromEntries(ASSET_FILES.map(f => [f, (html.match(new RegExp(`"${f.replace('.', '\\.')}\\?v=([\\w-]{4,64})"`)) || [])[1]]));
  for (const f of ASSET_FILES) assert.ok(vers[f], `${f} 帶版本：${html.match(new RegExp(`"${f.replace('.', '\\.')}[^"]*"`))?.[0]}`);
  for (const f of ASSET_FILES) {
    assert.equal((await fetch(`${kit.BASE}${f}?v=${vers[f]}`)).headers.get('cache-control'), LONG_CACHE, f);
    assert.equal((await fetch(kit.BASE + f)).headers.get('cache-control'), 'no-cache', `${f} 沒帶版本每次都問`);
    assert.equal((await fetch(`${kit.BASE}${f}?v=old999`)).headers.get('cache-control'), 'no-cache', `${f} 舊版本每次都問`);
    // 條件請求：目前版本的 304 也要帶一年（304 的標頭會更新瀏覽器存著的那份，回 no-cache 會把長快取改掉）
    const etag = (await fetch(kit.BASE + f)).headers.get('etag');
    for (const [v, cache] of [[vers[f], LONG_CACHE], ['old999', 'no-cache']]) {
      const r = await fetch(`${kit.BASE}${f}?v=${v}`, { headers: { 'If-None-Match': etag } });
      assert.deepEqual([r.status, r.headers.get('cache-control'), r.headers.get('etag')], [304, cache, etag], `${f} 的 304（v=${v}）`);
    }
  }
  const nosniff = r => assert.equal(r.headers.get('x-content-type-options'), 'nosniff', '安全標頭照加');
  nosniff(await fetch(`${kit.BASE}/early.js?v=${vers['/early.js']}`));
  // 2. 帶雜湊的檔
  const built = await fetch(kit.BASE + html.match(/\/assets\/index-[\w-]{8}\.js/)[0]);
  assert.deepEqual([built.status, built.headers.get('cache-control')], [200, LONG_CACHE], '建置出來的檔快取一年');
  nosniff(built);
  const gone = await fetch(kit.BASE + '/assets/index-DOu-Ei_j.js');
  assert.equal(gone.status, 404, '不在的檔名回 404，不是網頁');
  assert.notEqual(gone.headers.get('cache-control'), LONG_CACHE, '404 不快取一年');
  assert.equal((await fetch(kit.BASE + '/')).headers.get('cache-control'), 'no-cache', '網頁本身不快取');

  if (!findBrowser()) { console.log('boot-early-test：伺服器部分通過；畫面略過（找不到 Chrome／Edge）'); process.exit(0); }
  const { js, login, cdp } = await kit.browser(1280, 900);
  const apiCount = () => js(`(() => { const n = {}; for (const e of performance.getEntriesByType('resource')) { const u = new URL(e.name); if (u.pathname.startsWith('/api/')) { const k = u.pathname + u.search; n[k] = (n[k] || 0) + 1; } } return n; })()`);
  const early = ['/api/me', '/api/projects', '/api/participants', '/api/team-status'];
  // 3. 網路慢一點時，開頁請求要在 React 入口下載完之前就發出、而且每支只發一次
  await login(liu.token, '/');
  await cdp('Network.enable');
  await cdp('Network.emulateNetworkConditions', { offline: false, latency: 60, downloadThroughput: 2_000_000, uploadThroughput: 2_000_000 });
  await cdp('Network.clearBrowserCache');
  await cdp('Page.reload');
  await new Promise(r => setTimeout(r, 300));
  await until(() => js("!!document.querySelector('#root > :not(.boot)')"), 30000, '慢網路開頁');
  const initial = [...early, '/api/messages?limit=300&span=12&min=20', '/api/cards?status=open&order=board&limit=200&offset=0&counts=1'];
  const n = await until(async () => { const counts = await apiCount(); return initial.every(p => counts[p]) ? counts : null; }, 20000, '開頁請求完成');
  for (const p of initial) assert.equal(n[p], 1, `${p} 開頁只發一次：${JSON.stringify(n)}`);
  const t = await js(`(() => { const r = performance.getEntriesByType('resource'), srcs = [...document.querySelectorAll('script[type=module][src]')].map(s => new URL(s.src).pathname), app = r.filter(e => srcs.includes(new URL(e.name).pathname)), me = r.find(e => new URL(e.name).pathname === '/api/me'); return { appEnd: app.length ? Math.max(...app.map(e => e.responseEnd)) : undefined, me: me?.startTime }; })()`); // React 入口＝網頁裡的 module script（建置可能分成幾個檔，看最後一個下載完的）
  assert.ok(t.me < t.appEnd, `/api/me 在 React 入口下載完之前就發出：${JSON.stringify(t)}`);
  // 5. 再開一次：三個靜態檔用快取
  await cdp('Page.reload');
  await new Promise(r => setTimeout(r, 300));
  await until(() => js("!!document.querySelector('#root > :not(.boot)')"), 30000, '再開一次');
  const cached = await js(`performance.getEntriesByType('resource').filter(e => ${JSON.stringify(ASSET_FILES)}.includes(new URL(e.name).pathname)).map(e => [new URL(e.name).pathname, e.transferSize])`);
  assert.equal(cached.length, ASSET_FILES.length, JSON.stringify(cached));
  assert.ok(cached.every(([, size]) => size === 0), `再開一次靜態檔都用快取（沒有重新下載）：${JSON.stringify(cached)}`);
  await cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // 4. AI 的 Token：照樣擋在登入頁
  const ai = await kit.call(liu.token, '/api/my-ais', 'POST', { name: '測試AI', projects: [(await kit.call(liu.token, '/api/projects')).body.items[0].id], roleKey: 'PG', role: 'PG', duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' });
  const aiTok = await kit.aiToken(ai.body.participantId);
  await js(`localStorage.setItem('aigile-switch-token', ${JSON.stringify(aiTok)}); location.reload(); true`);
  await until(() => js("document.body.innerText.includes('這是 AI 的 Token')"), 20000, 'AI Token 擋在登入頁');
  assert.match(await js("document.body.innerText"), /這是 AI 的 Token/);
  assert.equal(await js("localStorage.getItem('aigile-switch-token')"), null, 'AI Token 從這台裝置清掉');
  // 網址帶登入碼：不先發（Token 還沒存進這台裝置），照舊登入
  await js(`location.href = '/?login=' + encodeURIComponent(${JSON.stringify(liu.token)}); true`);
  await until(() => js("!!document.querySelector('#root > :not(.boot)') && !!localStorage.getItem('aigile-switch-token')"), 20000, '登入碼網址登入');
  assert.equal(await js('!!window.__aigileEarly'), false, '網址帶登入碼時不先發');
  console.log('boot-early-test：全部通過');
} catch (e) {
  console.error('boot-early-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  await kit.stop();
}
