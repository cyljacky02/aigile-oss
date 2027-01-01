// 流程、審查、批次、外面的連線、模型和雲端 AI。卡片停在流程的每一個階段，升級之後要能接著走。
import { DAY, HOUR, MINUTE, ODD, newAi } from './fill.mjs';

const SHA = letter => letter.repeat(40);
export const HOOK_SECRET = 'hook-secret-0001', HEADER_SECRET = 'header-secret-1', MODEL_KEY = 'sk-site-model-key-Ij1G', REPO_KEY = 'repo-read-key-77';
export const WEB = 'https://github.com/example/web';
/** 送審時在本機算好的差異 */
export const changes = version => ({ version, repositories: [{ origin: WEB, fingerprint: 'f'.repeat(64), sha: version, base: null }], files: [{ origin: WEB, name: 'src/b.js', status: 'M', added: 3, removed: 1, lines: ['@@ -1 +1 @@', `+${ODD.emoji}`] }] });

export async function fillFlows(w) {
  await fillReviews(w);
  await fillSteps(w);
  await fillModels(w);
}

// ==================== 審查、批次、舊版流程（平台專案） ====================
async function fillReviews(w) {
  const { ok, card, act, cards, people: { Lead }, ais: { Bot, Helper }, main } = w, P = `/api/projects/${main}`;
  await ok(Lead, `${P}/repo`, 'PUT', { items: [{ name: 'Web', url: WEB, branch: 'main', primary: true, readKey: REPO_KEY }] });
  await ok(Lead, `${P}/review-settings`, 'PUT', { cards: 'all', who: 'any', need: 1, notOwner: false, diffUpload: true });
  const ask = async (id, version) => ok(Bot, `/api/cards/${id}/review-request`, 'POST', { version, note: ODD.pattern, local: true, origins: [WEB], reviewerId: Helper.id });
  cards.passed = await card(Lead, main, '審過的', { ownerId: Bot.id, status: '進行中' });
  const first = await ask(cards.passed, SHA('a')); await ok(Bot, `/api/cards/${cards.passed}/review-changes/${first.messageId}`, 'POST', changes(SHA('a')));
  await act(Helper, cards.passed, 'review', { result: 'changes', version: SHA('a'), roundId: first.messageId, comment: ODD.quotes });
  const second = await ask(cards.passed, SHA('b')); await ok(Bot, `/api/cards/${cards.passed}/review-changes/${second.messageId}`, 'POST', changes(SHA('b')));
  await act(Helper, cards.passed, 'review', { result: 'pass', version: SHA('b'), roundId: second.messageId });
  w.round = second.messageId;
  const asked = await w.post(Bot, main, `[需確認] ${cards.passed} 改好了\n請同意 commit：${SHA('b')}`, { recipientIds: [Lead.id], replyFrom: [Lead.id], cardId: cards.passed });
  await w.post(Lead, main, `同意 commit：${SHA('b')}`, { replyToMessageId: asked.messageId });
  await act(Helper, cards.passed, 'review/no-rereview', { reason: '只改註解', repo: 'Web', fromSha: SHA('b'), toSha: SHA('9') });
  cards.inReview = await card(Lead, main, '等審查的', { ownerId: Bot.id, status: '進行中' });
  w.waitingRound = (await ask(cards.inReview, SHA('c'))).messageId; await ok(Bot, `/api/cards/${cards.inReview}/review-changes/${w.waitingRound}`, 'POST', changes(SHA('c')));

  const batch = await ok(Lead, `${P}/batches`, 'POST', { cards: [cards.passed, cards.inReview], repositories: [{ repo: 'Web', sha: SHA('d') }], actions: ['pushMain', 'migrate'], migrations: [{ repo: 'Web', file: 'db/1.sql' }], comparisons: [{ cardId: cards.passed, repo: WEB, fromSha: SHA('b'), toSha: SHA('d'), relation: 'ancestor' }] });
  await ok(Lead, `${P}/batches/${batch.id}`, 'PATCH', { baseVersion: 1, cards: [cards.passed] });
  const done = await ok(Lead, `${P}/batches`, 'POST', { cards: [cards.passed], repositories: [{ repo: 'Web', sha: SHA('e') }], actions: ['deploy'] });
  await ok(Lead, `${P}/batches/${done.id}`, 'PATCH', { baseVersion: 1, status: 'released' });
  w.batch = batch.id;

  const rules = await ok(Lead, `${P}/approval-rules`);
  await ok(Lead, `${P}/approval-rules`, 'PUT', { revision: rules.revision, rules: rules.rules.map(({ id, method }) => ({ id, method })), custom: [{ name: '發公告', method: 'group' }] });
}

