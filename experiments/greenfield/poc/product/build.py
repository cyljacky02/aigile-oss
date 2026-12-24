import re,os
H=os.path.dirname(os.path.abspath(__file__));S=H+'/../../../../src/'
def go(name,imp,edits,rx=()):
    s=open(S+name+'.js').read()
    s=re.sub(r"from '\./",f"from '../../../../src/",s)
    for a,b,*n in edits:
        want=n[0] if n else 1
        assert s.count(a)==want,(name,s.count(a),a[:90]); s=s.replace(a,b)
    left=re.findall(r"\bdb\.\w+",s); assert not left,(name,left)
    open(f'{H}/{name}.js','w').write(imp+s)
def between(s,a,b): i=s.index(a); return s[i:s.index(b,i)+len(b)]
kb=open(S+'kb-pages.js').read()
ev=lambda tail: f"db.run('INSERT INTO project_events (project_id, at, actor_id, text) VALUES (?,?,?,?)', {tail}"
go('kb-pages',"import { layer } from './layer.mjs';\n",[
 ("export function registerKbPages({ route, db,","export function registerKbPages({ route, db: raw,"),
 ("  const notFound = () =>","  const q = layer('kb-pages', 'kbPages', raw);\n  const notFound = () =>"),
 ("db.all(\"SELECT owner_id, COUNT(*) AS n FROM cards WHERE project = ? AND status = '進行中' GROUP BY owner_id\", pj)","q.busyOwners(pj)"),
 (ev("pj, at(), me.id,"),"q.addEvent(pj, at(), me.id,"),
 (ev("pj, t, me.id,"),"q.addEvent(pj, t, me.id,",2),
 ("db.all(\"SELECT kb_card AS seq, COUNT(*) AS n FROM docs WHERE project = ? AND deleted_at IS NULL AND kb_org = 'todo' AND kb_card IS NOT NULL GROUP BY kb_card\", pj)","q.queuedPerCard(pj)"),
 ("db.all(`SELECT * FROM cards WHERE seq = ANY(?) AND owner_id = ? AND status = '待處理' AND title ILIKE '整理知識庫：%'`, rows.map(r => r.seq), aiId)","q.waitingCards(rows.map(r => r.seq), aiId)"),
 ("claimsOf(db,","claimsOf(raw,"),
 ("db.run(\"UPDATE docs SET kb_org = 'todo', kb_card = ? WHERE id = ?\", card.seq, d.id)","q.queueDocs([d.id], card.seq)"),
 ("db.run('UPDATE cards SET title = ?, updated_at = ?, version = version + 1 WHERE seq = ?', cardText(pj, c.count).title, at(), c.seq)","q.retitleCard(c.seq, cardText(pj, c.count).title, at())"),
 ("db.run('INSERT INTO card_msgs (card_seq, message_id) VALUES (?,?) ON CONFLICT DO NOTHING',","q.linkMessage(",2),
 (between(kb,"const docsOf =","pj, ids);"),"const docsOf = (pj, ids) => q.readableDocs(pj, ids);"),
 (between(kb,"db.run(\"UPDATE kb_pages SET status = 'stale', stale_note = ?, stale_at = ?, updated_at = ? WHERE project","`%\"${docId}\"%`)"),"q.markStaleAbout(pj, docId, note, t)"),
 ("db.get('SELECT * FROM docs WHERE id = ? AND deleted_at IS NULL AND in_kb = 1', docId)","q.docInKb(docId)"),
 ("db.get('SELECT id FROM kb_pages WHERE project = ? AND deleted_at IS NULL AND sources ILIKE ? LIMIT 1', d.project, `%\"${d.id}\"%`)","q.hasPageAbout(d.project, d.id)"),
 (between(kb,"db.all(`SELECT id, name FROM docs","[d.folder_id] : []))"),"q.sameName(d)"),
 ("db.run(\"UPDATE docs SET kb_org = NULL, kb_card = NULL WHERE id = ?\", d.id)","q.unqueueDoc(d.id)"),
 ("db.all('SELECT status, sources FROM kb_pages WHERE project = ? AND deleted_at IS NULL', pj)","q.pages(pj)"),
 ("db.all('SELECT * FROM cards WHERE seq = ANY(?)',","q.cards(",2),
 ("db.get('SELECT * FROM kb_pages WHERE id = ? AND project = ? AND deleted_at IS NULL', id, pj)","q.page(pj, id)"),
 ("db.all('SELECT * FROM kb_pages WHERE project = ? AND deleted_at IS NULL ORDER BY title', pj)","q.pages(pj)"),
 ("db.all(\"SELECT id, name, ext, kb_status, kb_card FROM docs WHERE project = ? AND deleted_at IS NULL AND kb_org = 'todo' ORDER BY created_at\", pj)","q.queuedDocs(pj)"),
 ("db.all('SELECT id, author_id, created_at FROM messages WHERE id = ANY(?)', ids)","q.messages(ids)"),
 ("db.all('SELECT message_id, participant_id FROM message_recipients WHERE message_id = ANY(?)', ids)","q.recipients(ids)"),
 ("db.get('SELECT * FROM cards WHERE seq = ?', p.update_card)","q.card(p.update_card)",2),
 ("db.all('SELECT id, project FROM messages WHERE id = ANY(?)', ids)","q.messages(ids)"),
 (between(kb,"    if (old) await db.run(\"UPDATE kb_pages","sources.map(s => s.docId));"),"    const saved = await q.savePage({ id, project: pj }, { kind, title, summary, body: text, sources: JSON.stringify(sources), author_id: me.id, card_id: cardId, notices: JSON.stringify(notices), updated_at: t }, sources.map(s => s.docId));"),
 ("await db.get('SELECT * FROM kb_pages WHERE id = ?', id)","saved"),
 ("db.run(\"UPDATE docs SET kb_org = 'todo', kb_card = ? WHERE id = ANY(?)\", c.seq, live.map(d => d.id))","q.queueDocs(live.map(d => d.id), c.seq)"),
 ("db.run('UPDATE kb_pages SET update_card = ? WHERE id = ?', c.seq, p.id)","q.setUpdateCard(p.id, c.seq)"),
 ("db.run(\"UPDATE kb_pages SET status = 'stale', stale_note = ?, stale_at = ?, updated_at = ? WHERE id = ?\", note, t, t, p.id)","q.markStale(p.id, note, t)"),
 ("db.run('UPDATE kb_pages SET deleted_at = ?, deleted_by = ? WHERE id = ?', t, me.id, p.id)","q.deletePage(p.id, me.id, t)"),
 (between(kb,"    const cond = terms.map","likeArg(t)]));"),"    const rows = await q.search(pj, terms);"),
 ("import { likeArg, snippet }","import { snippet }"),
])
rb=open(S+'release-batches.js').read()
go('release-batches',"import { layer } from './layer.mjs';\n",[
 ("registerReleaseBatches({ db, route,","registerReleaseBatches({ db: raw, route,"),
 ("  const notFound = message","  const q = layer('release-batches', 'releaseBatches', raw);\n  const notFound = message"),
 ("db.all('SELECT * FROM card_exceptions WHERE card_seq = ? ORDER BY seq DESC', seq)","q.exceptions(seq)"),
 ("db.get('SELECT * FROM batches WHERE id = ?', id)","q.byId(id)"),
 ("db.get('SELECT * FROM cards WHERE seq = ?', seq)","q.card(seq)",2),
 ("db.get('SELECT manifest FROM review_change_sets WHERE card_seq = ? AND round_id = ?',","q.manifest("),
 (between(rb,"await db.batch([\n      ['INSERT INTO batches","]);"),"await q.create(id, params.id, json, me.id, at);"),
 ("db.all('SELECT * FROM batches WHERE project = ? ORDER BY updated_at DESC, id DESC', params.id)","q.ofProject(params.id)"),
 ("db.all('SELECT version, status, content, by_id, at FROM batch_versions WHERE batch_id = ? ORDER BY version DESC', row.id)","q.versions(row.id)"),
 ("const version = row.version + 1, at = nowIso();\n    "+between(rb,"const [changed] = await db.batch([","]);"),"const changed = await q.update(row, status, json, me.id, nowIso());"),
 (between(rb,"await db.batch([\n      ['INSERT INTO card_exceptions","]);"),"""await q.saveException({ card_seq: card.seq, kind, repo: review.repo || null, from_sha: review.fromSha || null, to_sha: review.toSha || null, round_id: review.roundId || null, reason, details: JSON.stringify(details), by_id: me.id, at },
      (kind === 'emergency' ? (details.on ? '緊急切換' : '解除緊急切換') : '不用重審') + '：' + reason);"""),
 ("db.all(\"SELECT * FROM batches WHERE project = ? AND status != 'cancelled' ORDER BY updated_at DESC, id DESC\", c.project)","q.activeOfProject(c.project)"),
 ("db.all('SELECT * FROM batches WHERE id = ANY(?)', ids)","q.byIds(ids)"),
])
pb=open(S+'project-board.js').read()
go('project-board',"import { layer } from './layer.mjs';\n",[
 ("import * as cardState from './card-state.js';\n".replace('./','../../../../src/'),""),
 ("const query = 'SELECT id, project, name, category, position, color FROM project_statuses';\n",""),
 ("registerProjectBoard({ route, db,","registerProjectBoard({ route, db: raw,"),
 ("  const path = '/api","  const q = layer('project-board', 'projectBoard', raw);\n  const path = '/api"),
 ("db.all(`${query} WHERE project = ? ORDER BY position, id`, project)","q.columns([project])",2),
 ("db.batch(insertColumns(project, defaultColumns))","q.addDefaults(project, defaultColumns)"),
 ("db.get('SELECT board_revision FROM projects WHERE id = ?', project.id)","q.revision(project.id)"),
 (between(pb,"  async function save(","return state(project);\n  }"),"""  async function save(current, by, text, change) {
    if (!await q.edit(current, { at: nowIso(), actor_id: by, text }, change).catch(error => { if (error.code === '23505' || error.cause?.code === '23505') return false; throw error; })) throw conflict();
    return state(current.project);
  }
  const shownBy = (current, column) => ({ project: current.project, category: column.category, id: column.id, isDefault: current.items.find(item => item.category === column.category)?.id === column.id });"""),
 (between(pb,"`新增看板欄位「${column.name}」`, [[","]]);"),"`新增看板欄位「${column.name}」`, board => board.add(column, position).then(() => {}));"),
 (between(pb,"await db.get(\n      \"SELECT 1 FROM cards","=== old.id),\n    )"),"await q.countShown(shownBy(current, old))"),
 (between(pb,"`更新看板欄位「${old.name}」`, [[","]]);"),"`更新看板欄位「${old.name}」`, board => board.update(old.id, column).then(() => {}));"),
 (between(pb,"'調整看板欄位順序', ids.map(","Number(id)]]));"),"'調整看板欄位順序', board => board.order(ids.map(Number)));"),
 (between(pb,"    const fallback = current","...values)).n);"),"    const count = await q.countShown(shownBy(current, old));"),
 (between(pb,"    const statements = target","values]);"),"""    const result = await save(current, args.me.id, `移除看板欄位「${old.name}」`, async board => {
      if (target) await board.moveCards(shownBy(current, old), target.id, nowIso());
      return board.remove(shownBy(current, old));
    });"""),
 ("db.all(`${query} WHERE project = ANY(?) ORDER BY position, id`, ids)","q.columns(ids)"),
 ("db.get(`${query} WHERE project = ? AND id = ?`, card.project, statusId)","q.column(card.project, Number(statusId))"),
 (between(pb,"const [, changes] = await db.batch([","]);\n    if (!changes)"),"if (!await q.moveCard(card, Number(column.id), nowIso()))"),
])
