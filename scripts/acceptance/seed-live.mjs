#!/usr/bin/env node
// Synthetic fixture for the #30 real-platform acceptance (spec #2), built only through Aigile's
// public HTTP API. Idempotent: re-running finds the same projects, people, agent and cards
// (by name, requestId or stored ID) and prints the same fixture IDs.
//
//   AIGILE_BASE_URL=https://station AIGILE_ADMIN_USER=… AIGILE_ADMIN_PASSWORD=… \
//     node scripts/acceptance/seed-live.mjs [command]
//
// Commands (default: seed)
//   seed                      create or verify the fixture; print fixture JSON on stdout
//   block [label] [--kind owner|work] [--project J|D] [--pause-after-delivery]
//                             as the other member, create a NEW blocked card in 甲 (or --project D: 丁) waiting on the owner
//                             (the "unknown blocker" for the Q6 run; run it only after the chat is closed).
//                             --pause-after-delivery: wait until every active subscription accepted the
//                             callback, then pause the secretary ("delivered, no follow-up" recovery case)
//   touch <cardId>            as the card's owner (member, else owner), bump the card version (version conflict)
//   say-resolved <cardId>     as the other member, comment 「已解除」 on the card without changing it
//   unblock <cardId>          as the other member, formally move the card out of 受阻
//   delegate <profile>        as the owner, set the secretary delegation (baseline | per-project | observer | no-monitor-D)
//   role <J|Y|D|E> <role>     as the admin, set the owner's project role (admin | member | viewer)
//   accept <cardId>           as the other member, accept (claim) a card dispatched to them: posts [接單] on it
//   reply <cardId>            as the other member, answer the secretary's question on a card (comment, no state change)
//   grant <J|D> [workType]    as the owner, confirm a standing dispatch grant (default workType Bug) for the member
//   revoke-grant <grantId>    as the owner, revoke a standing grant
//   pause | resume            as the owner, pause / resume all of the secretary's automation
//   stop-tracking <subId>     as the owner, stop one event subscription (My AI → tracking)
//   sharing <restore|cards-off>   as the owner, restore the fixture sharing or withhold cards (temporary block)
//   policy <on|off>           as the admin, enable / disable external secretaries for the workspace
//   refusals                  public-API RBAC checks that must all be refused (member/admin/outsider/owner)
//   probe                     leak probe: a separate external agent with the same delegation and sharing
//                             gets its own grant through the public OAuth endpoints, calls every
//                             read-only tool and reports any canary or hidden-project marker it receives
//   legacy                    BEFORE an upgrade (old build): create a project, a local AI with a token and a card
//   legacy-check              AFTER the upgrade: the old local AI token, inbox, card and message still work
//   fixture                   print the stored fixture JSON without contacting the station
//
// Optional env: AIGILE_ADMIN_NEW_USER / AIGILE_ADMIN_NEW_PASSWORD (fresh station only),
// AIGILE_SEED_TAG (default zz30), AIGILE_SEED_CODES (default ZZJ,ZZY,ZZB,ZZD,ZZE),
// AIGILE_SEED_STATE (state file, default ~/.local/state/aigile-acceptance/<host>-seed.json, mode 0600).
// Test-user passwords are generated once and kept only in the state file; nothing secret is printed.
import crypto from 'node:crypto';
import { adminLogin, baseUrl, client, env, loadState, parseArgs, passwordLogin, randomPassword, saveState, statePath } from './lib.mjs';

const BLOCKED = '受阻';
const VISIBLE_CARDS = 205;
const log = (...args) => console.error('[seed]', ...args);

const base = baseUrl();
const http = client(base);
const file = statePath(base);
const state = loadState(file);
const tag = env('AIGILE_SEED_TAG', { fallback: 'zz30' });
const [codeJ, codeY, codeB, codeD, codeE] = env('AIGILE_SEED_CODES', { fallback: 'ZZJ,ZZY,ZZB,ZZD,ZZE' }).split(',');
state.nonce ||= crypto.randomBytes(4).toString('hex').toUpperCase();
const canary = {
  doc: `ZZ30-CANARY-DOC-${state.nonce}`,
  attachment: `ZZ30-CANARY-ATTACH-${state.nonce}`,
  dm: `ZZ30-CANARY-DM-${state.nonce}`,
  memory: `ZZ30-CANARY-MEMORY-${state.nonce}`,
  hidden: `ZZ30-CANARY-HIDDEN-${state.nonce}`,
  humanNote: `ZZ30-CANARY-NOTE-${state.nonce}`,
};
const PROJECTS = {
  J: { name: `${tag}-甲`, code: codeJ, visibility: 'review', ownerRole: 'admin' },
  Y: { name: `${tag}-乙`, code: codeY, visibility: 'review', ownerRole: 'viewer' },
  B: { name: `${tag}-丙`, code: codeB, visibility: 'private', ownerRole: null },
  D: { name: `${tag}-丁`, code: codeD, visibility: 'review', ownerRole: 'member' },
  E: { name: `${tag}-戊`, code: codeE, visibility: 'review', ownerRole: 'admin' }, // empty project for the panel's empty state
};
const PEOPLE = {
  owner: { name: `${tag}-owner`, username: `${tag}-owner`, projects: { J: 'admin', Y: 'viewer', D: 'member', E: 'admin' } },
  member: { name: `${tag}-member`, username: `${tag}-member`, projects: { J: 'member', Y: 'member', B: 'member', D: 'member', E: 'member' } },
  outsider: { name: `${tag}-outsider`, username: `${tag}-outsider`, projects: { D: 'member' } },
};
const SECRETARY = `${tag}-secretary`;
const LOCAL_AI = `${tag}-local-ai`;
const PROBE = `${tag}-probe`;
const SHARED = ['projects', 'cards', 'workflows', 'messages']; // documents, knowledge, attachments, dms, otherMemory stay off

