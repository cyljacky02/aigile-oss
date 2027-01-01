// 誰能看、誰能改流程的對外連線。一般成員只能看；改的只有專案負責人，而且要是人，AI 不能動
import type { Context } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type RequestScope,
} from "../../api.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";

export function connectionAccess({
  ready,
  isKnownProject,
  projectsOf,
  isReadOnly,
  isManager,
  isAdmin,
}: Pick<
  FlowOutsideDeps,
  | "ready"
  | "isKnownProject"
  | "projectsOf"
  | "isReadOnly"
  | "isManager"
  | "isAdmin"
>) {
  /** 網址上的專案。多解碼一次：一直都是這樣，專案編號裡有 % 時才有差 */
  const projectOf = (c: Context) =>
    decodeURIComponent(c.req.param("id") as string);
  function assertIn(me: Person, project: string) {
    if (!isKnownProject(project) || !projectsOf(me).includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
  }
  const canManage = async (
    ctx: Partial<RequestScope>,
    me: Person,
    project: string,
  ) =>
    me.kind === "human" &&
    !isReadOnly(me, project) &&
    (await isManager(ctx, me, project));
  function assertHuman(me: Person) {
    if (me.kind !== "human")
      throw new ApiError(
        403,
        "HUMAN_ONLY",
        "連線、腳本、開關只有專案負責人能在網頁設，AI 不能動；需要新的連線就發 [需確認] 請專案負責人加",
      );
  }
  /** 要改的都先過這裡。回傳專案 */
  async function openToManage(c: Context<ApiEnv>) {
    const project = projectOf(c);
    const me = c.get("me");
    await ready();
    assertIn(me, project);
    assertHuman(me);
    if (!(await canManage(c.get("ctx"), me, project)))
      throw new ApiError(403, "FORBIDDEN", "只有專案負責人能設定連線");
    return project;
  }
  async function assertAdmin(c: Context<ApiEnv>) {
    const me = c.get("me");
    await ready();
    assertHuman(me);
    if (!(await isAdmin(c.get("ctx"), me)))
      throw new ApiError(403, "FORBIDDEN", "只有平台管理員能設定全平台範本");
  }
  return { projectOf, assertIn, canManage, openToManage, assertAdmin };
}
export type ConnectionAccess = ReturnType<typeof connectionAccess>;
