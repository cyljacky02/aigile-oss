// 跟 AI 討論流程要用的相依項目，core.ts 給
import type { Person, Statement, Viewer } from "../../api.ts";
import type { ToolCall } from "./flow-ai-reply.ts";
import type { SessionDeps } from "./flow-ai-session.ts";
import type { FlowDefinition, FlowPeople } from "../flow-types.ts";

/** 專案連好的一個模型 */
export interface UsableModel {
  connectionId: string;
  name: string;
  kindLabel: string;
  model: string;
}
/** cloud-ai.ts 給這裡用的 */
export interface CloudModels {
  usableModels(project: string): Promise<UsableModel[]>;
  /** 會先提交前面寫的，等模型時不佔著資料庫 */
  complete(
    project: string,
    request: {
      connectionId: string;
      model: string;
      system: string;
      convo: { role: "user" | "assistant"; text: string }[];
      tools: { name: string; description: string; schema: object }[];
      maxOut: number;
    },
  ): Promise<{ text?: string; calls?: ToolCall[]; tokens?: number }>;
}
export interface FlowAiDeps extends FlowPeople, SessionDeps {
  db: { batch(statements: Statement[]): Promise<number[]> };
  /** 內容是 null 時回 null；max 是最多幾個位元組 */
  readJson(req: Request, max?: number): Promise<Record<string, unknown> | null>;
  assertWritable(me: Viewer, project: string): Promise<void>;
  /** 專案 → 自訂角色 */
  roleDefsMap(): Promise<
    Record<string, { key: string; status?: string }[] | undefined>
  >;
  /** 內建角色的代號 */
  builtinRoles: string[];
  v2On(project: string): Promise<boolean>;
  workflowRead(project: string): Promise<FlowDefinition>;
  cloud(): CloudModels;
  writeDm(message: {
    human: Person;
    ai: Person;
    from: string;
    project: string;
    requestId: string;
    text: string;
  }): Promise<unknown>;
}