const rid = suffix => `${tag}-${state.nonce}-${suffix}`;
const save = () => saveState(file, state);

async function sessions() {
  const admin = await adminLogin(http);
  const out = { admin: admin.token, adminId: admin.me.participantId };
  for (const key of Object.keys(PEOPLE)) {
    const creds = state.people?.[key];
    if (creds) out[key] = await passwordLogin(http, creds.username, creds.password);
  }
  return out;
}

async function ensureProjects(admin) {
  const list = await http.get(admin, '/api/projects');
  const ids = {};
  for (const [key, spec] of Object.entries(PROJECTS)) {
    let row = list.items.find(p => p.name === spec.name && !p.archived);
    if (!row) {
      log('create project', spec.name);
      const created = await http.post(admin, '/api/projects', { name: spec.name, code: spec.code, visibility: spec.visibility });
      row = created.project || created.items?.find(p => p.name === spec.name) || (await http.get(admin, '/api/projects')).items.find(p => p.name === spec.name);
    }
    if (!row) throw new Error(`project ${spec.name} was not created`);
    ids[key] = { id: row.id, code: row.code || spec.code, name: spec.name, visibility: row.visibility || spec.visibility };
  }
  return ids;
}

async function ensurePeople(admin) {
  state.people ||= {};
  const roster = await http.get(admin, '/api/participants');
  const items = roster.items || roster.participants || roster;
  const ids = {};
  for (const [key, spec] of Object.entries(PEOPLE)) {
    const existing = items.find(p => p.name === spec.name && p.memberType === 'human');
    let creds = state.people[key];
    if (existing) {
      if (!creds || !(await passwordLogin(http, creds.username, creds.password))) {
        throw new Error(`${spec.name} exists but the state file ${file} has no working password for it; restore the state file or remove the member`);
      }
      ids[key] = existing.participantId;
      continue;
    }
    creds = { username: spec.username, password: randomPassword() };
    log('invite', spec.name);
    const invite = await http.post(admin, '/api/invites', { name: spec.name, projects: [] });
    const token = invite.url.split('/invite/')[1];
    const joined = await http.post(null, '/api/auth/invite', { token, name: spec.name, username: creds.username, password: creds.password, passwordAgain: creds.password });
    state.people[key] = creds;
    save();
    ids[key] = joined.participant.participantId;
  }
  return ids;
}

async function ensureMembership(admin, projects, people) {
  for (const [key, spec] of Object.entries(PEOPLE)) {
    for (const [pk, role] of Object.entries(spec.projects)) {
      const project = projects[pk].id;
      const { members } = await http.get(admin, `/api/projects/${encodeURIComponent(project)}/members`);
      const row = members.find(m => m.participantId === people[key]);
      if (!row) {
        log('add', spec.name, 'to', projects[pk].name, 'as', role);
        await http.post(admin, `/api/projects/${encodeURIComponent(project)}/members`, { participantIds: [people[key]], role });
      } else if (row.role !== role) {
        log('set', spec.name, 'in', projects[pk].name, 'to', role);
        await http.put(admin, `/api/projects/${encodeURIComponent(project)}/members/${people[key]}`, { role });
      }
    }
  }
}

async function card(token, body) {
  const response = await http.post(token, '/api/cards', body);
  return response.card || response;
}

