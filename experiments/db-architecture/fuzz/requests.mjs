// node fuzz.mjs <checkout> <seed> <ops> : the same random requests against one checkout; log goes to CONTRACT_LOG
const [root, seedArg, ops] = process.argv.slice(2); const { contractKit } = await import(root + '/scripts/zz-kit.mjs');
let s = Number(seedArg); const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; const pick = a => a[Math.floor(rnd() * a.length)], chance = p => rnd() < p;
const kit = await contractKit('fuzz'); const { db, call, person, signIn, ai } = kit; const A = '預設專案', B = '第二專案';
try {
  const people = [await signIn(await person('Admin', [A, B]))];
  for (const [n, p] of [['Lead', [A]], ['Amy', [A, B]], ['Bob', [B]], ['Cat', []], ['Dan', [A]], ['Eve', []]]) people.push(await person(n, p));
  const [admin, lead, amy, bob, , dan] = people;
  for (const [id, v, arch] of [['p-open', 'open', 0], ['p-private', 'private', 0], ['p-old', 'review', 1]]) await db.run("INSERT INTO projects (id, name, visibility, archived, created_at) VALUES (?, ?, ?, ?, '2026-02-01T00:00:00.000Z')", id, id, v, arch);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [lead.id], [B]: [bob.id] }));
  await call(admin, '/api/members/matrix', 'PUT', { changes: [{ id: dan.id, readOnlyIn: [A] }] });
  const bots = [await ai(amy, 'Bot', [A]), await ai(lead, 'Bot2', [A])]; for (const b of bots) b.headers = { 'X-Aigile-Source': 'watcher' };
  const all = [...people, ...bots], projects = [A, B, A, B, 'p-open', 'p-private', 'p-old', 'nope'];
  const messages = [], clears = ['nope'], requests = ['nope'], suggestions = ['nope']; let n = 0;
  const junk = () => pick([undefined, null, '', ' x ', 0, 7, -1, 1.5, 366, true, [], {}, 'x'.repeat(101), 'x'.repeat(201), '字'.repeat(200), 'a\nb', 'QA']);
  const maybe = v => chance(0.8) ? v : junk();
  const who = () => chance(0.45) ? admin : pick(all), anyone = () => pick(all).id, pj = () => pick(projects);
  const actions = {
    post: async () => { const r = await call(pick(all), '/api/messages', 'POST', { requestId: 'f' + ++n, project: pick([A, A, B]), text: 'text ' + n, recipientIds: chance(0.4) ? [anyone()] : [], ...(messages.length && chance(0.3) ? { replyToMessageId: pick(messages) } : {}) }); if (r.body?.messageId) messages.push(r.body.messageId); },
    del: () => messages.length && call(who(), `/api/messages/${pick(messages)}`, 'DELETE'),
    undel: () => messages.length && call(who(), `/api/messages/${pick(messages)}/restore`, 'POST', {}),
    msg: () => messages.length && call(who(), `/api/messages/${pick(messages)}`),
    evidence: () => messages.length && chance(0.3) && db.run('INSERT INTO decision_resolutions (message_id, resolved_by, resolved_at) VALUES (?,?,?) ON CONFLICT DO NOTHING', pick(messages), admin.id, 'x'),
    policy: () => call(who(), '/api/workspace/delete-policy', 'PUT', { ...(chance(0.7) ? { recoveryDays: maybe(pick([0, 3, 30, null])) } : {}), ...(chance(0.5) ? { deleteOwnMessages: maybe(pick(['admins', 'members'])) } : {}) }),
    getPolicy: () => call(who(), '/api/workspace/delete-policy'),
    preview: () => call(who(), `/api/projects/${pj()}/messages/clear-preview`),
    clear: async () => { if (chance(0.6)) return; const id = pj(); const r = await call(who(), `/api/projects/${id}/messages/clear`, 'POST', { confirmName: maybe(id) }); if (r.body?.clearId) clears.push(r.body.clearId); },
    clears: () => call(who(), '/api/message-clears' + pick(['', '?project=', `?project=${pj()}`])),
    unclear: () => call(who(), `/api/message-clears/${pick(clears)}/restore`, 'POST', {}),
    expire: async () => { if (chance(0.3)) { if (messages.length) await db.run("UPDATE messages SET purge_at = '2026-01-01T00:00:00.000Z' WHERE id = ? AND deleted_at IS NOT NULL", pick(messages)); await kit.runScheduled(); } },
    settings: () => call(who(), `/api/projects/${pj()}/join-settings`, 'PUT', { open: maybe(chance(0.7)), note: maybe('note') }),
    joinable: () => call(pick(all), pick(['/api/join/projects', '/api/joinable-projects'])),
    join: () => call(pick(all), `/api/projects/${pj()}/join`, 'POST'),
    apply: async () => { const r = await call(pick(all), `/api/projects/${pj()}/join-requests`, 'POST', { note: maybe('please') }); if (r.body?.id) requests.push(r.body.id); },
    pending: () => call(who(), '/api/join-requests' + pick(['', '?project=', `?project=${pj()}`])),
    approve: () => call(who(), `/api/join-requests/${pick(requests)}/approve`, 'POST', { role: maybe(pick(['', 'QA'])), readOnly: maybe(chance(0.4)) }),
    reject: () => call(who(), `/api/join-requests/${pick(requests)}/reject`, 'POST', { reason: maybe('no') }),
    inbox: () => call(pick(all), '/api/response-items'),
    leave: () => chance(0.3) && call(admin, `/api/participants/${pick(people.slice(1)).id}/projects`, 'PUT', { projects: pick([[A], [B], []]) }),
    intro: () => call(who(), pick(['/api/me/intro', `/api/participants/${anyone()}/intro`])),
    editIntro: () => call(who(), pick(['/api/me/intro', `/api/participants/${anyone()}/intro`]), 'PATCH', { edits: maybe([{ field: maybe(pick(['skills', 'business', 'contact', 'nope'])), value: maybe('v' + n) }, ...(chance(0.3) ? [{ field: 'skills', value: 'w' }] : [])]) }),
    members: () => call(who(), `/api/projects/${pj()}/member-intros`),
    assign: () => call(who(), `/api/projects/${pj()}/member-intros/${anyone()}`, 'PATCH', { role: maybe(pick(['QA', 'PG', ''])), ...(chance(0.7) ? { responsibility: maybe('duty') } : {}) }),
    suggest: async () => { const r = await call(pick([...bots, admin]), `/api/participants/${anyone()}/intro/suggestions`, 'POST', { field: maybe(pick(['skills', 'responsibility'])), ...(chance(0.5) ? { project: maybe(A) } : {}), value: maybe('s'), reason: maybe('r') }); if (r.body?.id) suggestions.push(r.body.id); },
    decide: () => call(pick(all), `/api/me/intro/suggestions/${pick(suggestions)}`, 'POST', { resolution: maybe(pick(['accept', 'reject'])) }),
    team: () => call(who(), '/api/team-status' + pick(['', `?project=${A}`])),
    stop: () => call(pick([amy, lead, ...all]), `/api/my-ais/${pick([...bots, amy]).id}/force-stop`, 'POST', {}),
    resume: () => call(pick([amy, lead, ...all]), `/api/my-ais/${pick([...bots, amy]).id}/resume`, 'POST', chance(0.5) ? { way: maybe('launcher') } : undefined),
    ack: () => call(pick([...bots, admin]), '/api/me/force-stop/ack', 'POST', {}),
    count: () => call(pick(bots), '/api/notifications/count'),
  };
  const names = Object.keys(actions); for (let i = 0; i < Number(ops); i++) await actions[pick(names)]();
  for (const t of ['join_requests', 'human_intro_fields', 'human_intro_suggestions', 'messages', 'audit_log', 'notifications', 'human_intro_notices', 'human_intro_profile_notices', 'account_notices', 'project_events', 'app_settings']) { // what ended up in the database
    const rows = await db.all(`SELECT * FROM ${t} ORDER BY rowid`); kit.note?.({ table: t, rows }); }
} finally { await kit.close(); }
