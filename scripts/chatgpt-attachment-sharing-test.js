// Attachment metadata through the ChatGPT MCP endpoint: while the attachments
// category is not shared, no file name, size, hash, download path or file count
// leaves Aigile in the summary, the panel, blocked-card tracking reads or
// wake-up payloads; the message note stays and a generic marker says an
// attachment was withheld. Once attachments are shared, messages carry them as before.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-attachment-sharing-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案';
const hook = { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/work', secret: 'whsec_' + randomBytes(32).toString('base64') };
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    posts.push(init.body);
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const WITHHELD = '[attachment withheld]';

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const ownerId = owner.participant.participantId;
  for (const who of [owner, dev]) await api(admin.token, `/api/participants/${who.participant.participantId}/projects`, 'PUT', { projects: [A] });
  const anchor = await api(owner.token, '/api/cards', 'POST', { project: A, requestId: 'anchor', title: 'Anchor' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A] });
  const agentId = agent.participantId;

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A, cardId: anchor.cardId,
    query: new URLSearchParams({ ...params, scope: 'cards.read events.subscribe', response_type: 'code', state: 'random',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const token = (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code: new URL(consent.redirect).searchParams.get('code'),
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  const rpc = async (method, p) => (await call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p })).body;
  const tool = async (name, args = {}) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent ?? JSON.parse(reply.result.content[0].text);
  };
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: hook })).result.id);

  // Member files with canary names: one posted on its own, two attached to a note on a blocked card.
  const canary = n => `CANARY-${n}-quarterly-salaries.txt`;
  const content = n => `canary attachment body ${n}`;
  const upload = async (n, query) => (await api(dev.token, `/api/files?project=${encodeURIComponent(A)}&name=${canary(n)}&declared=true${query}`,
    'POST', content(n), true));
  const solo = await upload(1, '&text=' + encodeURIComponent('Solo note'));
  const blocked = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'blocked', title: 'Payroll export',
    status: '受阻', blocker: 'Waiting for numbers', waitForId: ownerId });
  const pair = [(await upload(2, '&post=false')).file, (await upload(3, '&post=false')).file];
  await api(dev.token, '/api/messages', 'POST', { project: A, cardId: blocked.cardId, requestId: 'with-files',
    text: 'Numbers are in the files', fileIds: pair.map(f => f.fileId) });
  await app.flushBackground();
  await app.flushBackground();
  const files = [solo.file, ...pair];
  // Everything that identifies a specific file, including the per-message file count.
  const secrets = files.flatMap((f, i) => [canary(i + 1), f.fileId, createHash('sha256').update(content(i + 1)).digest('hex').slice(0, 12)])
    .concat(['/api/files/', '[文件]', '個檔案', 'SHA-256']);
  const leaks = value => {
    const text = JSON.stringify(value);
    return secrets.filter(s => text.includes(s));
  };

  const summary = await tool('aigile_project_summary');
  const panel = await tool('aigile_project_panel', { cardId: blocked.cardId });
  const tracked = await tool('aigile_blocked_cards');
  const wakes = posts.map(p => JSON.parse(p)).filter(p => p.type !== 'verification');
  assert.ok(wakes.length >= 1, 'the block woke the subscription');
  for (const [where, value] of [['summary', summary], ['panel', panel], ['tracking', tracked], ['event payload', wakes]]) {
    assert.deepEqual(leaks(value), [], `${where} leaks attachment metadata`);
  }
  const byText = list => list.map(m => m.text);
  for (const list of [summary.messages, panel.summary.messages]) {
    assert.ok(byText(list).some(t => t.startsWith('Solo note') && t.includes(WITHHELD)), JSON.stringify(list));
    assert.ok(byText(list).some(t => t.startsWith('Numbers are in the files') && t.includes(WITHHELD)), JSON.stringify(list));
  }
  const item = tracked.blocked.find(b => b.cardId === blocked.cardId);
  assert.ok(item.messages.some(m => m.text.startsWith('Numbers are in the files') && m.text.includes(WITHHELD)), JSON.stringify(item));
  console.log('Attachments not shared: summary, panel, tracking and wake-ups carry no file names, sizes, hashes, paths or counts');

  // Sharing attachments on both levels restores today's message text.
  const categories = ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents', 'attachments'];
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { enabled: true, services: ['chatgpt'], projects: 'all', categories });
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories });
  const shared = await tool('aigile_project_summary');
  for (const [i, f] of files.entries()) {
    assert.ok(shared.messages.some(m => m.text.includes(canary(i + 1)) && m.text.includes('/api/files/' + f.fileId)), canary(i + 1));
  }
  assert.ok(!JSON.stringify(shared).includes(WITHHELD));
  const sharedItem = (await tool('aigile_blocked_cards')).blocked.find(b => b.cardId === blocked.cardId);
  assert.ok(sharedItem.messages.some(m => m.text.includes(canary(2)) && m.text.includes(canary(3))));
  console.log('Attachments shared: messages carry attachment metadata as before');
  await app.flushBackground();
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