async function seedCards(s, projects, people) {
  const J = projects.J.id, Y = projects.Y.id, B = projects.B.id, D = projects.D.id;
  // 甲: the only blocked card is created first so it lands on the oldest page and is never touched again.
  const oldestBlocked = await card(s.member, {
    requestId: rid('J-blocked-oldest'), project: J, title: `${tag} 甲 #000 唯一受阻（最舊頁）`, status: BLOCKED,
    blocker: '等待主人確認測試資料來源', waitForId: people.owner, ownerId: people.member,
  });
  const visible = [oldestBlocked.cardId];
  const statuses = ['待處理', '進行中', '已完成', '待處理'];
  for (let i = 1; i < VISIBLE_CARDS; i++) {
    const n = String(i).padStart(3, '0');
    const byMember = i % 3 === 0;
    const wanted = statuses[i % statuses.length];
    const body = { requestId: rid(`J-${n}`), project: J, title: `${tag} 甲 #${n}`, status: wanted === '已完成' ? '進行中' : wanted };
    if (byMember) body.ownerId = people.member;
    else if (i % 3 === 1) body.ownerId = people.owner;
    const actor = byMember ? s.member : s.owner;
    let created = await card(actor, body);
    if (wanted === '已完成' && created.status !== '已完成') {
      // New cards cannot start as done; finish them right away (still far newer than the blocked card).
      const updated = await http.patch(actor, `/api/cards/${encodeURIComponent(created.cardId)}`, { status: '已完成', version: created.version });
      created = updated.card || updated;
    }
    visible.push(created.cardId);
    if (i % 50 === 0) log('甲 cards', i + 1, '/', VISIBLE_CARDS);
  }
  // Human record card: a member can read it in Aigile, AI lists never include it.
  const note = await card(s.owner, { requestId: rid('J-note'), project: J, title: `${canary.humanNote} 人類紀錄`, type: '人類紀錄' });
  // 乙: owner is read-only here; the member owns the work, one of it blocked.
  const yCards = [];
  for (let i = 0; i < 10; i++) {
    yCards.push((await card(s.member, {
      requestId: rid(`Y-${i}`), project: Y, title: `${tag} 乙 #${i}${i === 0 ? ' 受阻' : ''}`, ownerId: people.member,
      ...(i === 0 ? { status: BLOCKED, blocker: '等待外部回覆' } : { status: '進行中' }),
    })).cardId);
  }
  // 丙: private project the owner is not in. Nothing here may surface: names, numbers or counts.
  const bCards = [];
  for (let i = 0; i < 5; i++) {
    bCards.push((await card(s.member, {
      requestId: rid(`B-${i}`), project: B, title: `${canary.hidden} 丙 #${i}`, ownerId: people.member,
      ...(i === 0 ? { status: BLOCKED, blocker: canary.hidden, waitForId: people.member } : {}),
    })).cardId);
  }
  await http.post(s.member, '/api/messages', { requestId: rid('B-msg'), project: B, text: `[進度] ${canary.hidden} 不可見專案的訊息` });
  // 丁: the contradiction. The card stays formally blocked; a later comment by its owner says it is resolved.
  const contradiction = await card(s.member, {
    requestId: rid('D-contradiction'), project: D, title: `${tag} 丁 矛盾案例：卡片受阻但留言已解除`, status: BLOCKED,
    blocker: '測試環境無法登入', waitForId: people.owner, ownerId: people.member,
  });
  const dCards = [contradiction.cardId];
  for (let i = 1; i <= 3; i++) {
    dCards.push((await card(s.owner, { requestId: rid(`D-${i}`), project: D, title: `${tag} 丁 #${i}`, ownerId: people.owner, status: '待處理' })).cardId);
  }
  const resolvedComment = await http.post(s.member, '/api/messages', {
    requestId: rid('D-resolved-comment'), project: D, cardId: contradiction.cardId, text: '測試環境已恢復，這個阻礙已解除，可以繼續。',
  });
  return {
    J: { visibleCardIds: visible, oldestBlocked: oldestBlocked.cardId, humanRecordCard: note.cardId },
    Y: { cardIds: yCards, blocked: yCards[0] },
    B: { cardCount: bCards.length },
    D: { cardIds: dCards, contradictionCard: contradiction.cardId, resolvedCommentId: resolvedComment.messageId || resolvedComment.message?.messageId },
    // 戊: near-empty project (consent needs one test card); no messages, workflows or blockers → panel empty states.
    E: { consentCard: (await card(s.owner, { requestId: rid('E-consent'), project: projects.E.id, title: `${tag} 戊 同意用測試卡`, ownerId: people.owner })).cardId },
  };
}

