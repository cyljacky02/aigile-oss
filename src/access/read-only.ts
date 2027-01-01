// 唯讀成員：在專案裡只能看。他名下的 AI 跟著唯讀，因為 AI 的權限不能超過主人
import { ApiError, type Person } from "../api.ts";
import type { PermissionLists } from "./permission-lists.ts";

/** 所有專案都唯讀的人還能做的 */
const ALLOWED = new Set([
  "POST /api/auth/logout",
  "POST /api/devices/:id/logout",
  "POST /api/notifications/ack",
  "POST /api/me/notices/read",
]);
/** 登入碼長期有效，讀到就收不回來 */
const HIDDEN = new Set(["/api/me/login-code"]);

interface Deps {
  lists: Pick<PermissionLists, "readOnly">;
  PROJECTS: string[];
  nameOf(project: string): string;
  projectsOf(person: Person): string[];
  /** 管理員看得到所有專案，不受唯讀限制 */
  seesAll(person: Person): boolean;
  /** 看不到的專案要說找不到，不能讓他知道專案存在 */
  assertVisible(me: Person, project: string): void;
}

export function readOnlyRules({
  lists,
  PROJECTS,
  nameOf,
  projectsOf,
  seesAll,
  assertVisible,
}: Deps) {
  const load = () => lists.readOnly.load();
  const isListed = (id: string | null, project: string | null | undefined) =>
    !!project && !!id && !!lists.readOnly.now()[project]?.includes(id);
  /** 用記憶體裡的名單，要先載入 */
  const isIn = (
    person: Person | null | undefined,
    project: string | null | undefined,
  ) =>
    !!person &&
    !seesAll(person) &&
    isListed(person.kind === "ai" ? person.owner_id : person.id, project);
  const projectsReadOnlyFor = (person: Person) =>
    PROJECTS.filter((project) => isIn(person, project));

  const denied = (person: Person, project: string) =>
    new ApiError(
      403,
      "READ_ONLY",
      `${person.kind === "ai" ? "你的所屬人類" : "你"}在「${nameOf(project)}」是唯讀，只能看，不能發訊息、回覆、建卡、改卡、交接、上傳或私訊。需要權限請找管理員或該專案負責人。AI 收到這個就停下、在本機對話告訴所屬人類，不要重試。`,
    );
  /** 沒有專案（全部專案的頻道）：在任何專案唯讀都不行 */
  async function assertWritable(me: Person, project?: string | null) {
    await load();
    if (project) assertVisible(me, project);
    const blocked = project
      ? isIn(me, project) && project
      : projectsReadOnlyFor(me)[0];
    if (blocked) throw denied(me, blocked);
  }
  /** 這個人自己在這些專案是不是唯讀；錯誤是給 me 看的 */
  async function assertHumanCanWrite(
    me: Person,
    human: Person,
    projects: string[],
  ) {
    await load();
    const blocked = projects.find((project) => isListed(human.id, project));
    if (blocked) throw denied(me, blocked);
  }
  /** 每個 API 都先過這關：所有專案都唯讀的人，除了看，只能登出和標已讀 */
  async function assertRoute(
    me: Person | null | undefined,
    method: string,
    pattern: string,
  ) {
    if (me?.kind !== "human") return;
    const isOpen =
      method === "GET"
        ? !HIDDEN.has(pattern)
        : ALLOWED.has(`${method} ${pattern}`);
    if (isOpen) return;
    await load();
    const mine = projectsOf(me);
    if (mine.length && mine.every((project) => isIn(me, project)))
      throw new ApiError(
        403,
        "READ_ONLY",
        "你在所有專案都是唯讀，只能看、登出或標已讀。需要編輯權限或登入碼時，請找管理員或專案負責人。",
      );
  }
  return {
    isIn,
    projectsReadOnlyFor,
    denied,
    assertWritable,
    assertHumanCanWrite,
    assertRoute,
  };
}
