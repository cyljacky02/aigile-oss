import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';
import { appCaller } from './test-call.js';
import { dirStorage } from '../src/storage-dir.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-sharing-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example';
const app = () =>
  appCaller(
    createApp({
      db,
      storage: dbStorage(db),
      docStorage: dirStorage(path.join(dir, 'docs')),
      docText: '',
      config: { openJoin: '1', appUrl: issuer, chatgptTestTools: '1' },
    }),
  );
let call = app();
const join = async name => (await call(null, '/api/join', 'POST', { name, role: 'PG' })).body;
const project = '預設專案',
  other = '第二專案';

try {
  const admin = await join('AdminUser'),
    owner = await join('Owner');
  const member = projects =>
    call(admin.token, `/api/participants/${owner.participant.participantId}/projects`, 'PUT', { projects });
  assert.equal((await member([project, other])).status, 200);
  const ai = await call(owner.token, '/api/my-ais', 'POST', {
    name: 'Planner',
    runtime: 'external',
    projects: [project, other],
  });
  assert.equal(ai.status, 201);
  const agent = `/api/my-ais/${ai.body.participantId}`;
  const workspace = '/api/workspace/external-sharing',
    personal = agent + '/external-sharing';
  const policy = { enabled: true, services: ['chatgpt'], projects: [project], categories: ['cards', 'messages'] };
  const configure = body => call(admin.token, workspace, 'PUT', body);
  const preview = async () => (await call(owner.token, personal)).body.effective;
  const defaults = ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents'];
  assert.deepEqual(await preview(), { [project]: defaults, [other]: defaults });
  assert.equal((await call(owner.token, workspace, 'PUT', policy)).status, 403);
  assert.equal((await call(admin.token, personal, 'PUT', { categories: [] })).status, 404);
  assert.equal((await configure(policy)).status, 200);
  call = app();
  assert.deepEqual(await preview(), { [project]: ['cards', 'messages'] });
  console.log('Workspace policy narrows owner sharing after restart; private categories are off by default');

  const privateTypes = ['attachments', 'dms', 'otherMemory'];
  const choose = categories => call(owner.token, personal, 'PUT', { categories });
  assert.equal((await choose([...defaults, ...privateTypes])).status, 200);
  assert.deepEqual(await preview(), { [project]: ['cards', 'messages'] });
  assert.equal((await configure({ ...policy, categories: [...defaults, ...privateTypes] })).status, 200);
  assert.deepEqual(await preview(), { [project]: [...defaults, ...privateTypes] });
  assert.equal((await choose(['cards'])).status, 200);
  assert.deepEqual(await preview(), { [project]: ['cards'] });
  for (const patch of [{ services: ['unknown'] }, { categories: ['unknown'] }, { projects: ['unknown'] }, { enabled: 1 }]) {
    assert.equal((await configure({ ...policy, ...patch })).status, 400);
  }
  assert.equal((await choose(['unknown'])).status, 400);
  await configure(policy);
  const card = (await call(owner.token, '/api/cards', 'POST', { project, requestId: 'test', title: 'Private title' })).body;
  const doc = await call(
    owner.token,
    `/api/projects/${project}/docs?name=private.txt&declared=true&cardId=${card.cardId}`,
    'POST',
    'private-document-text',
    true,
  );
  assert.equal(doc.status, 201, doc.text);
  assert.equal((await call(owner.token, doc.body.doc.downloadUrl)).text, 'private-document-text');
  assert.match((await call(owner.token, '/api/cards/' + card.cardId)).text, /private.txt/);
  const local = (
    await call(owner.token, '/api/my-ais', 'POST', {
      projects: [project],
      roleKey: 'PG',
      role: 'Developer',
      name: 'Worker',
      duties: 'test',
      style: 'test',
      autonomy: 'test',
      mustConfirm: 'test',
      handoff: 'test',
    })
  ).body;
  assert.equal((await call(local.token, '/api/me/state', 'PUT', { currentTask: { title: 'private-memory' } })).status, 200);
  assert.equal((await call(admin.token, `/api/projects/${project}/dm`, 'PUT', { on: true })).status, 200);
  assert.equal(
    (await call(owner.token, '/api/dm', 'POST', { aiId: local.participantId, text: 'private-dm', requestId: 'dm' })).status,
    201,
  );

  const resource = issuer + '/api/chatgpt/mcp',
    client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const query = new URLSearchParams({
    resource,
    client_id,
    redirect_uri,
    response_type: 'code',
    state: 'random',
    code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    scope: 'cards.read',
  });
  const consent = () =>
    call(owner.token, '/api/chatgpt/consent', 'POST', {
      query: query.toString(),
      decision: 'allow',
      aiId: ai.body.participantId,
      project,
      cardId: card.cardId,
    });
  async function authorize() {
    const approved = await consent();
    assert.equal(approved.status, 200, approved.text);
    const code = new URL(approved.body.redirect).searchParams.get('code');
    const exchange = await call(
      null,
      '/api/chatgpt/token',
      'POST',
      new URLSearchParams({
        resource,
        client_id,
        redirect_uri,
        code,
        grant_type: 'authorization_code',
        code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      }),
      true,
    );
    assert.equal(exchange.status, 200, exchange.text);
    return exchange.body.access_token;
  }
  // A card number names its project, so it leaves only with the projects category.
  const shared = { ...policy, categories: ['projects', ...policy.categories] };
  assert.equal((await configure(shared)).status, 200);
  assert.equal((await choose(['projects', 'cards'])).status, 200);
  let access = await authorize();
  const rpc = (name = 'aigile_test_card') =>
    call(access, '/api/chatgpt/mcp', 'POST', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    });
  assert.deepEqual((await rpc()).body, {
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: card.cardId }] },
  });
  assert.equal((await choose(['cards'])).status, 200);
  assert.deepEqual((await rpc()).body, { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Access denied' } });
  assert.equal((await choose(['projects', 'cards'])).status, 200);
  for (const tool of ['aigile_dm', 'aigile_memory', 'aigile_doc_read', 'aigile_kb_search', 'aigile_team']) {
    assert.deepEqual((await rpc(tool)).body, {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'Invalid tool or arguments' },
    });
  }
  console.log('MCP receives only the approved number, no title, document, DM, memory, hints, links or counts');
  for (const patch of [{ categories: ['projects'] }, { services: [] }, { projects: [other] }, { enabled: false }]) {
    assert.equal((await configure({ ...policy, ...patch })).status, 200);
    assert.deepEqual((await rpc()).body, { error: 'invalid_token' });
    assert.equal((await consent()).status, 403);
    assert.match((await call(owner.token, agent + `/secretary/cards?project=${project}`)).text, /Private title/);
    await configure(shared);
  }
  assert.equal((await choose([])).status, 200);
  assert.equal((await rpc()).status, 401);
  await choose(['cards']);
  assert.equal((await rpc()).status, 200);
  const delegate = body => call(owner.token, agent + '/secretary', 'PUT', body);
  for (const settings of [
    { preset: 'Custom', actions: ['monitor'], projects: [project] },
    { preset: 'Manager', projects: [project], overrides: { [project]: { preset: 'Custom', actions: [] } } },
    { preset: 'Observer', projects: [other] },
  ]) {
    assert.equal((await delegate(settings)).status, 200);
    const denied = await rpc();
    assert.equal(denied.status, 401);
    assert.deepEqual(denied.body, { error: 'invalid_token' });
    assert.deepEqual((await consent()).body, { error: 'access_denied' });
    assert.equal((await delegate({ preset: 'Observer', projects: [project, other] })).status, 200);
    // Narrowing revoked the connection; restoring the delegation needs a new connection.
    assert.equal((await rpc()).status, 401);
    access = await authorize();
    assert.equal((await rpc()).status, 200);
  }
  assert.equal((await call(admin.token, '/api/workspace/secretary-policy', 'PUT', { enabled: false })).status, 200);
  assert.deepEqual((await rpc()).body, { error: 'invalid_token' });
  console.log('Service, project, category, workspace, personal and delegation restrictions apply on the next request');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
