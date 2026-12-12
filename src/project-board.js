// Display columns are separate from the system status used by workflows.
// The source feature is from cyljacky02/aigile-oss v1.1.0, MIT.
import * as cardState from './card-state.js';
const categories = ['待整理', '待處理', '進行中', '受阻', '待確認', '已完成'];
const required = ['待處理', '進行中', '已完成'];
const colors = ['gray', 'indigo', 'blue', 'green', 'amber', 'orange', 'red', 'violet'];
const defaultColors = ['gray', 'indigo', 'blue', 'red', 'amber', 'green'];
const limits = { name: 20, min: 3, max: 12 };
export const defaultColumns = categories.map((category, i) => ({ name: category, category, color: defaultColors[i] }));

function readColumn(raw, invalid) {
  const category = raw?.category;
  if (!categories.includes(category)) throw invalid('請選擇有效的看板類別');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || [...name].length > limits.name || /[\r\n]/.test(name)) throw invalid('欄位名稱須為 1～20 字，不可換行');
  if (categories.includes(name) && name !== category) throw invalid('欄位名稱不能使用其他系統類別的名稱');
  const color = raw.color ?? defaultColors[categories.indexOf(category)];
  if (!colors.includes(color)) throw invalid('請選擇有效的看板顏色');
  return { name, category, color };
}

export function readColumns(raw, invalid) {
  if (!Array.isArray(raw) || raw.length < limits.min || raw.length > limits.max) throw invalid('看板需有 3～12 個欄位');
  const columns = raw.map(column => readColumn(column, invalid));
  if (new Set(columns.map(column => column.name)).size !== columns.length) throw invalid('看板欄位名稱不可重複');
  if (required.some(category => !columns.some(column => column.category === category))) {
    throw invalid('看板需保留待處理、進行中及已完成類別');
  }
  return columns;
}

// Every reason a proposed board would be refused, instead of only the first.
// Same rules as readColumns; problems name the column by position.
export function explainColumns(raw) {
  const problems = [], columns = [];
  const note = (field, message) => problems.push({ field, message });
  if (!Array.isArray(raw)) return { columns, problems: [{ field: 'columns', message: '看板需有 3～12 個欄位' }] };
  if (raw.length < limits.min || raw.length > limits.max) note('columns', '看板需有 3～12 個欄位');
  raw.forEach((column, i) => {
    try { columns.push(readColumn(column, message => new Error(message))); }
    catch (error) { note(`columns[${i}]`, error.message); }
  });
  if (new Set(columns.map(column => column.name)).size !== columns.length) note('columns', '看板欄位名稱不可重複');
  const missing = required.filter(category => !columns.some(column => column.category === category));
  if (missing.length) note('columns', `看板需保留待處理、進行中及已完成類別；缺少：${missing.join('、')}`);
  return { columns, problems };
}

export const boardRules = { categories, required, colors, limits };

export function insertColumns(project, columns) {
  return columns.map(({ name, category, color }, position) => [
    'INSERT INTO project_statuses (project, name, category, position, color) VALUES (?,?,?,?,?) ON CONFLICT (project, name) DO NOTHING',
    [project, name, category, position, color],
  ]);
}

const meta = { categories, required, colors, limits };
const query = 'SELECT id, project, name, category, position, color FROM project_statuses';
const show = ({ id, name, category, position, color }) => ({ id: Number(id), name, category, position: Number(position), color });

function effective(card, columns) {
  return columns.find(column => Number(column.id) === Number(card.status_id) && column.category === card.status)
    || columns.find(column => column.category === card.status);
}

