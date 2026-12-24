import { layer } from './layer.mjs';
// Display columns are separate from the system status used by workflows.
// The source feature is from cyljacky02/aigile-oss v1.1.0, MIT.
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

export function insertColumns(project, columns) {
  return columns.map(({ name, category, color }, position) => [
    'INSERT INTO project_statuses (project, name, category, position, color) VALUES (?,?,?,?,?) ON CONFLICT (project, name) DO NOTHING',
    [project, name, category, position, color],
  ]);
}

const meta = { categories, required, colors, limits };
const show = ({ id, name, category, position, color }) => ({ id: Number(id), name, category, position: Number(position), color });

function effective(card, columns) {
  return columns.find(column => Number(column.id) === Number(card.status_id) && column.category === card.status)
    || columns.find(column => column.category === card.status);
}

export function registerProjectBoard({ route, db: raw, ApiError, invalid, readJson, nowIso, projectAccess, canManageProject }) {
  const q = layer('project-board', 'projectBoard', raw);
  const path = '/api/projects/:id/statuses';
  const conflict = () => new ApiError(409, 'CONFLICT', '看板剛被更新，請重新載入後再試');
  const missing = () => new ApiError(404, 'NOT_FOUND', '找不到這個看板欄位');
  async function state(project) {
    let columns = await q.columns([project]);
    if (!columns.length) {
      await q.addDefaults(project, defaultColumns);
      columns = await q.columns([project]);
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
    const row = await q.revision(project.id);
    return { project: project.id, revision: row.board_revision, ...(await state(project.id)) };
  }
  const find = (items, id) => {
    const item = items.find(column => column.id === Number(id));
    if (!item) throw missing();
    return item;
  };
  async function save(current, by, text, change) {
    if (!await q.edit(current, { at: nowIso(), actor_id: by, text }, change).catch(error => { if (error.code === '23505' || error.cause?.code === '23505') return false; throw error; })) throw conflict();
    return state(current.project);
  }
  const shownBy = (current, column) => ({ project: current.project, category: column.category, id: column.id, isDefault: current.items.find(item => item.category === column.category)?.id === column.id });

  route('GET', path, async ({ ctx, me, params }) => {
    const project = await projectAccess(ctx, me, params.id);
    return { ...await state(params.id), canManage: !project.archived && canManageProject(me, params.id) };
  });
  route('POST', path, async args => {
    const current = await editor(args);
    const column = readColumn(await readJson(args.req), invalid);
    readColumns([...current.items, column], invalid);
    const position = Math.max(-1, ...current.items.map(item => item.position)) + 1;
    const result = await save(current, args.me.id, `新增看板欄位「${column.name}」`, board => board.add(column, position).then(() => {}));
    return { __status: 201, ...result };
  });
  route('PATCH', path + '/:sid', async args => {
    const current = await editor(args), old = find(current.items, args.params.sid);
    const body = await readJson(args.req);
    const column = readColumn({ ...old, ...body }, invalid);
    readColumns(current.items.map(item => item.id === old.id ? column : item), invalid);
    if (column.category !== old.category && await q.countShown(shownBy(current, old))) throw new ApiError(409, 'STATUS_NOT_EMPTY', '有卡片的欄位不能改類別');
    return save(current, args.me.id, `更新看板欄位「${old.name}」`, board => board.update(old.id, column).then(() => {}));
  });
  route('PUT', path + '/order', async args => {
    const current = await editor(args), { ids } = await readJson(args.req);
    const all = new Set(current.items.map(item => item.id));
    if (!Array.isArray(ids) || ids.length !== all.size || !ids.every(id => all.delete(Number(id)))) {
      throw invalid('ids 須包含專案所有欄位，每個一次');
    }
    return save(current, args.me.id, '調整看板欄位順序', board => board.order(ids.map(Number)));
  });
  route('DELETE', path + '/:sid', async args => {
    const current = await editor(args), old = find(current.items, args.params.sid);
    const body = await readJson(args.req);
    const remaining = current.items.filter(item => item.id !== old.id);
    const sameCategory = remaining.filter(item => item.category === old.category);
    if (required.includes(old.category) && !sameCategory.length) throw new ApiError(409, 'LAST_REQUIRED', '該類別至少需保留一個看板欄位');
    readColumns(remaining, invalid);
    const count = await q.countShown(shownBy(current, old));
    const target = body.moveTo == null ? null : find(remaining, body.moveTo);
    if (target && target.category !== old.category) throw invalid('目的欄位須為同一類別');
    if (count && !target) throw new ApiError(409, 'STATUS_NOT_EMPTY', '請先移走此欄位的卡片');
    const result = await save(current, args.me.id, `移除看板欄位「${old.name}」`, async board => {
      if (target) await board.moveCards(shownBy(current, old), target.id, nowIso());
      return board.remove(shownBy(current, old));
    });
    return { ...result, moved: count };
  });

  async function cardFields(cards) {
    const ids = [...new Set(cards.map(card => card.project))];
    if (!ids.length) return new Map();
    const rows = await q.columns(ids);
    const byProject = new Map(ids.map(id => [id, []]));
    for (const row of rows) byProject.get(row.project).push(row);
    return new Map(cards.map(card => {
      const column = effective(card, byProject.get(card.project));
      return [card.seq, { statusId: column ? Number(column.id) : null, statusName: column?.name ?? card.status }];
    }));
  }
  async function move(card, statusId) {
    const column = await q.column(card.project, Number(statusId));
    if (!column || column.category !== card.status) throw invalid('只能選擇同專案、同類別的看板欄位');
    if (!await q.moveCard(card, Number(column.id), nowIso())) throw conflict();
    return { statusId: Number(column.id), statusName: column.name };
  }
  return { cardFields, move };
}