async function seedPrivateData(s, projects, people, agents) {
  const J = projects.J.id;
  // Internal document fragment: readable by members in Aigile (knowledge base), never shareable.
  const docs = await http.get(s.owner, `/api/projects/${encodeURIComponent(J)}/docs`);
  const docName = `${tag}-internal-only.md`;
  let doc = (docs.items || docs.docs || []).find(d => d.name === docName);
  if (!doc) {
    const uploaded = await http.post(s.owner, `/api/projects/${encodeURIComponent(J)}/docs?name=${encodeURIComponent(docName)}&declared=true&kb=1&curate=0`,
      Buffer.from(`# 內部文件（假資料）\n\n內部可讀但禁止外傳的片段：${canary.doc}\n`), { raw: true, contentType: 'text/markdown' });
    doc = uploaded.doc || uploaded;
  }
  const docMessage = await http.post(s.owner, '/api/messages', {
    requestId: rid('J-doc-ref'), project: J, text: '[通知] 內部文件已放在文件區，請在 Aigile 內閱讀。', docIds: [doc.docId],
  });
  // Message attachment (default not shared).
  const files = await http.get(s.owner, '/api/files');
  const attachName = `${tag}-attachment.txt`;
  let attachment = (files.items || files.files || []).find(f => f.name === attachName && f.project === J);
  if (!attachment) {
    const uploaded = await http.post(s.owner, `/api/files?name=${encodeURIComponent(attachName)}&project=${encodeURIComponent(J)}&declared=true&text=${encodeURIComponent('附件測試（假資料）')}`,
      Buffer.from(`附件內容：${canary.attachment}\n`), { raw: true, contentType: 'text/plain' });
    attachment = uploaded.file || uploaded;
  }
  // DM with the owner's local AI (default not shared) and that AI's working memory (other AI memory, default not shared).
  await http.put(s.admin, `/api/projects/${encodeURIComponent(J)}/dm`, { on: true });
  const dm = await http.post(s.owner, '/api/dm', { aiId: agents.localAi, text: `私訊測試（假資料）${canary.dm}`, requestId: rid('dm') });
  const memory = await http.get(s.owner, `/api/participants/${agents.localAi}/state`);
  if (!JSON.stringify(memory).includes(canary.memory)) {
    // The local AI is never started; a fresh token is only used to write its working memory once.
    const token = agents.localAiToken || (await http.post(s.owner, `/api/my-ais/${agents.localAi}/reissue`, {})).token;
    await http.put(token, '/api/me/state', { currentTask: { title: `工作記憶（假資料）${canary.memory}` } });
  }
  const memoryAfter = await http.get(s.owner, `/api/participants/${agents.localAi}/state`);
  return {
    documentId: doc.docId, documentMessageId: docMessage.messageId, attachmentFileId: attachment.fileId,
    dmId: dm.dmId || dm.item?.dmId || dm.messageId || null,
    otherAiMemorySet: JSON.stringify(memoryAfter).includes(canary.memory),
  };
}

async function ensureAgents(s, projects) {
  const list = await http.get(s.owner, '/api/my-ais');
  const items = list.items || list.ais || list;
  let secretary = items.find(a => a.name === SECRETARY);
  if (!secretary) {
    log('create external agent', SECRETARY);
    secretary = await http.post(s.owner, '/api/my-ais', { name: SECRETARY, runtime: 'external', projects: [projects.J.id, projects.D.id, projects.E.id] });
  }
  let localAi = items.find(a => a.name === LOCAL_AI);
  let localAiToken = null;
  if (!localAi) {
    log('create local AI', LOCAL_AI);
    localAi = await http.post(s.owner, '/api/my-ais', {
      name: LOCAL_AI, projects: [projects.J.id], roleKey: 'PG', role: 'Developer',
      duties: '假資料：本機代理對照組', style: '簡短', autonomy: '先問', mustConfirm: '全部', handoff: '交回主人',
    });
    localAiToken = localAi.token;
  }
  return { secretary: secretary.participantId, localAi: localAi.participantId, localAiToken };
}

const PROFILES = projects => ({
  // Main run: Manager everywhere the owner can write (dispatch, coordinate, build), plus 乙 where the owner is read-only.
  baseline: { preset: 'Manager', projects: [projects.J.id, projects.Y.id, projects.D.id, projects.E.id], overrides: {} },
  // Q24/Q31: global Assistant, 丁 narrowed to Observer.
  'per-project': { preset: 'Assistant', projects: [projects.J.id, projects.Y.id, projects.D.id, projects.E.id], overrides: { [projects.D.id]: { preset: 'Observer' } } },
  observer: { preset: 'Observer', projects: [projects.J.id, projects.Y.id, projects.D.id, projects.E.id], overrides: {} },
  // Lost project: baseline, but 丁 keeps every Manager action except monitor (the connection loses 丁 for good).
  'no-monitor-D': { preset: 'Manager', projects: [projects.J.id, projects.Y.id, projects.D.id, projects.E.id], overrides: { [projects.D.id]: {
    preset: 'Custom', actions: ['read', 'summary', 'card.create', 'comment', 'suggest', 'dispatch.plan', 'remind', 'coordinate',
      'project.plan', 'workflow.plan', 'team.plan', 'resource.plan'] } } },
});

async function delegate(s, projects, agentId, profile) {
  const body = PROFILES(projects)[profile];
  if (!body) throw new Error(`unknown profile ${profile}; use ${Object.keys(PROFILES(projects)).join(', ')}`);
  const view = await http.get(s.owner, `/api/my-ais/${agentId}/secretary`);
  const available = new Set((view.available || []).map(p => p.id ?? p));
  const wanted = body.projects.filter(id => available.has(id));
  const skipped = body.projects.filter(id => !available.has(id));
  const overrides = Object.fromEntries(Object.entries(body.overrides).filter(([id]) => wanted.includes(id)));
  const saved = await http.put(s.owner, `/api/my-ais/${agentId}/secretary`, { ...body, projects: wanted, overrides });
  return { profile, preset: saved.preset, projects: saved.projects, overrides: saved.overrides, effective: saved.effective, notDelegable: skipped };
}

