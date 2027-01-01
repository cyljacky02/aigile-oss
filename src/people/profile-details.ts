// GET /api/me 多帶的內容。人：專案角色、登入方式；AI：六題設定、授權、程式庫、流程
import type { aiGrants } from "../ai/ai-grants.ts";
import type { Actor } from "../login/authentication.ts";
import type { People, RequestScope } from "../api.ts";
import type { Orm } from "../db/client.ts";
import type { FileTtl } from "../files/file-ttl.ts";
import type { flowSettings } from "../flow/settings/flow-settings.ts";
import { isSetupPending } from "./my-profile.ts";
import type { PermissionLists } from "../access/permission-lists.ts";
import { isoOrNull, settingsOf } from "./person-view.ts";
import type { projectRepositories } from "../projects/project-repositories.ts";
import type { readOnlyRules } from "../access/read-only.ts";
import {
  adminOf,
  type Someone,
  workspaceOf,
} from "../access/workspace-admins.ts";

interface Deps {
  orm: Orm;
  /** 專案、角色、唯讀名單是快取，要先載入 */
  ready(): Promise<unknown>;
  projectsOf(me: Someone): string[];
  projectsReadOnlyFor: ReturnType<typeof readOnlyRules>["projectsReadOnlyFor"];
  rolesOf: PermissionLists["rolesOf"];
  hoursFor: FileTtl["hoursFor"];
  boardLimit: number;
  readGrants: ReturnType<typeof aiGrants>["read"];
  readRepositories: ReturnType<typeof projectRepositories>["readFor"];
  readWorkflows: ReturnType<typeof flowSettings>["forProjects"];
}
/** 驗證後的人：還有登入方式，和是不是還在用預設帳密 */
type Me = Someone &
  Partial<Pick<Actor, "authKind" | "loginProvider" | "deviceId">> & {
    mustChangeCredentials?: true;
  };

export function profileDetails({
  orm,
  ready,
  projectsOf,
  projectsReadOnlyFor,
  rolesOf,
  hoursFor,
  boardLimit,
  readGrants,
  readRepositories,
  readWorkflows,
}: Deps) {
  const ofAi = async (me: Me) => ({
    settings: settingsOf(me),
    grants: await readGrants(me),
    repos: await readRepositories(me),
    projectWorkflows: await readWorkflows(projectsOf(me)),
  });
  async function ofHuman(me: Me, people: People) {
    const { authKind, loginProvider, deviceId, mustChangeCredentials } = me;
    const isNewSite = adminOf.is(people, me) && (await isSetupPending(orm));
    return {
      projectRoles: rolesOf(me),
      authKind,
      loginProvider,
      deviceId,
      ...(mustChangeCredentials ? { mustChangeCredentials } : {}), // 網頁只顯示改帳密
      ...(isNewSite ? { setupWizard: true } : {}),
    };
  }
  return async (_ctx: RequestScope, me: Me, people: People) => {
    await ready();
    const shared = {
      readOnlyIn: projectsReadOnlyFor(me),
      isOnline: true,
      expiresAt: isoOrNull(me.token_expires_at),
      fileTtlHours: await hoursFor(workspaceOf(me)),
      boardLimit,
    };
    const own = await (me.kind === "human" ? ofHuman(me, people) : ofAi(me));
    return { shared, own };
  };
}
