// 推給畫面的即時通知（通道在 live.ts）：只推給連著、而且看得到的人，只帶 ID。內容由各人自己用 API 讀
import { and, eq, ne } from "drizzle-orm";
import type { Actor } from "../gate.ts";
import type { People, Person, RequestScope } from "../api.ts";
import type { Orm } from "../db/client.ts";
import {
  type messages,
  type projects,
  workspace_members,
} from "../db/schema.ts";

type Project = typeof projects.$inferSelect;
type Message = Pick<
  typeof messages.$inferSelect,
  "id" | "project" | "workspace_id" | "created_at"
>;
/** 即時通道 */
export interface LiveHub {
  connectedIds(workspace?: string): string[];
  toPeople(
    ids: string[],
    type: string,
    data?: object,
    workspace?: string,
  ): unknown;
}
interface Deps {
  orm: Orm;
  /** LIVE=0 時沒有 */
  live: LiveHub | null;
  peopleMap(ctx: RequestScope): Promise<People>;
  workspaceOf(item: Person | Project | Message): string;
  isPlatformAdmin(person: Person): boolean;
  findProject(id: string): Project | undefined;
  canDiscover(project: Project, viewer: Person): boolean;
  projectsOf(viewer: Person): string[];
  canSee(viewer: Person, message: Message): Promise<boolean>;
}

export function livePush({
  orm,
  live,
  peopleMap,
  workspaceOf,
  isPlatformAdmin,
  findProject,
  canDiscover,
  projectsOf,
  canSee,
}: Deps) {
  /** 其他工作區的成員 → 角色 */
  async function rolesIn(workspace: string) {
    const rows = await orm
      .select()
      .from(workspace_members)
      .where(
        and(
          eq(workspace_members.workspace_id, workspace),
          ne(workspace_members.role, "removed"),
        ),
      );
    return new Map(rows.map((row) => [row.participant_id, row.role]));
  }
  /** 連著這個工作區、還有資格看的人。權限照他本人發請求時算 */
  async function viewersIn(workspace: string, people: People) {
    const ids = live?.connectedIds(workspace) ?? [];
    if (!ids.length) return [];
    const isHome = workspace === "default";
    const roles = isHome ? null : await rolesIn(workspace);
    const viewers: Actor[] = [];
    for (const id of ids) {
      const person = people.get(id);
      if (person?.status !== "active") continue;
      const isAway = workspaceOf(person) !== workspace;
      if (person.kind === "ai" && isAway) continue;
      const role = roles?.get(person.owner_id || id); // AI 看主人
      const isMember = roles
        ? role !== undefined
        : !isAway && !person.workspace_removed_at;
      if (!isMember && !isPlatformAdmin(person)) continue;
      viewers.push({
        ...person,
        deviceId: null,
        isViewer: true,
        selectedWorkspaceId: workspace,
        ...(roles ? { selectedWorkspaceRole: role || "member" } : {}),
      });
    }
    return viewers;
  }
  const idsOf = (viewers: Actor[]) => viewers.map(({ id }) => id);

  /** recipients：指定要通知的人，看得到的另外再推一次 */
  async function message(
    people: People,
    sent: Message,
    recipients: string[],
    type = "message",
  ) {
    if (!live) return;
    const workspace = workspaceOf(sent);
    const seen: string[] = [];
    for (const viewer of await viewersIn(workspace, people))
      if (await canSee(viewer, sent)) seen.push(viewer.id);
    const data = { id: sent.id, project: sent.project || null };
    live.toPeople(seen, type, data, workspace);
    const asked = recipients.filter((id) => seen.includes(id));
    if (asked.length)
      live.toPeople(asked, "notify", { messageId: sent.id }, workspace);
  }
  /** 推給專案裡的人 */
  async function toProject(
    ctx: RequestScope,
    id: string,
    type: string,
    data: object,
  ) {
    const project = findProject(id);
    if (!live || !project) return;
    const workspace = workspaceOf(project);
    const viewers = await viewersIn(workspace, await peopleMap(ctx));
    const inside = viewers.filter(
      (viewer) =>
        canDiscover(project, viewer) && projectsOf(viewer).includes(id),
    );
    live.toPeople(idsOf(inside), type, data, workspace);
  }
  /** 推給這個工作區的人 */
  async function toWorkspace(
    ctx: RequestScope,
    workspace: string,
    type: string,
    who: (viewer: Actor) => boolean = () => true,
  ) {
    if (!live) return;
    const viewers = await viewersIn(workspace, await peopleMap(ctx));
    live.toPeople(idsOf(viewers.filter(who)), type, {}, workspace);
  }
  return {
    message,
    toProject,
    card: (ctx: RequestScope, cardId: string, project: string) =>
      toProject(ctx, project, "card", { cardId }),
    /** 專案或成員有變。AI 沒有畫面要更新 */
    projects: (ctx: RequestScope, me: Person) =>
      toWorkspace(
        ctx,
        workspaceOf(me),
        "projects",
        ({ kind }) => kind === "human",
      ),
    creationRequests: (ctx: RequestScope, me: Person) =>
      toWorkspace(ctx, workspaceOf(me), "project-creation-requests"),
  };
}
