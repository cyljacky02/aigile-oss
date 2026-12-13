// Cards withheld from ChatGPT while projects and messages are shared, through the
// ChatGPT MCP endpoint: every list or count that depends on cards is unknown
// (null) with a gap, never an empty "nothing to do"; and card titles and card
// text never leave inside message text either. What a message may carry is
// decided by who wrote its body, not by its wording: a body a human member typed
// leaves as written, while platform notices, review requests, forwarded
// summaries and suggestions, AI posts and rows without recorded authorship leave
// only as their tag, card numbers and one marker. Release provenance records the
// cards category for every message Aigile composed or that names a card.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { filterExternalSharing } from '../src/external-sharing.js';
import { traced } from '../src/release-provenance.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-cards-withheld-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const delivery = { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/work', secret: 'whsec_' + randomBytes(32).toString('base64') };
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture', teamCacheMs: '0',
  eventFetch: async (destination, init) => {
    posts.push(init.body);
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, rawBody) => {
  const res = await call(token, p, method, body, rawBody);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const WITHHELD = '[card withheld]';
const standard = ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents'];
// A composed message without cards: an optional tag, card numbers, the marker. Nothing else.
const MARKED = /^(\[[^\]\n]{1,6}\] )?([A-Z]{1,5}-\d+ )*\[card withheld\]$/;

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const bot = await api(null, '/api/join', 'POST', { name: 'Bot', role: 'PG' });
  const ownerId = owner.participant.participantId, devId = dev.participant.participantId;
  for (const who of [owner, dev, bot]) await api(admin.token, `/api/participants/${who.participant.participantId}/projects`, 'PUT', { projects: [A, B] });
  await db.run("UPDATE participants SET kind = 'ai', status = 'active', owner_id = ? WHERE id = ?", devId, bot.participant.participantId);
  // A project name that would end a 【…】 tag early.
  await api(admin.token, `/api/projects/${encodeURIComponent(A)}`, 'PATCH', { name: 'Alpha】Beta' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B] });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  // No test card, like a real ChatGPT connection: one with a test card stops serving while cards are withheld.
  const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A,
    query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 'random',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const token = (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code: new URL(consent.redirect).searchParams.get('code'),
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  const rpc = async (method, p) => (await call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p })).body;
  const tool = async (name, args = {}) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.ok(reply.result, `${name}: ${JSON.stringify(reply)}`);
    return reply.result.structuredContent ?? JSON.parse(reply.result.content[0].text);
  };
  const listed = async () => (await rpc('tools/list')).result.tools.map(t => t.name);
  // A monitor tool with nothing it may read is not offered at all; offered, it must not conclude "nothing found".
  const optional = async name => ((await listed()).includes(name) ? tool(name) : null);
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery })).result.id);

  // Canary card content, and every way it reaches the group.
  const canary = {
    blockedTitle: 'CANARY-T1-payroll-ledger', blocker: 'CANARY-B1-vendor-keys', next: 'CANARY-N1-next-step',
    decisionTitle: 'CANARY-T2-merger-choice', lateTitle: 'CANARY-T3-late-block', lateBlocker: 'CANARY-B3-late-reason',
    reviewNote: 'CANARY-R1-review-note', duplicate: 'CANARY-T5 duplicate login page',
    confirm: 'CANARY-Q1-confirm-reason', corner: 'CANARY-Q2-corner-quote', nested: 'CANARY-Q3-nested', newline: 'CANARY-Q4-newline-notice',
    legacy: 'CANARY-L1-legacy-row', fileOne: 'CANARY-F1-upload.txt', fileTwo: 'CANARY-F2-attached.txt',
  };
  const blocked = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'blocked', title: canary.blockedTitle,
    status: '進行中', ownerId: devId, next: canary.next });
  const blockedNow = await api(dev.token, `/api/cards/${blocked.cardId}`);
  await api(dev.token, `/api/cards/${blocked.cardId}`, 'PATCH', { status: '受阻', blocker: canary.blocker, waitForId: ownerId, version: blockedNow.version });
  const decision = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'decision', title: canary.decisionTitle,
    type: '決策', deciderId: ownerId, status: '待確認' });
  for (const project of [A, B]) {
    await api(dev.token, '/api/cards', 'POST', { project, requestId: 'dup-' + project, title: canary.duplicate, status: '進行中', ownerId: devId });
  }
  // A review request: "[交接] @Owner MAIN-1 請你審查：title …note".
  await api(dev.token, `/api/cards/${blocked.cardId}/review-request`, 'POST', { version: 'a'.repeat(40), note: canary.reviewNote, reviewerId: ownerId });
  // AI posts in shapes a wording rule misses.
  const k = blocked.cardId;
  for (const [requestId, text] of [['q1', `[需確認] ${k} 需要你決定：${canary.confirm}`], ['q2', `${k}『${canary.corner}』`],
    ['q3', `${k}「outer「q」${canary.nested}」`], ['q4', `進度如下\n[通知] ${k} ${canary.newline}`]]) {
    await api(bot.token, '/api/messages', 'POST', { project: A, requestId, text, cardId: k });
  }
  // A member's own words, linked to a card and quoting one.
  const free = await api(dev.token, '/api/messages', 'POST', { project: A, cardId: k, requestId: 'free', text: 'Vendor still silent, chasing today' });
  const humanQuote = `Please read ${k}「member typed this」 before Friday`;
  await api(dev.token, '/api/messages', 'POST', { project: A, requestId: 'quote', text: humanQuote });
  // Files with a member's caption: Aigile appends the file description after it, in both upload paths.
  const upload = (name, query) => api(dev.token, `/api/files?project=${encodeURIComponent(A)}&name=${name}&declared=true${query}`,
    'POST', 'canary file body', true);
  const posted = (await upload(canary.fileOne, '&text=' + encodeURIComponent('Caption one'))).message;
  const stored = (await upload(canary.fileTwo, '&post=false')).file;
  const attached = await api(dev.token, '/api/messages', 'POST', { project: A, requestId: 'attached', text: 'Caption two', fileIds: [stored.fileId] });
  const typedChars = async id => (await db.get('SELECT human_text FROM messages WHERE id = ?', id)).human_text;
  assert.equal(await typedChars(posted.messageId), 'Caption one'.length, 'only the caption of an upload is the member\'s');
  assert.equal(await typedChars(attached.messageId), 'Caption two'.length, 'only the note of a message with files is the member\'s');
  assert.equal(await typedChars(free.messageId), 'Vendor still silent, chasing today'.length);
  // A row from before authorship was recorded, by a human author.
  await db.run(`INSERT INTO messages (id, author_id, text, project, workspace_id, created_at) VALUES (?,?,?,?,?,?)`,
    'msg_legacy_1', devId, `${k} ${canary.legacy}`, A, 'default', new Date().toISOString());

  // The secretary forwards a cross-project summary and an improvement suggestion into the groups.
  const crossPreview = await tool('aigile_cross_project_share_preview', { projects: [A], targetProject: A });
  assert.ok(crossPreview.publishable, JSON.stringify(crossPreview));
  assert.ok(crossPreview.text.includes(canary.blockedTitle));
  const asked = await tool('aigile_cross_project_share_publish', { projects: [A], targetProject: A, previewId: crossPreview.previewId });
  await api(owner.token, `/api/secretary/approvals/${asked.approval.id}`, 'POST', { decision: 'approve', version: asked.approval.version });
  assert.equal((await tool('aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version })).state, 'completed');
  const found = await tool('aigile_improvement_suggestions');
  const duplicate = found.suggestions.find(s => s.monitor === 'duplicateWork');
  assert.ok(duplicate, JSON.stringify(found.suggestions));
  const improvePreview = await tool('aigile_improvement_share_preview', { suggestionId: duplicate.suggestionId, targetProject: B });
  assert.ok(improvePreview.publishable && improvePreview.text.includes(canary.duplicate), JSON.stringify(improvePreview));
  assert.equal((await tool('aigile_improvement_share_publish', { suggestionId: duplicate.suggestionId, targetProject: B,
    previewId: improvePreview.previewId, confirmed: true })).published, true);
  // A rule digest for the history the secretary reads back.
  const rule = { project: A, name: 'Digest', trigger: { type: 'schedule', days: 'daily', time: '09:00' }, timezone: 'UTC', action: 'summary', notify: ['agent'] };
  const preview = await api(owner.token, `${secretary}/rules/preview`, 'POST', rule);
  const saved = await api(owner.token, `${secretary}/rules`, 'POST', { ...rule, previewId: preview.previewId });
  await app.runRules({ now: Date.parse(saved.nextRuns[0].at) + 60_000 });
  await app.flushBackground();

  // The groups really carry the canaries, so their absence below is the filter's doing.
  const groupOf = async project => (await api(owner.token, `/api/messages?project=${encodeURIComponent(project)}&limit=100`)).items ?? [];
  const groups = [...await groupOf(A), ...await groupOf(B)];
  const groupText = JSON.stringify(groups);
  const inGroups = Object.entries(canary).filter(([name]) => !['next', 'lateTitle', 'lateBlocker'].includes(name)).map(([, s]) => s);
  for (const s of inGroups) assert.ok(groupText.includes(s), `the group carries ${s}`);
  assert.ok(groups.some(m => m.text.startsWith('[通知] 【Alpha】Beta】') && m.text.includes(canary.blockedTitle)), 'a platform notice names the title');
  assert.ok(groups.some(m => m.text.startsWith('[交接]') && m.text.includes('請你審查') && m.text.includes(canary.reviewNote)), 'a review request');
  assert.ok(groups.some(m => m.text.startsWith('跨專案進度摘要') && m.text.includes(canary.blocker)), 'a forwarded cross-project summary');
  assert.ok(groups.some(m => m.project === B && m.text.includes(canary.duplicate)), 'a forwarded improvement suggestion');

  // Cards off; projects, workflows, messages and attachments shared.
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { enabled: true, services: ['chatgpt'], projects: 'all', categories: [...standard, 'attachments'] });
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects', 'workflows', 'messages', 'attachments'] });
  const mark = posts.length;
  // A block while cards are withheld must not wake ChatGPT with its title or reason.
  const late = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'late', title: canary.lateTitle, status: '受阻',
    blocker: canary.lateBlocker, waitForId: ownerId });
  await app.flushBackground();

  const secrets = Object.values(canary);
  const leaks = value => secrets.filter(s => JSON.stringify(value).includes(s));
  const summary = await tool('aigile_project_summary');
  const summaryB = await tool('aigile_project_summary', { project: B });
  const panel = await tool('aigile_project_panel');
  const tracked = await tool('aigile_blocked_cards');
  const history = await tool('aigile_rule_runs');
  const cross = await tool('aigile_cross_project_summary');
  const anomalies = await optional('aigile_anomalies');
  const improvements = await optional('aigile_improvement_suggestions');
  const wakes = posts.slice(mark).map(p => JSON.parse(p)).filter(p => p.type !== 'verification');
  for (const [where, value] of [['summary', summary], ['summary B', summaryB], ['panel', panel], ['tracking', tracked], ['history', history],
    ['cross-project', cross], ['anomalies', anomalies], ['improvements', improvements], ['webhooks', wakes]]) {
    assert.deepEqual(leaks(value), [], `${where} leaks card content`);
  }
  console.log('Cards withheld: no title, blocker, next step, review note, forwarded summary or suggestion, AI post or legacy row text leaves');

  // Composed messages keep only tag, card numbers and the marker; a member's words stay as written.
  for (const list of [summary.messages, summaryB.messages, panel.summary.messages]) {
    for (const m of list) {
      if (['Vendor still silent, chasing today', humanQuote].includes(m.text) || m.text.startsWith('Caption ')) continue;
      assert.match(m.text, MARKED, `composed message ${m.messageId}: ${m.text}`);
      assert.ok(!m.truncated);
    }
  }
  const texts = summary.messages.map(m => m.text);
  assert.ok(texts.includes('Vendor still silent, chasing today'), 'free text stays as written');
  assert.ok(texts.includes(humanQuote), "a member's own quote stays as written (accepted residual)");
  assert.ok(summary.messages.find(m => m.messageId === free.messageId).cardIds.includes(k), 'card numbers stay');
  assert.ok(texts.includes(`[通知] ${k} ${WITHHELD}`), 'a platform card notice keeps its tag and card number');
  assert.ok(texts.includes(`[需確認] ${k} ${WITHHELD}`), 'an AI post keeps its tag and card number');
  assert.ok(texts.some(t => t.startsWith('[交接]') && t.endsWith(WITHHELD)), 'the review request keeps only its tag and numbers');
  assert.ok(texts.includes(WITHHELD) || texts.some(t => MARKED.test(t)), 'the legacy row is withheld');
  assert.ok(summaryB.messages.some(m => m.text === WITHHELD || MARKED.test(m.text)), 'the forwarded suggestion is withheld');
  // The caption stays; the file description Aigile appended is withheld even though attachments are shared.
  assert.ok(texts.includes(`Caption one\n${WITHHELD}`) && texts.includes(`Caption two\n${WITHHELD}`), JSON.stringify(texts));
  console.log('Cards withheld: composed messages carry only tag, card numbers and the marker, whatever their wording; member text stays');

  // Everything counted from cards is unknown, never an empty "nothing waiting".
  for (const s of [summary, panel.summary]) {
    assert.equal(s.complete, false);
    assert.ok(s.gaps.some(g => g.stream === 'cards' && g.reason === 'not_shared'));
    assert.equal(s.blockedCount, null);
    assert.equal(s.waitingOnOwner, null, 'waitingOnOwner is unknown, not an empty list');
    assert.equal(s.cards, null, 'the card list is unknown, not an empty list');
  }
  const section = cross.projects.find(p => p.project === A);
  assert.ok(section, JSON.stringify(cross));
  assert.equal(section.complete, false);
  assert.deepEqual([section.waitingOnOwner, section.blocked, section.cards], [null, null, null]);
  assert.deepEqual(section.counts, { read: null, total: null, open: null, blocked: null });
  if (anomalies) assert.notEqual(anomalies.conclusion, 'no_anomalies', JSON.stringify(anomalies));
  if (improvements) {
    assert.equal(improvements.conclusion, 'insufficient_evidence', JSON.stringify(improvements));
    assert.equal(improvements.suggestions, null);
  }
  assert.equal(tracked.complete, false);
  assert.ok(tracked.gaps.some(g => g.project === A && g.reason === 'cards_not_shared'), JSON.stringify(tracked));
  assert.deepEqual([tracked.blocked, tracked.resolved], [null, null]);
  const run = history.items.find(i => i.project === A);
  assert.ok(run && run.digest === null && run.gap === 'not_shared', JSON.stringify(history));
  console.log('Cards withheld: waiting, blocked, open, suggestion and tracking lists and counts are unknown with a gap');

  // Attachments withheld as well: the caption keeps the attachment marker it already has.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects', 'workflows', 'messages'] });
  const noFiles = (await tool('aigile_project_summary')).messages.map(m => m.text);
  assert.ok(noFiles.includes('Caption one\n[attachment withheld]') && noFiles.includes('Caption two\n[attachment withheld]'), JSON.stringify(noFiles));
  assert.deepEqual(leaks(noFiles), []);

  // Sharing cards again restores the composed messages and the waiting list.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard });
  const open = await tool('aigile_project_summary');
  assert.ok(open.messages.some(m => m.text.startsWith('[通知]') && m.text.includes(canary.blockedTitle)));
  assert.ok(open.messages.some(m => m.text.includes(canary.reviewNote)));
  assert.ok(!JSON.stringify(open).includes(WITHHELD));
  assert.ok([blocked, decision, late].every(c => open.waitingOnOwner.includes(c.cardId)), JSON.stringify(open.waitingOnOwner));
  const openCross = (await tool('aigile_cross_project_summary')).projects.find(p => p.project === A);
  assert.ok(Array.isArray(openCross.blocked) && openCross.blocked.length >= 1);
  const openTracked = await tool('aigile_blocked_cards');
  assert.ok(Array.isArray(openTracked.blocked) && openTracked.complete === true, JSON.stringify(openTracked));
  // Workflows withheld: an approval step could wait on the owner, so the waiting list is unknown too.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard.filter(c => c !== 'workflows') });
  const noFlows = await tool('aigile_project_summary');
  assert.ok(noFlows.gaps.some(g => g.stream === 'workflows' && g.reason === 'not_shared'));
  assert.equal(noFlows.waitingOnOwner, null);
  assert.equal(noFlows.blockedCount, 2);
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard });
  console.log('Cards shared: composed messages and the waiting list return; without workflows the waiting list is unknown');

  // Provenance, observed directly on the release decision rather than through a reply that
  // also reads the cards stream: a composed message, or one naming a card, needs cards.
  const byId = new Map(groups.map(m => [m.messageId, m]));
  const notice = groups.find(m => m.text.startsWith('[通知]') && m.project === A);
  const plainHuman = groups.find(m => m.text === humanQuote);
  const linkedHuman = byId.get(free.messageId);
  const identity = { agentId, ownerId, workspaceId: 'default', project: A, service: 'chatgpt', action: 'read' };
  const release = async (m, cardIds) => traced(identity, () => filterExternalSharing(db, identity,
    [{ categories: ['projects', 'messages'], value: { messageId: m.messageId, text: m.text, cardIds } }]));
  const cardsNeeded = out => out.sources.some(s => s.categories.has('cards'));
  const composedOut = await release(notice, []);
  assert.equal(composedOut.value[0].text, notice.text);
  assert.ok(cardsNeeded(composedOut), 'a composed message records the cards category');
  assert.ok(!cardsNeeded(await release(plainHuman, [])), "a member's own words that name no card do not need cards");
  assert.ok(cardsNeeded(await release(linkedHuman, [k])), 'a message naming a card records the cards category');
  const legacyOut = await release({ messageId: 'msg_legacy_1', text: `${k} ${canary.legacy}` }, []);
  assert.ok(cardsNeeded(legacyOut), 'a row without recorded authorship counts as composed');
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects', 'messages'] });
  const offOut = await release(notice, [k]);
  assert.equal(offOut.value[0].text, `[通知] ${k} ${WITHHELD}`);
  assert.ok(!cardsNeeded(offOut), 'withheld text no longer needs cards');
  console.log('Provenance: composed messages and messages naming a card record the cards category; member text naming none does not');
  await app.flushBackground();
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
