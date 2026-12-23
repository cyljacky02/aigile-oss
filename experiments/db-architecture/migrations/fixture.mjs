// Synthetic rows that a table rebuild can damage: cascading children, a self reference, ON DELETE SET NULL and triggers.
export const FIXTURE = [
  "INSERT INTO projects (id, name, created_at) VALUES ('p', 'Project', '2026-01-01')",
  "INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES ('h1', 'human', 'Amy', 'c1', 't1', '', ''), ('a1', 'ai', 'Bot', 'c2', 't2', '', '')",
  "INSERT INTO messages (id, author_id, text, project, created_at) VALUES ('m1', 'a1', 'hello', 'p', '2026-01-01'), ('m2', 'h1', 'reply', 'p', '2026-01-02')",
  "INSERT INTO human_intro_notices (message_id, new_role) VALUES ('m1', 'PO')",
  "INSERT INTO cards (uid, title, project, created_by, created_at, updated_at) VALUES ('u1', 'Parent', 'p', 'h1', '2026-01-01', '2026-01-01'), ('u2', 'Child', 'p', 'h1', '2026-01-01', '2026-01-01'), ('u3', 'Release', 'p', 'h1', '2026-01-01', '2026-01-01')",
  'UPDATE cards SET parent_seq = 1, release_card_seq = 3 WHERE seq = 2',
  "INSERT INTO card_links (from_seq, to_seq, kind, created_by, created_at) VALUES (1, 2, 'related', 'h1', '2026-01-01')",
];
export const FLOW_SETTING = JSON.stringify({ on: 1, conns: [{ id: 'c1', name: 'Hook', kind: 'notify', enabled: true, subscriptions: ['card.created', 'card.status', 'card.closed', 'card.owner'], retry: 1, urlEnc: 'x', cardTypes: [] }] });

/** What must survive every migration. */
export async function snapshot(all) {
  const one = async sql => (await all(sql))[0];
  return {
    messages: Number((await one('SELECT COUNT(*) AS n FROM messages')).n),
    cascadingChildren: Number((await one('SELECT COUNT(*) AS n FROM human_intro_notices')).n),
    cards: Number((await one('SELECT COUNT(*) AS n FROM cards')).n),
    links: Number((await one('SELECT COUNT(*) AS n FROM card_links')).n),
    parent: (await one('SELECT parent_seq AS v FROM cards WHERE seq = 2'))?.v ?? null,
    release: (await one('SELECT release_card_seq AS v FROM cards WHERE seq = 2'))?.v ?? null,
    caseInsensitiveName: Number((await one("SELECT COUNT(*) AS n FROM participants WHERE name = 'AMY'")).n),
    history: Number((await one('SELECT COUNT(*) AS n FROM schema_migrations')).n),
  };
}
let probe = 0;
/** Creating a card must still queue a webhook delivery (this is what the triggers do). */
export async function triggerWorks(all, run) {
  await run("DELETE FROM app_settings WHERE key = 'flowExt:p'");
  await run(`INSERT INTO app_settings (key, value) VALUES ('flowExt:p', '${FLOW_SETTING}')`);
  const uid = 'probe' + ++probe;
  await run(`INSERT INTO cards (uid, title, project, created_by, created_at, updated_at) VALUES ('${uid}', '${uid}', 'p', 'h1', '2026-01-01', '2026-01-01')`);
  const n = Number((await all("SELECT COUNT(*) AS n FROM flow_deliveries WHERE event = 'card.created'"))[0].n);
  await run("DELETE FROM flow_deliveries"); await run(`DELETE FROM cards WHERE uid = '${uid}'`); await run("DELETE FROM app_settings WHERE key = 'flowExt:p'");
  return n === 1;
}
