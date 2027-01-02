// 誰在哪些專案、看得到哪些。用記憶體裡的專案清單，要先載入
import { ApiError, invalid } from "../api.ts";
import type { Project } from "../projects/project-names.ts";
import type { ProjectRows } from "../projects/project-rows.ts";
import {
  isPlatformAdmin,
  isWorkspaceAdmin,
  type Who,
  workspaceOf,
} from "./workspace-admins.ts";

/** 拆好的留著：一則訊息要看每個成員在哪些專案，很多人在一樣的專案 */
const lists = new Map<string, readonly string[]>();
const MAX_LISTS = 5_000;
function split(projects: string | null | undefined) {
  const text = projects ?? "";
  let ids = lists.get(text);
  if (!ids) {
    ids = text
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (lists.size >= MAX_LISTS) lists.clear();
    lists.set(text, ids);
  }
  return ids;
}

export function projectVisibility({
  PROJECTS,
  rows,
  find,
}: Pick<ProjectRows, "PROJECTS" | "rows" | "find">) {
  const inWorkspace = (workspace: string) =>
    rows().filter((project) => workspaceOf(project) === workspace);
  /** 工作區 → 沒封存的。發一則訊息要看每個連著的人，所以留著；專案清單重讀時是新的陣列，就重算 */
  const openLists = new WeakMap<object, Map<string, readonly string[]>>();
  function openIn(workspace: string) {
    const all = rows();
    let lists = openLists.get(all);
    if (!lists) openLists.set(all, (lists = new Map()));
    let ids = lists.get(workspace);
    if (!ids) {
      ids = inWorkspace(workspace)
        .filter(({ archived }) => !archived)
        .map(({ id }) => id);
      lists.set(workspace, ids);
    }
    return ids;
  }
  /**
   * 管理員發出請求時，能存取全部專案。成員表裡的人沒有 isViewer，
   * 所以名單、@ 提及、指派、通知仍只看實際加入的專案
   */
  const inherits = (person: Who) =>
    person?.isViewer === true &&
    person.kind === "human" &&
    (isPlatformAdmin(person) || isWorkspaceAdmin(person));

  // ---------- 他的專案，不含封存的 ----------
  /** 自己加入的。沒有欄位值（舊資料）是所有專案；空字串是一個都沒有，只看得到「全部專案」 */
  function joined(person: Who) {
    const isAi = person?.kind === "ai";
    const workspace =
      person?.selectedWorkspaceId || (isAi ? workspaceOf(person) : null);
    const open = workspace ? openIn(workspace) : PROJECTS;
    const projects = person?.projects;
    if (projects === undefined || projects === null) return [...open];
    return split(projects).filter((id) => open.includes(id));
  }
  /** 能存取的：加入的；管理員是全部 */
  const accessible = (person: Who) =>
    person && inherits(person)
      ? [...openIn(workspaceOf(person))]
      : joined(person);
  /** 不指定專案的清單要列哪些：加入的，加上網頁正開著、有管理權但沒加入的那一個 */
  function shown(me: Who) {
    const mine = joined(me);
    const also = me?.also;
    return also && !mine.includes(also) && accessible(me).includes(also)
      ? [...mine, also]
      : mine;
  }
  const projectsOf = Object.assign(accessible, { joined, shown });
  /** 有他不在的專案：只看得到自己專案的，和發給全部專案的 */
  function isolatedFrom(me: Who) {
    if (!me || me.kind === "system") return false;
    const mine = new Set(projectsOf(me));
    return PROJECTS.some((id) => !mine.has(id));
  }

  // ---------- 同上，包含封存的 ----------
  const joinedList = (
    person: { projects?: string | null } | null | undefined,
  ) => [...split(person?.projects)];
  const listOf = (person: Who) =>
    inherits(person)
      ? inWorkspace(workspaceOf(person)).map(({ id }) => id)
      : joinedList(person);

  // ---------- 看不看得到一個專案 ----------
  const isNear = (me: Who, id: string) =>
    workspaceOf(find(id)) === workspaceOf(me);
  /** 同一個工作區；私人專案還要是成員 */
  const canDiscover = (
    project: Project | undefined,
    me: Who,
  ): project is Project =>
    !!project &&
    workspaceOf(project) === workspaceOf(me) &&
    (project.visibility !== "private" || listOf(me).includes(project.id));
  /** 批次改成員時，不能藉此加入看不到的專案，也不能順手清掉既有資格 */
  const isHidden = (me: Who, id: string) => !canDiscover(find(id), me);
  function requireDiscoverable(project: Project | undefined, me: Who) {
    if (!canDiscover(project, me))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    return project;
  }

  // ---------- 讀輸入 ----------
  function readProjects(value: unknown) {
    if (!Array.isArray(value))
      throw invalid('projects 需為陣列，例如 ["預設專案"]');
    const ids = new Set(value.map((id) => String(id).trim()));
    if (!ids.size || [...ids].some((id) => !PROJECTS.includes(id)))
      throw invalid("projects 至少選一個，而且要是你看得到的專案編號");
    return PROJECTS.filter((id) => ids.has(id)); // 固定順序
  }
  /** ?project= 指的專案：代號、mine（我加入的）或沒帶。null 是不用限制 */
  function projectsIn(value: string | null | undefined, me: Who) {
    if (!value && !inherits(me)) return null;
    let ids: string[];
    if (!value) ids = shown(me);
    else if (value === "mine") ids = joined(me);
    else if (PROJECTS.includes(value)) {
      requireDiscoverable(find(value), me);
      ids = [value];
    } else throw invalid("project 須為可見專案或 mine");
    return ids.length === PROJECTS.length ? null : ids;
  }

  return {
    inherits,
    projectsOf,
    isolatedFrom,
    joinedList,
    listOf,
    isNear,
    isHidden,
    canDiscover,
    requireDiscoverable,
    readProjects,
    projectsIn,
    /** 跨專案角色自動加入的：這個工作區沒封存、不是私人的 */
    openProjects: (workspace: string) =>
      inWorkspace(workspace)
        .filter(
          ({ archived, visibility }) => !archived && visibility !== "private",
        )
        .map(({ id }) => id),
  };
}
export type ProjectVisibility = ReturnType<typeof projectVisibility>;
