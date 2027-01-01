// 誰是管理員、在哪個工作區。只看傳進來的人，不讀資料庫
import type { People, Person } from "../api.ts";
import type { Actor } from "../gate.ts";

/** 成員表裡的人，或發出請求的人（多了目前的工作區，和是不是本人） */
export type Someone = Person &
  Partial<
    Pick<
      Actor,
      "isViewer" | "also" | "selectedWorkspaceId" | "selectedWorkspaceRole"
    >
  >;
type Maybe<Item> = Item | null | undefined;
/** 只要有判斷用得到的欄位 */
export type Who = Maybe<Partial<Someone>>;

/** 人看目前選的工作區；專案、訊息看自己的 */
export const workspaceOf = (
  item: Maybe<{ workspace_id?: string | null; selectedWorkspaceId?: string }>,
) => item?.selectedWorkspaceId || item?.workspace_id || "default";

const isActiveHuman = (person: Who): person is Partial<Someone> =>
  person?.kind === "human" && person.status === "active";
/** 在目前的工作區是管理員 */
export const isWorkspaceAdmin = (person: Who) =>
  isActiveHuman(person) &&
  (person.selectedWorkspaceRole
    ? person.selectedWorkspaceRole === "admin"
    : Number(person.is_admin) === 1);
export const isPlatformAdmin = (person: Who) =>
  isActiveHuman(person) && person.platform_role === "admin";

/** 預設工作區的管理員，可以有好幾位。都沒標記（舊備份）才退回最早加入的人 */
export function adminsOf(people: People) {
  const humans = [...people.values()].filter(
    (person) => isActiveHuman(person) && !person.workspace_removed_at,
  );
  const marked = humans.filter(({ is_admin }) => Number(is_admin) === 1);
  if (marked.length) return marked;
  return humans
    .sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    )
    .slice(0, 1);
}
/** 代表大家的那一位，顯示名字、通知用 */
const firstAdmin = (people: People) => adminsOf(people)[0] ?? null;
export const adminOf = Object.assign(firstAdmin, {
  /** 這個人是不是任一位管理員 */
  is: (people: People, person: Maybe<Someone>) => {
    if (!person) return false;
    return person.selectedWorkspaceRole
      ? isWorkspaceAdmin(person)
      : adminsOf(people).some(({ id }) => id === person.id);
  },
  ids: (people: People) => new Set(adminsOf(people).map(({ id }) => id)),
});