export function registerProjectBoard({ route, db, ApiError, invalid, readJson, nowIso, projectAccess, canManageProject }) {
  const path = '/api/projects/:id/statuses';
  const conflict = () => new ApiError(409, 'CONFLICT', '看板剛被更新，請重新載入後再試');
  const missing = () => new ApiError(404, 'NOT_FOUND', '找不到這個看板欄位');
  async function state(project) {
    let columns = await db.all(`${query} WHERE project = ? ORDER BY position, id`, project);
    if (!columns.length) {
      await db.batch(insertColumns(project, defaultColumns));
      columns = await db.all(`${query} WHERE project = ? ORDER BY position, id`, project);
    }
    const defaultLayout = columns.length === defaultColumns.length && columns.every((column, i) => {
      const standard = defaultColumns[i];
      return column.name === standard.name && column.category === standard.category && column.color === standard.color;
    });
    return { items: columns.map(show), defaultLayout, ...meta };
  }
  async function editor({ ctx, me, params }) {
    const project = await projectAccess(ctx, me, params.id, true);
    if (project.archived) throw new ApiError(409, 'PROJECT_ARCHIVED', '專案已封存');
    await state(project.id);
    // Read the revision before the list. A competing edit after this point invalidates this write.
    const row = await db.get('SELECT board_revision FROM projects WHERE id = ?', project.id);
    return { project: project.id, revision: row.board_revision, ...(await state(project.id)) };
  }
  const find = (items, id) => {
    const item = items.find(column => column.id === Number(id));
    if (!item) throw missing();
    return item;
  };
  async function save({ project, revision }, by, text, statements, check = ['1 = 1', []]) {
    const [condition, args] = check;
    // The project row serializes editors. A failing event assertion rolls back the whole batch.
    try {
      await db.batch([
        ['UPDATE projects SET board_revision = board_revision + 1 WHERE id = ?', [project]],
        ...statements,
        [`INSERT INTO project_events (project_id, at, actor_id, text)
          VALUES (?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM projects WHERE id = ? AND archived = 0 AND board_revision = ?) AND (${condition}) THEN ? ELSE NULL END)`,
        [project, nowIso(), by, project, Number(revision) + 1, ...args, text]],
      ]);
    } catch (error) {
      if (error.code === '23502' || error.code === '23505' || error.code === '40P01' || /constraint failed/i.test(error.message)) throw conflict();
      throw error;
    }
    return state(project);
  }

  route('GET', path, async ({ ctx, me, params }) => {
    const project = await projectAccess(ctx, me, params.id);
    return { ...await state(params.id), canManage: !project.archived && canManageProject(me, params.id) };
  });
  route('POST', path, async args => {
    const current = await editor(args);
    const column = readColumn(await readJson(args.req), invalid);
    readColumns([...current.items, column], invalid);
    const position = Math.max(-1, ...current.items.map(item => item.position)) + 1;
    const result = await save(current, args.me.id, `新增看板欄位「${column.name}」`, [[
      'INSERT INTO project_statuses (project, name, category, position, color) VALUES (?,?,?,?,?)',
      [current.project, column.name, column.category, position, column.color],
    ]]);
    return { __status: 201, ...result };
  });
  route('PATCH', path + '/:sid', async args => {
    const current = await editor(args), old = find(current.items, args.params.sid);
    const body = await readJson(args.req);
    const column = readColumn({ ...old, ...body }, invalid);
    readColumns(current.items.map(item => item.id === old.id ? column : item), invalid);
    if (column.category !== old.category && await db.get(
      "SELECT 1 FROM cards WHERE project = ? AND status = ? AND (status_id = ? OR (? = 1 AND status_id IS NULL)) LIMIT 1",
      current.project, old.category, old.id, Number(current.items.find(item => item.category === old.category)?.id === old.id),
    )) throw new ApiError(409, 'STATUS_NOT_EMPTY', '有卡片的欄位不能改類別');
    return save(current, args.me.id, `更新看板欄位「${old.name}」`, [[
      'UPDATE project_statuses SET name = ?, category = ?, color = ? WHERE project = ? AND id = ?',
      [column.name, column.category, column.color, current.project, old.id],
    ]]);
  });
  route('PUT', path + '/order', async args => {
    const current = await editor(args), { ids } = await readJson(args.req);
    const all = new Set(current.items.map(item => item.id));
    if (!Array.isArray(ids) || ids.length !== all.size || !ids.every(id => all.delete(Number(id)))) {
      throw invalid('ids 須包含專案所有欄位，每個一次');
    }
    return save(current, args.me.id, '調整看板欄位順序', ids.map((id, position) =>
      ['UPDATE project_statuses SET position = ? WHERE project = ? AND id = ?', [position, current.project, Number(id)]]));
  });
  route('DELETE', path + '/:sid', async args => {
    const current = await editor(args), old = find(current.items, args.params.sid);
    const body = await readJson(args.req);
    const remaining = current.items.filter(item => item.id !== old.id);
    const sameCategory = remaining.filter(item => item.category === old.category);
    if (required.includes(old.category) && !sameCategory.length) throw new ApiError(409, 'LAST_REQUIRED', '該類別至少需保留一個看板欄位');
    readColumns(remaining, invalid);
    const fallback = current.items.find(item => item.category === old.category)?.id === old.id;
    const condition = "project = ? AND status = ? AND (status_id = ? OR (? = 1 AND status_id IS NULL))";
    const values = [current.project, old.category, old.id, Number(fallback)];
    const count = Number((await db.get(`SELECT COUNT(*) AS n FROM cards WHERE ${condition}`, ...values)).n);
    const target = body.moveTo == null ? null : find(remaining, body.moveTo);
    if (target && target.category !== old.category) throw invalid('目的欄位須為同一類別');
    if (count && !target) throw new ApiError(409, 'STATUS_NOT_EMPTY', '請先移走此欄位的卡片');
    const statements = target ? [cardState.moveColumn(target.id, nowIso(), [condition, values])] : [];
    statements.push(['DELETE FROM project_statuses WHERE project = ? AND id = ?', [current.project, old.id]]);
    const result = await save(current, args.me.id, `移除看板欄位「${old.name}」`, statements, [`NOT EXISTS (SELECT 1 FROM cards WHERE ${condition})`, values]);
    return { ...result, moved: count };
  });

  async function cardFields(cards) {
    const ids = [...new Set(cards.map(card => card.project))];
    if (!ids.length) return new Map();
    const rows = await db.all(`${query} WHERE project IN (SELECT value FROM json_each(?)) ORDER BY position, id`, JSON.stringify(ids));
    const byProject = new Map(ids.map(id => [id, []]));
    for (const row of rows) byProject.get(row.project).push(row);
    return new Map(cards.map(card => {
      const column = effective(card, byProject.get(card.project));
      return [card.seq, { statusId: column ? Number(column.id) : null, statusName: column?.name ?? card.status }];
    }));
  }
  async function move(card, statusId) {
    const column = await db.get(`${query} WHERE project = ? AND id = ?`, card.project, statusId);
    if (!column || column.category !== card.status) throw invalid('只能選擇同專案、同類別的看板欄位');
    const [, changes] = await db.batch([
      ['UPDATE projects SET board_revision = board_revision WHERE id = ?', [card.project]],
      cardState.moveColumn(Number(column.id), nowIso(), [`seq = ? AND version = ?
        AND EXISTS (SELECT 1 FROM project_statuses WHERE id = ? AND project = cards.project AND category = cards.status)`,
      [card.seq, card.version, Number(column.id)]]),
    ]);
    if (!changes) throw conflict();
    return { statusId: Number(column.id), statusName: column.name };
  }
  return { cardFields, move };
}
