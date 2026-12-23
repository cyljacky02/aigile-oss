const cardTypes = new Set(['工作', '阻塞']);
export const versionTitle = /^v?(\d+\.\d+\.\d+(?:-[a-z\d]+(?:[.-][a-z\d]+)*)?)(?:\s|$)/i;
const finished = new Set(['已完成', '已封存']);

export function createCardReleases({ db, nowIso, ApiError, invalid, load, pub, projectsOf, assertWritable, requireEdit }) {
  const conflict = message => new ApiError(409, 'CARD_RELEASE_CONFLICT', message);
  const ref = row => ({ cardId: pub(row), title: row.title, status: row.status });
  const stampedRelease = row => row.is_release === 1;
  const choices = project => db.all(`SELECT seq, project, proj_no, title, status FROM cards
    WHERE project = ? AND is_release = 1 AND status <> '已取消' ORDER BY seq DESC`, project);
  const members = row => db.all(`SELECT c.seq, c.project, c.proj_no, c.title, c.status, c.version,
      p.seq AS parent_seq, p.proj_no AS parent_no, p.title AS parent_title, p.status AS parent_status
    FROM cards c LEFT JOIN cards p ON p.seq = c.parent_seq AND p.project = c.project AND p.is_release = 0
    WHERE c.release_card_seq = ? AND c.project = ? ORDER BY c.seq DESC`, row.seq, row.project);
  async function listing(row) {
    if (!stampedRelease(row)) return null;
    const linked = await members(row);
    return {
      total: linked.length,
      completed: linked.filter(card => finished.has(card.status)).length,
      cards: linked.map(card => ({
        ...ref(card),
        parent: card.parent_seq ? ref({
          seq: card.parent_seq, project: card.project, proj_no: card.parent_no,
          title: card.parent_title, status: card.parent_status,
        }) : null,
      })),
    };
  }
  async function detail(row) {
    const selected = row.release_card_seq
      ? await db.get('SELECT * FROM cards WHERE seq = ? AND project = ? AND is_release = 1', row.release_card_seq, row.project)
      : null;
    return { isRelease: stampedRelease(row), release: selected ? ref(selected) : null, releaseContents: await listing(row) };
  }
  async function options(me, row) {
    if (!projectsOf(me).includes(row.project)) throw new ApiError(404, 'NOT_FOUND', '找不到卡片');
    return { items: (await choices(row.project)).filter(c => c.seq !== row.seq).map(ref) };
  }
  const lock = (project, at) => [
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ['lock:card_release:' + project, at],
  ];
  function assertCanMove(row) {
    if (row.is_release || row.release_card_seq) throw conflict('請先解除上線版本或版本卡標記，再變更專案或卡片類型');
  }
  async function update(me, row, body) {
    if (!projectsOf(me).includes(row.project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '只有專案成員可以修改上線版本');
    await assertWritable(me, row.project);
    requireEdit(me, row);
    if (!cardTypes.has(row.type)) throw invalid('只有工作和阻塞卡可設定上線版本');
    if (!Number.isInteger(body.version) || body.version !== row.version) throw conflict('卡片剛被修改，請重新讀取');
    const setsMarker = body.isRelease !== undefined;
    if (setsMarker === (body.releaseCardId !== undefined)) throw invalid('一次只可設定版本卡標記或上線版本');
    let target = null;
    if (setsMarker) {
      if (typeof body.isRelease !== 'boolean') throw invalid('isRelease 要帶布林值');
      if (body.isRelease && (!versionTitle.test(row.title.trim()) || row.release_card_seq)) {
        throw invalid('版本卡需要版本號作為標題，且不能已歸屬另一張版本卡');
      }
      if (stampedRelease(row) === body.isRelease) return detail(row);
    } else {
      if (stampedRelease(row)) throw invalid('版本卡不能歸屬另一張版本卡');
      if (body.releaseCardId !== null) {
        if (typeof body.releaseCardId !== 'string' || !body.releaseCardId.trim()) throw invalid('releaseCardId 要帶版本卡卡號或 null');
        target = await load(body.releaseCardId, me);
        if (target.seq === row.seq || target.project !== row.project || !stampedRelease(target) || target.status === '已取消') {
          throw invalid('請選同專案且未取消的版本卡');
        }
      }
      if ((target?.seq ?? null) === row.release_card_seq) return detail(row);
    }
    const at = nowIso();
    const guard = `seq = ? AND project = ? AND version = ?${target
      ? " AND EXISTS (SELECT 1 FROM cards WHERE seq = ? AND project = ? AND is_release = 1 AND status <> '已取消')"
      : setsMarker && !body.isRelease
        ? ' AND NOT EXISTS (SELECT 1 FROM cards WHERE release_card_seq = ?)'
        : ''}`;
    const guardArgs = [row.seq, row.project, row.version, ...(target ? [target.seq, row.project] : setsMarker && !body.isRelease ? [row.seq] : [])];
    const message = setsMarker ? (body.isRelease ? '標為版本卡' : '取消版本卡標記')
      : target ? `上線版本改為 ${pub(target)}` : '移除上線版本';
    const changes = await db.batch([
      lock(row.project, at),
      ...[row, target].filter(Boolean).sort((a, b) => a.seq - b.seq).map(card =>
        ['UPDATE cards SET version = version WHERE seq = ?', [card.seq]]),
      [`INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM cards WHERE ${guard})`,
      [row.seq, at, me.id, me.kind === 'human' ? '網頁' : 'API', message, ...guardArgs]],
      [`UPDATE cards SET ${setsMarker ? 'is_release' : 'release_card_seq'} = ?,
        updated_at = ?, version = version + 1 WHERE ${guard}`,
      [setsMarker ? Number(body.isRelease) : target?.seq ?? null, at, ...guardArgs]],
    ]);
    if (!changes.at(-1)) throw conflict('卡片已變更，或版本仍有卡片，請重新讀取');
    return detail(await load(pub(row), me));
  }
  async function scheduleGroup(me, row, version, parentLock) {
    if (!projectsOf(me).includes(row.project)) throw new ApiError(403, 'PROJECT_FORBIDDEN', '只有專案成員可以修改上線版本');
    await assertWritable(me, row.project);
    requireEdit(me, row);
    if (row.version !== version || !row.release_card_seq || row.is_release) throw conflict('請重新讀取並確認母卡的上線版本');
    const at = nowIso();
    const family = `WITH RECURSIVE descendants(seq) AS (
      SELECT seq FROM cards WHERE project = ? AND parent_seq = ?
      UNION
      SELECT c.seq FROM cards c JOIN descendants d ON d.seq = c.parent_seq WHERE c.project = ?
    ), eligible AS (
      SELECT c.seq, c.version FROM cards c JOIN descendants d ON d.seq = c.seq
      WHERE c.seq <> ? AND c.type IN ('工作', '阻塞') AND c.is_release = 0 AND c.status <> '已取消'
        AND (c.release_card_seq IS NULL OR c.release_card_seq <> ?)
    )`;
    const familyArgs = [row.project, row.seq, row.project, row.seq, row.release_card_seq];
    const [target, cards] = await Promise.all([
      db.get("SELECT * FROM cards WHERE seq = ? AND project = ? AND is_release = 1 AND status <> '已取消'", row.release_card_seq, row.project),
      db.all(`${family} SELECT c.* FROM cards c JOIN eligible e ON e.seq = c.seq`, ...familyArgs),
    ]);
    if (!target) throw conflict('這個版本已無法選用');
    for (const card of cards) requireEdit(me, card);
    if (!cards.length) return { updated: 0 };
    const guard = `EXISTS (SELECT 1 FROM cards WHERE seq = ? AND version = ?)
      AND EXISTS (SELECT 1 FROM cards WHERE seq = ? AND is_release = 1 AND status <> '已取消')
      AND (SELECT COUNT(*) FROM eligible) = ?
      AND NOT EXISTS (SELECT 1 FROM eligible WHERE (CAST(seq AS TEXT) || ':' || CAST(version AS TEXT)) <> ALL(?))`;
    const guardArgs = [row.seq, row.version, target.seq, cards.length, cards.map(c => `${c.seq}:${c.version}`)];
    const changes = await db.batch([
      parentLock(row.project, at),
      lock(row.project, at),
      ['UPDATE cards SET version = version WHERE seq = ANY(?)',
        [[row.seq, target.seq, ...cards.map(c => c.seq)]]],
      [`${family} INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT seq, ?, ?, ?, ? FROM eligible WHERE ${guard}`,
        [...familyArgs, at, me.id, me.kind === 'human' ? '網頁' : 'API', `上線版本改為 ${pub(target)}`, ...guardArgs]],
      [`${family} UPDATE cards SET release_card_seq = ?, updated_at = ?, version = version + 1
        WHERE seq IN (SELECT seq FROM eligible) AND ${guard}`,
        [...familyArgs, target.seq, at, ...guardArgs]],
    ]);
    if (!changes.at(-1)) throw conflict('子卡或上線版本已變更，請重新讀取');
    return { updated: changes.at(-1) };
  }
  return { assertCanMove, detail, options, scheduleGroup, update };
}