// ==================== 新版流程 ====================
async function fillSteps(w) {
  const { ok, card, act, cards, people: { Boss, Lead, Amy, Ben, Cat }, ais: { Bot, Helper } } = w;
  const pj = w.flow = (await ok(Boss, '/api/projects', 'POST', { name: '流程案 ⚙️' })).id, P = `/api/projects/${pj}`; await ok(Boss, `${P}/code`, 'PUT', { code: 'FLOW' }); // 沒設的代號照專案順序算，之後多一個專案就會變
  for (const { id, projects } of (await ok(Boss, '/api/participants')).items.filter(each => [Lead, Amy, Ben, Cat].some(person => person.id === each.participantId)).map(each => ({ id: each.participantId, projects: each.projects }))) await ok(Boss, `/api/participants/${id}/projects`, 'PUT', { projects: [...projects, pj] });
  for (const person of [Lead, Amy, Ben, Cat]) await ok(Boss, `${P}/members/${person.id}`, 'PUT', { role: person === Lead ? 'admin' : 'member' });
  for (const ai of [Bot, Helper]) await ok(ai.owner, `/api/my-ais/${ai.id}`, 'PATCH', { projects: [w.main, w.lower, w.upper, pj] });
  await ok(Lead, `${P}/flow-v2`, 'PUT', { on: true }); await ok(Lead, `${P}/dm`, 'PUT', { on: true });

  // ---------- 連線：送通知、呼叫 API（等對方回報）、暫停的、失敗的 ----------
  const EXT = `${P}/flow-ext`, connect = (name, more) => ok(Lead, `${EXT}/connections`, 'POST', { name, url: `${w.world.url}/hook/${encodeURIComponent(name)}?sig=query-secret`, allowHttp: true, turnOn: true, ...more });
  const notify = (await connect('通知', { kind: 'notify', auth: { type: 'hmac', secret: HOOK_SECRET }, headers: [{ name: 'X-Team', value: HEADER_SECRET }], subscriptions: ['card.created', 'card.status'], cardTypes: ['阻塞'], body: { mode: 'json', text: '{"card":{{card}},"title":{{title}}}' } })).created;
  const call = w.conn = (await connect('呼叫', { kind: 'act', auth: { type: 'bearer', secret: HOOK_SECRET } })).created;
  const broken = (await connect('壞的', { kind: 'notify', auth: { type: 'basic', user: '小明', secret: HOOK_SECRET }, subscriptions: ['card.owner'] })).created;
  await ok(Lead, `${EXT}/connections/${notify}/test`, 'POST', {});
  await ok(Lead, `${EXT}/connections/${broken}`, 'PUT', { enabled: false });
  await ok(Lead, EXT, 'PUT', { failTo: { kind: 'conn', id: notify } });
  cards.流程阻塞 = await card(Lead, pj, '資料庫事件會送通知的卡', { type: '阻塞', ownerId: Amy.id, blocker: '等廠商' }); await w.patch(Lead, cards.流程阻塞, { status: '進行中' });

  // ---------- 流程：存三版，第二版改名、第三版多一步 ----------
  const who = person => ({ kind: 'person', id: person.id }), LEAD = { kind: 'lead' }, NO_ASK = { required: false, count: 1, allowAuthor: true, eligibleIds: [] };
  const step = (id, dependsOn = [], { pass = [], before = [], trouble, ...more } = {}) => ({ version: 2, id, name: id.toUpperCase(), action: 'custom', scope: 'card', completion: 'manual', skipWhen: 'never', dependsOn, assignee: who(Amy), approval: NO_ASK, conditions: { before, pass, ...(trouble ? { trouble } : {}) }, ...more });
  const steps = [
    step('ask', [], { assignee: who(Bot), actions: [{ id: 'q', type: 'ask', who: [who(Ben), who(Cat)] }], notes: ODD.quotes }),
    step('dev', ['ask'], { pass: [{ id: 'c1', type: 'check', items: [{ key: 'written', label: '做法' }] }] }),
    step('look', ['dev'], { pass: [{ id: 'a1', type: 'approve', who: [who(Ben), who(Cat)], mode: 'all', back: { to: 'dev', max: 3 } }] }),
    step('call', ['look'], { auto: { type: 'api', conn: call, reply: 'callback', retry: 1, timeoutMin: 1440, fail: LEAD } }),
    step('pick', ['call'], { kind: 'decision', decision: { options: [{ id: 'x', label: '左' }, { id: 'y', label: '右' }], who: [who(Ben)] } }),
    step('left', ['pick'], { via: { pick: ['x'] } }), step('right', ['pick'], { via: { pick: ['y'] }, assignee: who(Helper) }),
    step('wait', ['left', 'right'], { auto: { type: 'trigger', timeoutMin: 1440, fail: LEAD } }),
    step('end', ['wait']),
  ];
  const guard = [step('dev'), step('commit', ['dev'], { action: 'commit', approval: { ...NO_ASK, required: true } })];
  const remind = [step('wait2', [], { trouble: { timeout: { hours: 700, notify: who(Ben) } } }), step('look2', [], { pass: [{ id: 'a', type: 'approve', who: [who(Ben)] }] })];
  const save = async (name, list) => ok(Lead, `${P}/workflow`, 'PUT', { mode: 'configured', baseRevision: (await ok(Lead, `${P}/workflow`)).revision, repositories: [], flows: [{ id: 'ship', name, cardTypes: [], isDefault: true, emergency: false, steps: list }, { id: 'guard', name: '提交要人同意', cardTypes: [], isDefault: false, emergency: false, steps: guard }, { id: 'remind', name: '有提醒', cardTypes: [], isDefault: false, emergency: false, steps: remind }] });
  const make = async title => cards[title] = await card(Lead, pj, title, { ownerId: Amy.id, status: '待處理', reason: ODD.lines });
  await save('交付 v1', steps);

  // ---------- 卡片走到每一階段。to(卡, 階段)：從頭做到那裡 ----------
  const view = async id => (await ok(Lead, `/api/cards/${id}`)).workflow.steps, stepOf = async (id, stepId) => (await view(id)).find(each => each.stepId === stepId);
  const qa = (id, op, body) => act(Bot, id, 'steps/ask/qa', { actionId: 'q', op, ...body }), openQuestion = async id => (await stepOf(id, 'ask')).actions[0].openId;
  const answer = (id, text, by = Ben) => openQuestion(id).then(q => ok(by, `/api/flow-qa/${q}/answer`, 'POST', { answers: [{ id: 'a1', choice: 1 }, { id: 'a2', text }] }));
  const report = id => act(Amy, id, 'steps/dev/report', { conditionId: 'c1', items: [{ key: 'written:1', value: ODD.pattern }] }), done = (by, id, stepId) => act(by, id, 'steps', { stepId, status: 'done' });
  const decide = (by, id, result, more = {}) => act(by, id, 'steps/look/decide', { conditionId: 'a1', result, ...more });
  const settle = async (id, stepId, state) => { for (let i = 0; i < 100; i++) { const { auto } = await stepOf(id, stepId); if (auto?.state === state) return auto; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error(`${id} ${stepId} 沒有到 ${state}：${JSON.stringify(await stepOf(id, stepId))}`); };
  const callback = async id => (await w.db('SELECT id FROM flow_runs r JOIN cards c ON c.seq = r.card_seq WHERE c.project = $1 AND c.proj_no = $2 AND step_id = \'call\' ORDER BY r.created_at DESC LIMIT 1', [pj, Number(id.split('-')[1])]))[0].id;
  /** 對方收到呼叫時拿到的回報網址 */
  const replyUrl = async run => {
    for (let i = 0; i < 250; i++) { const got = w.world.requests.find(({ text }) => text.includes(run) && text.includes('/api/flow-callback/')); if (got) return JSON.parse(got.text); await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error(`對方沒有收到 ${run}：${JSON.stringify(await w.db('SELECT r.*, c.title FROM flow_runs r JOIN cards c ON c.seq = r.card_seq WHERE r.id = $1', [run]))}，最後收到 ${JSON.stringify(w.world.requests.slice(-3))}`);
  };
  const STAGES = {
    question: async id => { await qa(id, 'ask', { questions: [{ text: ODD.pattern, why: '要先知道', options: ['左', '右'], suggest: 1 }, { text: '還有嗎？', optional: true }] }); },
    answered: async id => { await answer(id, ODD.emoji); },
    restated: id => qa(id, 'restate', { points: [{ text: '用左邊' }, { text: ODD.emoji, assumed: true }] }),
    confirmed: id => openQuestion(id).then(q => ok(Ben, `/api/flow-qa/${q}/confirm`, 'POST', {})),
    dev: async id => { await done(Bot, id, 'ask'); },
    reported: report, look: id => done(Amy, id, 'dev'),
    half: id => decide(Ben, id, 'approve'),
    call: async id => { await decide(Cat, id, 'approve'); await settle(id, 'call', 'running'); },
    pick: async id => { const run = await callback(id), { callback: url } = await replyUrl(run); await ok(null, url.replace(/^https?:\/\/[^/]+/, ''), 'POST', { ok: true, note: '好了', link: 'https://ci.example.com/1' }); },
    left: id => act(Ben, id, 'steps/pick/choose', { optionId: 'x' }), wait: id => done(Amy, id, 'left'),
    end: async id => { const { callback: url } = await settle(id, 'wait', 'running'); await ok(null, url, 'POST', { ok: true }); },
    finished: id => done(Amy, id, 'end'),
  };
  const advance = async (id, stage) => { for (const [name, go] of Object.entries(STAGES)) { await go(id); await w.later(MINUTE); if (name === stage) break; } };
  /** 開好卡、走到那個階段。卡要一張一張開（2.1.1 同時開會撞號），之後一起走比較快 */
  const toAll = async list => { const ids = []; for (const [title] of list) ids.push(await make(title)); await Promise.all(ids.map((id, i) => advance(id, list[i][1]))); return ids; };
  const to = async (title, stage) => (await toAll([[title, stage]]))[0];
  const each = stages => toAll(stages.map(stage => [`流程：${stage}`, stage]));
  await make('流程：還沒開始'); await each(['question', 'answered', 'restated', 'dev', 'look', 'half']);
  // 對方一直不回報：等到逾時、再送一次、還是沒有，找人決定。要先做，時間會往前走好幾天
  const late = await to('流程：逾時', 'call');
  for (let i = 0; (await stepOf(late, 'call')).auto.state !== 'failed'; i++) { // 等不到回報，再送一次，還是等不到
    if (i > 20) throw new Error('逾時的步驟一直沒有結束');
    await w.later(25 * HOUR); await w.site.tick(); await new Promise(resolve => setTimeout(resolve, 300));
  }
  await save('交付 v2', steps); await each(['call', 'pick', 'left', 'wait', 'end', 'finished']);
  w.stages = STAGES;

  // 退回、撤回同意、暫停、跳步、大小、換版、轉交、代理
  const [back, paused, jumped, delegated] = await toAll([['流程：退回', 'half'], ['流程：暫停', 'dev'], ['流程：跳步', 'dev'], ['流程：代理', 'look']]); await decide(Cat, back, 'reject', { reason: ODD.quotes });
  cards['流程：提醒'] = await card(Lead, pj, '流程：提醒', { ownerId: Amy.id, flowId: 'remind', status: '待處理' }); await done(Amy, cards['流程：提醒'], 'look2');
  // 提交：報版本、同意；一張撤回，一張等著同意
  for (const title of ['提交：撤回', '提交：等同意', '提交：同意了']) {
    const id = cards[title] = await card(Lead, pj, title, { ownerId: Amy.id, flowId: 'guard', status: '待處理' }), protect = choice => act(Lead, id, 'steps/commit/protect', { choice });
    await done(Amy, id, 'dev'); await act(Amy, id, 'steps/commit/report', { conditionId: 'sys', items: [{ key: 'sha', value: SHA('a') }] });
    if (title !== '提交：等同意') await protect('approve');
    if (title === '提交：撤回') await protect('withdraw');
  }
  await act(Lead, paused, 'flow-pause', { paused: true, reason: ODD.rtl, notifyIds: [Amy.id] });
  await act(Lead, jumped, 'flow-jump', { stepId: 'dev', reason: '重來' });
  await act(Amy, paused, 'size', { size: 'major', touchesDb: false }, 'PUT');
  await ok(Ben, '/api/me/delegation', 'PUT', { toId: Lead.id, until: new Date(w.now + 60 * DAY).toISOString(), project: pj });
  await decide(Lead, delegated, 'approve');
  const { revision } = await save('交付 v3', [...steps, step('thanks', ['end'])]); const moved = await to('流程：換版', 'question'); await act(Lead, moved, 'flow-version', { revision });
  /** 升級前最後幾分鐘：一筆失敗了在等重試；一筆送到一半（對方一直不回答），呼叫的人接著直接關掉伺服器 */
  w.cutOff = async () => {
    const [failing, id] = await toAll([['流程：重試', 'half'], ['流程：斷線', 'half']]);
    w.world.hookStatus = 503; await decide(Cat, failing, 'approve'); await settle(failing, 'call', 'queued');
    w.world.hookStatus = 'hang'; await decide(Cat, id, 'approve');
    for (let i = 0; i < 200 && !w.cutRun; i++) { w.cutRun = (await w.db("SELECT r.id FROM flow_runs r JOIN cards c ON c.seq = r.card_seq WHERE c.title = '流程：斷線' AND r.state = 'sending'"))[0]?.id; await new Promise(resolve => setTimeout(resolve, 20)); }
    if (!w.cutRun) throw new Error('沒有送到一半的呼叫');
  };
}

// ==================== 模型、雲端 AI ====================
async function fillModels(w) {
  const { ok, people: { Lead, Amy }, main } = w, P = `/api/projects/${main}/model-connections`;
  const conn = (await ok(Lead, P, 'POST', { kind: 'custom', name: '公司模型', url: `${w.world.url}/v1`, key: MODEL_KEY, models: ['small-model', 'large-model'] })).connection;
  await ok(Lead, `${P}/${conn.id}/test`, 'POST', {}); await ok(Lead, P, 'POST', { kind: 'openai', name: '沒測過的', key: 'sk-other-key-9999', models: ['m1'] });
  w.model = conn.id;
  const cloud = { runtime: 'cloud', project: main, connectionId: conn.id, model: 'small-model' };
  await newAi(w, Lead, 'Cloudy', [main], cloud); await newAi(w, Lead, 'Stopped', [main], cloud); await ok(Lead, `/api/my-ais/${w.ais.Stopped.id}/disable`, 'POST');
  const text = '雲端回答 ☁️'; w.world.answers.push({ content: '', tool_calls: [{ id: 't1', function: { name: 'aigile_me', arguments: '{}' } }] }, { content: text });
  await w.post(Amy, main, '@Cloudy 你好', { recipientIds: [w.ais.Cloudy.id], replyFrom: [w.ais.Cloudy.id] });
  for (let i = 0; i < 100 && !(await w.db("SELECT 1 FROM cloud_runs WHERE ended_at > 0 AND result <> 'running'")).length; i++) await new Promise(resolve => setTimeout(resolve, 50));
}
