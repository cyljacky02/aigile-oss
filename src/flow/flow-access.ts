// 流程設定誰能看、誰能改
import {
  ApiError,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { FlowPeople } from "./flow-types.ts";

interface Deps extends Pick<FlowPeople, "projectsOf" | "roIn" | "isManager"> {
  /** 唯讀名單、專案角色是快取，用之前要先載入 */
  memberReady(): Promise<unknown>;
  assertWritable(me: Viewer, project: string): Promise<void>;
}

export const flowAccess = ({
  projectsOf,
  roIn,
  isManager,
  memberReady,
  assertWritable,
}: Deps) => {
  const isLead = async (ctx: RequestScope, me: Person, project: string) =>
    !roIn(me, project) && (await isManager(ctx, me, project));
  return {
    memberReady,
    assertWritable,
    assertMember(me: Person, project: string) {
      if (!projectsOf(me).includes(project))
        throw new ApiError(403, "FORBIDDEN", "Project membership required");
    },
    /** 能改整個專案的流程 */
    isLead,
    isHumanLead: async (ctx: RequestScope, me: Person, project: string) =>
      me.kind === "human" && (await isLead(ctx, me, project)),
  };
};
export type FlowAccess = ReturnType<typeof flowAccess>;
