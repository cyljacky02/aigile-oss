// Cloudflare Workers 入口：/api/* 交給 core，其餘由靜態資源（public/）提供。
import { createApp } from './src/core.js';
import { dohGuard } from './src/cloud-ai.js'; // 雲端 AI：連線前查 DNS，指到內網或 metadata 就不連
import { guardedFetch, scheduledJobs } from './src/worker-jobs.js';
import { PAGE_HEADERS, pageHeaders } from './src/security-headers.js';
import { wrapD1 } from './src/db-d1.js';
import { hyperdriveDb, withPg } from './src/db-pg-hyperdrive.js'; // 有綁 HYPERDRIVE 才用 Postgres
import { dbStorage } from './src/storage-db.js';
import { r2Storage } from './src/storage-r2.js'; // 專案文件區
import { assetVersioner, assetResponse, hashedAssetResponse, isHashedAsset, ASSET_FILES } from './src/asset-versions.js'; // 長快取：靜態檔網址帶內容版本
import { claimActivationRequested, workspaceSelectionRequested } from './src/workspace-activation.js';
import docText from './docs/ai-integration.md';
import apiRefText from './docs/api-reference.md';
import flowsText from './docs/flows.md'; // 要登入才讀得到
import releases from './generated/releases.json'; // npm run deploy 會先產生
import scriptHashes from './generated/script-hashes.json'; // 同上，AI 下載腳本的 SHA-256

let handle;
const assetVersions = assetVersioner(); // 長快取：靜態檔內容版本（每個 isolate 讀一次 ETag）
const app = env => {
  if (handle) return handle;
  const db = env.HYPERDRIVE ? hyperdriveDb() : wrapD1(env.DB);
  handle = createApp({
    db,
    workspaceDeployment: { selection: workspaceSelectionRequested(env), refusal: claimActivationRequested(env) ? 'drain-unprovable-worker' : null },
    storage: dbStorage(db), // 訊息附件存資料庫，不需要 R2
    docStorage: env.DOCS ? r2Storage(env.DOCS) : null, // 專案文件區存 R2；還沒綁定 DOCS 就回 503，其他功能照常
    docText,
    apiRefText,
    flowsText,
    releases,
    scriptHashes,
    config: {
      roomCode: env.ROOM_CODE,
      appUrl: env.APP_URL,
      chatgptTestTools: env.AIGILE_CHATGPT_TEST_TOOLS, // 1＝列出 ChatGPT 測試卡號與測試事件（只給測試與真實平台驗收）
      openJoin: env.OPEN_JOIN,
      defaultAdmin: '1', // 新站自動建預設管理員
      adminPassword: env.ADMIN_PASSWORD,
      joinLimitPerHour: env.JOIN_LIMIT_PER_HOUR,
      turnstileSiteKey: env.TURNSTILE_SITE_KEY, turnstileSecret: env.TURNSTILE_SECRET, // 人機驗證：兩個都設才啟用
      turnstileAfterFails: env.TURNSTILE_AFTER_FAILS,
      aiTokenTtlHours: env.AI_TOKEN_TTL_HOURS,
      // 雲端 AI：Cloudflare 連不到內網，只接公網 https；主密鑰有設 AIGILE_MASTER_KEY 就用，沒有就自動產生存在 R2（DOCS）。
      // 想讓每一步各用一個請求（避開單一請求的 CPU 與時間限制），在 wrangler.toml 加一個指向自己的服務綁定 SELF
      hosted: true,
      masterKey: env.AIGILE_MASTER_KEY,
      cloudGuard: dohGuard({ hosted: true }),
      // External agent event callbacks (ChatGPT) go out through the same host check.
      eventFetch: guardedFetch(dohGuard({ hosted: true })),
      cloudKick: () => (env.SELF ? env.SELF.fetch(new Request('https://self/api/cloud-ai/kick', { method: 'POST' })).then(r => r.text()) : null),
      humanTokenTtlHours: env.HUMAN_TOKEN_TTL_HOURS,
      fileTtlHours: env.FILE_TTL_HOURS,
      fileMaxTotalMb: env.FILE_MAX_TOTAL_MB, // 附件存在資料庫：資料庫方案小的要調低
      docMaxTotalMb: env.DOC_MAX_TOTAL_MB,
      docMaxFileMb: env.DOC_MAX_FILE_MB,
      kbMaxTotalChars: env.KB_MAX_TOTAL_CHARS,
      kbMaxProjectChunks: env.KB_MAX_PROJECT_CHUNKS,
      staleMinutes: env.STALE_MINUTES,
      unansweredMinutes: env.UNANSWERED_MINUTES,
      tokenWarnHours: env.TOKEN_WARN_HOURS,
      cardStaleHours: env.CARD_STALE_HOURS,
      boardLimit: env.AIGILE_BOARD_LIMIT,
      vapidPublicKey: env.VAPID_PUBLIC_KEY, vapidPrivateKey: env.VAPID_PRIVATE_KEY, vapidSubject: env.VAPID_SUBJECT, // 推播通知：兩把金鑰都設才開
      supabaseUrl: env.SUPABASE_URL,
      supabaseKey: env.SUPABASE_KEY,
      supabaseTopic: env.SUPABASE_TOPIC,
      updateCheck: env.UPDATE_CHECK, // 管理頁查新版本；設 0 關掉
      feedbackRepo: env.FEEDBACK_REPO,
    },
  });
  return handle;
};

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 長快取：early.js 等幾個檔也經過 Worker，帶目前版本的才快取一年；其他 .js、.css 照原樣送（保留 304）。安全標頭照加
    if (ASSET_FILES.includes(url.pathname)) return assetResponse(env.ASSETS, request, await assetVersions(env.ASSETS, url.origin), PAGE_HEADERS);
    if (isHashedAsset(url.pathname)) return hashedAssetResponse(env.ASSETS, request, PAGE_HEADERS);
    if (/[.](js|css)$/.test(url.pathname)) { const r = await env.ASSETS.fetch(request), h = new Headers(r.headers); for (const [k, v] of Object.entries(PAGE_HEADERS)) h.set(k, v); return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h }); }
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/.well-known/oauth-') && url.pathname !== '/docs/ai-integration.md') {
      // 網頁頁面（沒有副檔名的網址，wrangler.toml 的 run_worker_first）：換上群組名與連結預覽；其他靜態檔照舊
      const req = new Request(request);
      req.headers.delete('if-none-match'); req.headers.delete('if-modified-since');
      const res = await env.ASSETS.fetch(req);
      if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
      const h = new Headers(res.headers);
      h.delete('content-length'); h.delete('etag'); h.set('cache-control', 'no-cache');
      for (const [k, v] of Object.entries(pageHeaders(url.pathname))) h.set(k, v);
      return new Response(await app(env).pageHtml(await res.text(), url.origin, await assetVersions(env.ASSETS, url.origin)), { status: res.status, headers: h });
    }
    return app(env)(request, url.origin, ctx); // 門鈴用這次請求自己的 waitUntil
  },
  // 排程：每 10 分鐘清除過期文件、Token 到期提醒等；長期管理規則另有每分鐘的排程
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduledJobs(app(env), event.cron));
  },
};

const inDb = (env, fn) => (env.HYPERDRIVE ? withPg(env, fn) : fn());

export default {
  fetch: (request, env, ctx) => inDb(env, () => worker.fetch(request, env, ctx)),
  scheduled: (event, env, ctx) => inDb(env, () => worker.scheduled(event, env, ctx)),
};
