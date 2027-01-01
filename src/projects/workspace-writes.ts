// 次工作區的寫入：這個部署有開、而且啟用記錄還對得上才行
import { ApiError } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { workspaceActivationMatches } from "./workspace-activation.ts";

/** server.js 給的；null 是測試用的部署，不限制 */
export interface WorkspaceDeployment {
  /** 可以選其他工作區 */
  selection: boolean;
  /** 啟用記錄；鎖斷了會變，所以每次都重讀 */
  readonly claimActivation: string | null;
  withinWorkspaceWrite?<Result>(work: () => Promise<Result>): Promise<Result>;
}

export function workspaceWrites(
  orm: Orm,
  deployment: WorkspaceDeployment | null,
) {
  const isActive = () =>
    workspaceActivationMatches(orm, deployment?.claimActivation);
  /** 會登記專案代號、網址的寫入 */
  async function withClaimWrite<Result>(work: () => Promise<Result>) {
    if (!deployment?.claimActivation) return work();
    if (!(await isActive()))
      throw new ApiError(
        503,
        "CLAIMS_REACTIVATION_REQUIRED",
        "次工作區寫入需重新啟用",
      );
    return deployment.withinWorkspaceWrite!(work); // 有啟用記錄就一定有
  }
  async function withWorkspaceWrite<Result>(
    workspace: string,
    work: () => Promise<Result>,
  ) {
    if (!deployment || workspace === "default") return work();
    const { selection, claimActivation, withinWorkspaceWrite } = deployment;
    if (!selection || !claimActivation || !withinWorkspaceWrite)
      throw new ApiError(
        403,
        "WORKSPACE_NOT_SUPPORTED",
        "此部署的次工作區僅供讀取",
      );
    return withClaimWrite(work);
  }
  return {
    isActive,
    withClaimWrite,
    withWorkspaceWrite,
    /** 看得到其他工作區 */
    hasOthers: !deployment || deployment.selection,
    /** 代號一建立就要登記 */
    mustFixCodes: !!deployment?.claimActivation,
    /** 其他工作區現在可以寫入 */
    isSecondaryReady: async () =>
      !deployment || (deployment.selection && (await isActive())),
  };
}