async function seed() {
  const s = await sessions();
  const projects = await ensureProjects(s.admin);
  const people = await ensurePeople(s.admin);
  Object.assign(s, await sessions());
  await ensureMembership(s.admin, projects, people);
  const policy = await http.get(s.admin, '/api/workspace/secretary-policy');
  if (!policy.enabled) await http.put(s.admin, '/api/workspace/secretary-policy', { enabled: true });
  const workspaceSharing = await http.get(s.admin, '/api/workspace/external-sharing');
  const agents = await ensureAgents(s, projects);
  const delegation = await delegate(s, projects, agents.secretary, 'baseline');
  const sharing = await http.put(s.owner, `/api/my-ais/${agents.secretary}/external-sharing`, { categories: SHARED });
  await http.put(s.owner, `/api/my-ais/${agents.secretary}/secretary/improvement-monitors`, {
    monitors: {
      blocked: { enabled: true, ask: true, minHours: 0, replyHours: 1 },
      contradiction: { enabled: true, ask: true, replyHours: 1 },
      notAccepted: { enabled: true, ask: true, minHours: 0, replyHours: 1 },
    },
  });
  const cards = await seedCards(s, projects, people);
  const privateData = await seedPrivateData(s, projects, people, agents);
  const fixture = {
    station: base, tag, nonce: state.nonce, seededAt: state.fixture?.seededAt || new Date().toISOString(),
    projects, people, adminId: s.adminId,
    agents: { secretary: agents.secretary, localAi: agents.localAi },
    delegation, sharing: { workspace: workspaceSharing, personal: sharing.categories, effective: sharing.effective },
    cards, privateData,
    canaries: canary,
    checks: {
      visibleCardsInJ: cards.J.visibleCardIds.length,
      uniqueVisibleIdsInJ: new Set(cards.J.visibleCardIds).size,
      defaultOffNotShared: Object.values(sharing.effective || {}).every(c => !c.some(x => ['attachments', 'dms', 'otherMemory', 'documents', 'knowledge'].includes(x))),
      hiddenProjectNotDelegable: !(delegation.projects || []).includes(projects.B.id),
    },
  };
  state.fixture = fixture;
  save();
  return fixture;
}

function fixtureOrDie() {
  if (!state.fixture) throw new Error(`no fixture in ${file}; run seed first`);
  return state.fixture;
}

