// 測試：同時好幾個人讀 GET /api/team-status，同一則 [需確認] 只出現一次、回覆數不會翻倍
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { ROLES } from '../src/access/roles.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-race-'));
const rawDb = await openTestDb(path.join(dir, 'switch.db'));

// 讀最近的訊息時延遲 30 毫秒，讓幾個請求同時算
const db = {
  ...rawDb,
  query: async (config, values = []) => {
    const result = await rawDb.query(config, values);
    if (/from "messages" .* order by "messages"\."seq" desc limit/.test(config.text)) { delayed++; await new Promise(r => setTimeout(r, 30)); }
    return result;
  },
};
let delayed = 0;

const app = createApp({ db, docText: '', apiRefText: '', flowsText: '', config: { teamCacheMs: 0 } });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  const webReq = new Request(url.toString(), {
    method: req.method,
    headers: req.headers,
    body: ['GET', 'HEAD'].includes(req.method || 'GET') ? undefined : body,
  });
  const webRes = await app(webReq, `http://127.0.0.1:${port}`);
  res.statusCode = webRes.status;
  for (const [k, v] of webRes.headers.entries()) res.setHeader(k, v);
  res.end(Buffer.from(await webRes.arrayBuffer()));
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

async function api(p, method = 'GET', body, token) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}: ${JSON.stringify(j)}`);
  return j;
}

try {
  const boss = await api('/api/join', 'POST', { name: 'Lead', role: 'PO' });
  const projects = await api('/api/projects', 'GET', null, boss.token);
  const projId = projects.items[0].id;
  const pg = ROLES.find(r => r.key === 'PG');
  const devAi = await api('/api/my-ais', 'POST', {
    projects: [projId],
    roleKey: 'PG',
    role: pg.role,
    name: 'DevAI',
    duties: pg.duties,
    style: pg.style,
    autonomy: pg.autonomy,
    mustConfirm: pg.mustConfirm,
    handoff: pg.handoff,
  }, boss.token);

  const firstStatus = await api('/api/team-status', 'GET', null, boss.token);
  assert.equal(firstStatus.decisions.length, 0);

  // 2. 新增一則 [需確認] 後，同時打 5 次 /api/team-status
  const askRes = await api('/api/messages', 'POST', {
    requestId: 'race-ask-1',
    project: projId,
    text: '[需確認] 測試併發快取不重複',
    recipientIds: [boss.participant.participantId],
    replyFrom: [boss.participant.participantId],
  }, devAi.token);
  const askId = askRes.message?.messageId || askRes.messageId;

  const burst1 = await Promise.all(
    Array.from({ length: 5 }, () => api('/api/team-status', 'GET', null, boss.token)),
  );
  for (const s of burst1) {
    const matches = s.decisions.filter(d => d.messageId === askId);
    assert.equal(matches.length, 1, '併發請求後同一則 [需確認] 只能出現 1 次');
    assert.equal(matches[0].replyCount, 0);
  }

  // 3. AI 補充回覆該則 [需確認] 後，再次同時打 5 次 /api/team-status（replyCount 不能翻倍）
  await api('/api/messages', 'POST', {
    requestId: 'race-reply-1',
    project: projId,
    text: '[進度] 補充背景說明',
    replyToMessageId: askId,
  }, devAi.token);

  const burst2 = await Promise.all(
    Array.from({ length: 5 }, () => api('/api/team-status', 'GET', null, boss.token)),
  );
  for (const s of burst2) {
    const matches = s.decisions.filter(d => d.messageId === askId);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].replyCount, 1, '併發請求後 replyCount 必須為 1，不能翻倍');
  }

  assert.ok(delayed > 5, '有延遲到讀訊息的查詢');
  console.log('team-status-race-test: all checks passed');
} finally {
  server.close();
  try { rawDb.close?.(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