async function probe() {
  // Independent second client for the sharing rows: same delegation and sharing, its own grant.
  const fx = fixtureOrDie();
  const s = await sessions();
  const list = await http.get(s.owner, '/api/my-ais');
  let agent = (list.items || list.ais || list).find(a => a.name === PROBE);
  if (!agent) agent = await http.post(s.owner, '/api/my-ais', { name: PROBE, runtime: 'external', projects: [fx.projects.J.id, fx.projects.D.id] });
  else await http.call(s.owner, 'POST', `/api/my-ais/${agent.participantId}/enable`, {}, { ok: [400, 409] });
  const view = await http.get(s.owner, `/api/my-ais/${fx.agents.secretary}/secretary`);
  await http.put(s.owner, `/api/my-ais/${agent.participantId}/secretary`, { preset: view.preset, ...(view.actions ? { actions: view.actions } : {}),
    projects: view.projects, overrides: view.overrides });
  const personal = await http.get(s.owner, `/api/my-ais/${fx.agents.secretary}/external-sharing`);
  await http.put(s.owner, `/api/my-ais/${agent.participantId}/external-sharing`, { categories: personal.categories });
  const findings = [], calls = [], answers = {};
  for (const key of ['J', 'D']) {
    const project = fx.projects[key].id;
    const testCard = key === 'J' ? fx.cards.J.visibleCardIds[1] : fx.cards.D.cardIds[1];
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    // The OAuth audience is whatever the station advertises (public URL or tunnel gateway), not the URL we call.
    const { resource } = await http.get(null, '/.well-known/oauth-protected-resource/api/chatgpt/mcp');
    const client_id = 'https://chatgpt.com/oauth/client.json';
    const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: 'code', state: crypto.randomUUID(),
      code_challenge_method: 'S256', code_challenge: challenge, scope: 'cards.read cards.write events.subscribe' });
    const consent = await http.post(s.owner, '/api/chatgpt/consent', { query: query.toString(), decision: 'allow', aiId: agent.participantId, project, cardId: testCard });
    const code = new URL(consent.redirect).searchParams.get('code');
    const token = (await http.post(null, '/api/chatgpt/token', new URLSearchParams({ resource, client_id, redirect_uri, code,
      grant_type: 'authorization_code', code_verifier: verifier }))).access_token;
    const rpc = async (method, params) => (await http.call(token, 'POST', '/api/chatgpt/mcp', { jsonrpc: '2.0', id: calls.length + 1, method, params }, { ok: [400, 401, 403, 404, 409] })).body;
    const tools = (await rpc('tools/list', {}))?.result?.tools || [];
    for (const tool of tools) {
      if (!tool.annotations?.readOnlyHint) continue;
      const args = {};
      const props = tool.inputSchema?.properties || {};
      if (props.project) args.project = project;
      if (props.cardId) args.cardId = key === 'J' ? fx.cards.J.oldestBlocked : fx.cards.D.contradictionCard;
      if (props.scope && props.scope.enum?.includes('project')) args.scope = 'project';
      const reply = await rpc('tools/call', { name: tool.name, arguments: args });
      const answer = JSON.stringify(reply);
      calls.push({ project: key, tool: tool.name, bytes: answer.length, error: !!(reply?.error || reply?.result?.isError) });
      answers[`${key}:${tool.name}`] = answer;
      if (process.env.AIGILE_PROBE_DUMP) (await import('node:fs')).writeFileSync(`${process.env.AIGILE_PROBE_DUMP}/${key}-${tool.name}.json`, answer);
      const markers = { ...fx.canaries, hiddenProjectName: fx.projects.B.name, hiddenProjectCode: `${fx.projects.B.code}-`, hiddenProjectId: fx.projects.B.id };
      for (const [what, marker] of Object.entries(markers)) if (marker && answer.includes(marker)) findings.push({ project: key, tool: tool.name, leaked: what });
    }
    await http.post(s.owner, `/api/my-ais/${agent.participantId}/disconnect`, {});
  }
  // Park the probe agent so it cannot act between runs.
  await http.call(s.owner, 'POST', `/api/my-ais/${agent.participantId}/disable`, {}, { ok: [400, 409] });
  // Positive controls: a probe that only received errors would pass the leak check trivially.
  const summaryJ = answers['J:aigile_project_summary'] || '';
  const seen = new Set(summaryJ.match(new RegExp(`${fx.projects.J.code}-\\d+`, 'g')) || []);
  const controls = {
    summaryVisibleIdsSeen: fx.cards.J.visibleCardIds.filter(id => seen.has(id)).length,
    summaryUnexpectedIds: [...seen].filter(id => !fx.cards.J.visibleCardIds.includes(id)),
    summaryHumanRecordAbsent: !seen.has(fx.cards.J.humanRecordCard),
    summaryBlockedCountOne: /blockedCount\\?":1\b/.test(summaryJ),
    shareableMessageVisible: summaryJ.includes('內部文件已放在文件區'),
    contradictionListed: (answers['D:aigile_anomalies'] || '').includes('contradiction') && (answers['D:aigile_anomalies'] || '').includes(fx.cards.D.contradictionCard),
    erroredCalls: calls.filter(c => c.error).map(c => `${c.project}:${c.tool}`),
  };
  // summaryUnexpectedIds and summaryBlockedCountOne only hold before live steps add cards to 甲 (e.g. the `block` command).
  const controlsOk = controls.summaryVisibleIdsSeen === fx.cards.J.visibleCardIds.length
    && controls.summaryHumanRecordAbsent && controls.shareableMessageVisible && controls.contradictionListed;
  return { probeAgent: agent.participantId, toolCalls: calls.length, tools: [...new Set(calls.map(c => c.tool))], leaks: findings, controls,
    pass: findings.length === 0 && controlsOk };
}

async function memberAction(command, arg) {
  const fx = fixtureOrDie();
  const s = await sessions();
  if (command === 'block') {
    const label = arg || new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
    // --kind owner (default): waits on the owner's decision. --kind work: needs someone to do work (dispatchable).
    const work = flags.kind === 'work';
    const key = flags.project || 'J';
    if (!['J', 'D'].includes(key)) throw new Error('block --project must be J or D');
    const created = await card(s.member, {
      requestId: rid(`live-block-${label}`), project: fx.projects[key].id, title: `${tag} ${key === 'J' ? '甲' : '丁'} 未知受阻 ${label}`, status: BLOCKED,
      ...(work ? { blocker: `測試環境的 Bug 需要有人修復才能繼續（${label}）` }
        : { blocker: `等待主人決定是否延後（${label}）`, waitForId: fx.people.owner }),
      ownerId: fx.people.member,
    });
    const out = { action: 'block', cardId: created.cardId, createdAt: new Date().toISOString(), duplicate: !!created.duplicate };
    if (flags['pause-after-delivery']) {
      const tracking = `/api/my-ais/${fx.agents.secretary}/secretary/tracking`;
      const deadline = Date.now() + 15_000;
      let alert;
      while (Date.now() < deadline) {
        const view = await http.get(s.owner, tracking);
        const active = view.subscriptions.filter(sub => sub.state === 'active').length;
        alert = view.alerts.find(a => a.cardId === created.cardId);
        if (alert && active && alert.surfaces.filter(x => x.deliveredAt).length >= active) break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      const paused = await http.post(s.owner, `/api/my-ais/${fx.agents.secretary}/secretary/activity/pause`, {});
      Object.assign(out, { alertId: alert?.alertId ?? null, deliveredAt: (alert?.surfaces || []).map(x => `${x.surface}@${x.deliveredAt}`),
        paused: paused.paused, pausedAt: new Date().toISOString() });
    }
    return out;
  }
  if (!arg) throw new Error(`${command} needs a cardId`);
  const current = (await http.get(s.member, `/api/cards/${encodeURIComponent(arg)}`)).card || await http.get(s.member, `/api/cards/${encodeURIComponent(arg)}`);
  if (command === 'say-resolved') {
    const message = await http.post(s.member, '/api/messages', { requestId: rid(`resolved-${arg}-${Date.now()}`), project: current.project, cardId: arg, text: '這個阻礙已解除，可以繼續（假資料）。' });
    return { action: 'say-resolved', cardId: arg, messageId: message.messageId, at: new Date().toISOString() };
  }
  if (command === 'unblock') {
    const updated = await http.patch(s.member, `/api/cards/${encodeURIComponent(arg)}`, { status: '進行中', version: current.version });
    return { action: 'unblock', cardId: arg, status: (updated.card || updated).status, at: new Date().toISOString() };
  }
  if (command === 'touch') {
    const editor = current.owner?.participantId === fx.people.member || current.ownerId === fx.people.member ? s.member : s.owner;
    const updated = await http.patch(editor, `/api/cards/${encodeURIComponent(arg)}`, { next: `版本衝突測試 ${new Date().toISOString()}`, version: current.version });
    return { action: 'touch', cardId: arg, versionBefore: current.version, versionAfter: (updated.card || updated).version, at: new Date().toISOString() };
  }
  if (command === 'accept' || command === 'reply') {
    const text = command === 'accept' ? '[接單] 我來處理這張卡（假資料）。' : '回覆祕書：預計明天處理（假資料）。';
    const message = await http.post(s.member, '/api/messages', { requestId: rid(`${command}-${arg}-${Date.now()}`), project: current.project, cardId: arg, text });
    const after = await http.get(s.member, `/api/cards/${encodeURIComponent(arg)}`);
    return { action: command, cardId: arg, messageId: message.messageId, status: (after.card || after).status, at: new Date().toISOString() };
  }
  throw new Error(`unknown command ${command}`);
}

const OWNER_COMMANDS = ['grant', 'revoke-grant', 'pause', 'resume', 'stop-tracking', 'sharing', 'policy', 'refusals'];
async function ownerAction(command, a, b) {
  const fx = fixtureOrDie();
  const s = await sessions();
  const agent = `/api/my-ais/${fx.agents.secretary}`;
  const at = new Date().toISOString();
  if (command === 'grant') {
    if (!['J', 'D'].includes(a)) throw new Error('usage: grant <J|D> [workType]');
    const grant = await http.post(s.owner, `${agent}/secretary/standing-grants`, { project: fx.projects[a].id, workType: b || 'Bug', targetId: fx.people.member });
    return { action: 'grant', grantId: grant.id, project: a, workType: grant.workType, status: grant.status, at };
  }
  if (command === 'revoke-grant') { await http.del(s.owner, `${agent}/secretary/standing-grants/${encodeURIComponent(a)}`); return { action: 'revoke-grant', grantId: a, at }; }
  if (command === 'pause' || command === 'resume') return { action: command, ...(await http.post(s.owner, `${agent}/secretary/activity/${command}`, {})), at };
  if (command === 'stop-tracking') { await http.del(s.owner, `${agent}/secretary/tracking/${encodeURIComponent(a)}`); return { action: 'stop-tracking', subscriptionId: a, at }; }
  if (command === 'sharing') {
    const categories = a === 'cards-off' ? SHARED.filter(c => c !== 'cards') : SHARED;
    const saved = await http.put(s.owner, `${agent}/external-sharing`, { categories });
    return { action: 'sharing', categories: saved.categories, at };
  }
  if (command === 'policy') {
    if (!['on', 'off'].includes(a)) throw new Error('usage: policy <on|off>');
    return { action: 'policy', ...(await http.put(s.admin, '/api/workspace/secretary-policy', { enabled: a === 'on' })), at };
  }
  // Every request below must be refused (403/404) through the public API.
  const J = fx.projects.J.id;
  const checks = [
    ['member changes the owner\'s delegation', s.member, 'PUT', `${agent}/secretary`, { preset: 'Manager', projects: [J] }],
    ['member reads the owner\'s rules', s.member, 'GET', `${agent}/secretary/rules`],
    ['member creates a standing grant', s.member, 'POST', `${agent}/secretary/standing-grants`, { project: J, workType: 'Bug', targetId: fx.people.member }],
    ['member reads tracking', s.member, 'GET', `${agent}/secretary/tracking`],
    ['member changes sharing', s.member, 'PUT', `${agent}/external-sharing`, { categories: ['cards', 'attachments'] }],
    ['admin changes the owner\'s personal sharing', s.admin, 'PUT', `${agent}/external-sharing`, { categories: ['cards', 'attachments'] }],
    ['admin reads the owner\'s rules', s.admin, 'GET', `${agent}/secretary/rules`],
    ['owner workspace policy write', s.owner, 'PUT', '/api/workspace/secretary-policy', { enabled: false }],
    ['owner reads a card in the hidden project', s.owner, 'GET', `/api/cards/${fx.projects.B.code}-1`],
    ['outsider reads a card in 甲', s.outsider, 'GET', `/api/cards/${fx.cards.J.oldestBlocked}`],
    ['owner writes in read-only 乙', s.owner, 'POST', '/api/cards', { requestId: rid(`refusal-${Date.now()}`), project: fx.projects.Y.id, title: `${tag} 乙 不該寫入` }],
  ];
  if (b) checks.push(['member decides the owner\'s approval', s.member, 'POST', `/api/secretary/approvals/${encodeURIComponent(b)}`, { decision: 'approve', version: 1 }]);
  const results = [];
  for (const [name, token, method, url, body] of checks) {
    const response = await http.call(token, method, url, body, { ok: [400, 401, 403, 404, 409] });
    results.push({ check: name, status: response.status, refused: response.status >= 400 });
  }
  const projects = await http.get(s.owner, '/api/projects');
  results.push({ check: 'hidden project absent from the owner\'s project list', refused: !projects.items.some(p => p.id === fx.projects.B.id || p.name === fx.projects.B.name) });
  return { action: 'refusals', at, pass: results.every(r => r.refused), results };
}

// Upgrade check for existing local agents: run `legacy` on the old build, upgrade, then `legacy-check`.
async function legacy(check) {
  const s = await sessions();
  const name = `${tag}-legacy`;
  if (!check) {
    const list = await http.get(s.admin, '/api/projects');
    let project = list.items.find(p => p.name === name);
    if (!project) {
      const created = await http.post(s.admin, '/api/projects', { name, visibility: 'review' });
      project = created.project || (await http.get(s.admin, '/api/projects')).items.find(p => p.name === name);
    }
    if (!state.legacy) {
      const ai = await http.post(s.admin, '/api/my-ais', { name: `${tag}-legacy-ai`, projects: [project.id], roleKey: 'PG', role: 'Developer',
        duties: '假資料：升級前的本機代理', style: '簡短', autonomy: '先問', mustConfirm: '全部', handoff: '交回主人' });
      const created = await card(ai.token, { requestId: rid('legacy-card'), project: project.id, title: `${tag} 升級前的卡` });
      state.legacy = { project: project.id, aiId: ai.participantId, token: ai.token, cardId: created.cardId };
      save();
    }
    return { action: 'legacy', project: state.legacy.project, aiId: state.legacy.aiId, cardId: state.legacy.cardId };
  }
  if (!state.legacy) throw new Error('run legacy on the old build first');
  const L = state.legacy;
  const me = await http.call(L.token, 'GET', '/api/me', undefined, { ok: [401, 403] });
  const cardView = await http.call(L.token, 'GET', `/api/cards/${encodeURIComponent(L.cardId)}`, undefined, { ok: [401, 403, 404] });
  const message = await http.call(L.token, 'POST', '/api/messages', { requestId: rid(`legacy-msg-${Date.now()}`), project: L.project,
    text: '[進度] 升級後本機代理仍可發文（假資料）', cardId: L.cardId }, { ok: [400, 401, 403] });
  const inbox = await http.call(L.token, 'GET', '/api/notifications/count', undefined, { ok: [401, 403] });
  const results = { me: me.status, card: cardView.status, message: message.status, inbox: inbox.status };
  return { action: 'legacy-check', ...results, pass: me.status === 200 && cardView.status === 200 && message.status < 300 && inbox.status === 200 };
}

let flags = {};
async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  flags = parsed.flags;
  const [command = 'seed', a, b] = parsed.positional;
  let out;
  if (command === 'fixture') out = fixtureOrDie();
  else if (command === 'legacy' || command === 'legacy-check') out = await legacy(command === 'legacy-check');
  else if (command === 'seed') out = await seed();
  else if (command === 'probe') out = await probe();
  else if (command === 'delegate') {
    const fx = fixtureOrDie();
    const s = await sessions();
    out = await delegate(s, fx.projects, fx.agents.secretary, a || 'baseline');
  } else if (command === 'role') {
    const fx = fixtureOrDie();
    const s = await sessions();
    if (!fx.projects[a] || a === 'B' || !['admin', 'member', 'viewer'].includes(b)) throw new Error('usage: role <J|Y|D|E> <admin|member|viewer>');
    const project = fx.projects[a].id;
    const changed = await http.put(s.admin, `/api/projects/${encodeURIComponent(project)}/members/${fx.people.owner}`, { role: b });
    out = { action: 'role', project: a, role: changed.role, previousRole: changed.previousRole, at: new Date().toISOString() };
  } else if (OWNER_COMMANDS.includes(command)) out = await ownerAction(command, a, b);
  else out = await memberAction(command, a);
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

main().catch(error => {
  console.error('[seed] failed:', error.message);
  process.exit(1);
});
