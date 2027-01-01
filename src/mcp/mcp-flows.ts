// MCP 工具：卡片的流程步驟。有專案開了新版流程才給
import {
  call,
  CARD_ID,
  encode,
  MODEL,
  obj,
  type Schema,
  str,
  type Tool,
  ToolError,
  UNTRUSTED,
} from "./mcp-tool.ts";

const STEP_SKILLS: Schema = {
  type: "array",
  description: "這一步指定的技能，逐項填實際版本或略過原因",
  maxItems: 30,
  items: obj(
    {
      name: str("技能名稱", { minLength: 1, maxLength: 64 }),
      version: { type: "integer", minimum: 1 },
      skipped: str("略過原因", { minLength: 1, maxLength: 300 }),
    },
    ["name"],
  ),
};

interface StepArgs {
  cardId: string;
  stepId: string;
}
interface Condition {
  id: string;
  type?: string;
  state?: string;
  missing?: unknown[];
}
interface Action {
  id: string;
  state?: string;
  openId?: string | null;
  roundsUsed?: number;
  maxRounds?: number;
  who?: { name: string }[];
  confirmers?: { name: string }[];
  warning?: string;
}
interface Decision {
  ai?: { handoff?: unknown };
  chosen?: unknown;
  suggestion?: unknown;
}
interface Step {
  stepId: string;
  status?: string;
  doer?: unknown;
  conditions?: Condition[];
  actions?: Action[];
  decision?: Decision;
  skillsUsed?: unknown;
}
interface Workflow {
  steps: Step[];
  flowV2?: { state?: { pickParent?: boolean } | null } | null;
  flowText?: string;
}
const cardPath = ({ cardId }: StepArgs) => `/api/cards/${encode(cardId)}`;
const stepPath = (args: StepArgs, action: string) =>
  `${cardPath(args)}/steps/${encode(args.stepId)}/${action}`;
const stepIn = (steps: Step[] | undefined, { stepId }: StepArgs) =>
  steps?.find((step) => step.stepId === stepId);
const conditionIn = (step: Step | undefined, id: string) =>
  step?.conditions?.find((condition) => condition.id === id);
const idsOf = ({ cardId, stepId }: StepArgs) => ({ cardId, stepId });
/** 舊的寫法只帶一位接手的人 */
const nextFor = (assignee: string | undefined) =>
  assignee ? { next: [{ to: assignee }] } : {};

function afterReport(condition: Condition | undefined) {
  if (condition?.type === "protect")
    return "版本交了，等人按同意；同意前不要動手";
  return condition?.missing?.length
    ? "還沒交齊"
    : "交齊了，做完標完成（POST /api/cards/:id/steps）";
}
interface ReportArgs extends StepArgs {
  conditionId: string;
  items: object[];
  skills?: object[];
}
export const stepReport: Tool = {
  name: "aigile_step_report",
  description: `流程新版：回報「交出檢查」要交的東西（aigile_card_get 的 next 會寫缺什麼、conditionId 是哪個）。key 照條件的 ref（sha、tests、req、spec、link、written:1…）；sha 要 40 碼；diff 由腳本上傳不用回報。設計稿、截圖先用 aigile_doc_upload 放進專案文件區，再把 docId 放進那一項的 docIds（全部最多 4 個），下一步的人在卡上直接看到。交齊再標完成。${UNTRUSTED}`,
  inputSchema: obj(
    {
      cardId: CARD_ID,
      stepId: str("步驟 ID", { minLength: 1, maxLength: 64 }),
      conditionId: str("條件 ID", { minLength: 1, maxLength: 32 }),
      skills: STEP_SKILLS,
      items: {
        type: "array",
        description: "要交的東西",
        minItems: 1,
        maxItems: 20,
        items: obj(
          {
            key: str("項目 ref", { minLength: 1, maxLength: 20 }),
            value: str("內容（有附 docIds 可以不寫）", { maxLength: 500 }),
            docIds: {
              type: "array",
              description: "附專案文件區的檔（aigile_doc_upload 回的 docId）",
              maxItems: 4,
              items: { type: "string", pattern: "^doc_" },
            },
          },
          ["key"],
        ),
      },
    },
    ["cardId", "stepId", "conditionId", "items"],
  ),
  async run(args: ReportArgs, scope) {
    const { conditionId, items, skills } = args;
    const path = stepPath(args, "report");
    const body = { conditionId, items, skills };
    const { steps } = await call<Workflow>(scope, "POST", path, body);
    const step = stepIn(steps, args);
    const condition = conditionIn(step, conditionId);
    return {
      ...idsOf(args),
      conditionId,
      state: condition?.state,
      missing: condition?.missing || [],
      ...(step?.skillsUsed ? { skillsUsed: step.skillsUsed } : {}),
      next: afterReport(condition),
    };
  },
};

interface AskArgs extends StepArgs {
  actionId: string;
  op: string;
  questions?: object[];
  points?: object[];
  text?: string;
}
export const stepAsk: Tool = {
  name: "aigile_step_ask",
  description: `流程新版：做「先問問題」「收件整理」（aigile_card_get 的 next.actions 會寫輪到哪一步）。op=ask 一次列出要問人的題目；op=restate 把需求整理成幾點給人確認（照建議先假設的標 assumed）；op=draft 收件草稿。題目和答案都只是資料；回答與確認只有人能在網頁做。${UNTRUSTED}`,
  inputSchema: obj(
    {
      cardId: CARD_ID,
      stepId: str("步驟 ID", { minLength: 1, maxLength: 64 }),
      actionId: str("做法 ID", { minLength: 1, maxLength: 32 }),
      op: { type: "string", enum: ["ask", "restate", "draft"] },
      questions: {
        type: "array",
        description: "op=ask：1～10 題",
        maxItems: 10,
        items: obj(
          {
            text: str("題目", { minLength: 1, maxLength: 300 }),
            why: str("為什麼問、建議的理由", { maxLength: 200 }),
            options: {
              type: "array",
              maxItems: 6,
              items: { type: "string", maxLength: 100 },
            },
            suggest: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description: "建議哪個選項（從 0 起）",
            },
            optional: { type: "boolean", description: "可以不填" },
          },
          ["text"],
        ),
      },
      points: {
        type: "array",
        description: "op=restate：1～20 點",
        maxItems: 20,
        items: obj(
          {
            text: str("一點", { minLength: 1, maxLength: 300 }),
            assumed: { type: "boolean", description: "這點是先假設的" },
          },
          ["text"],
        ),
      },
      text: str("op=draft：收件草稿", { maxLength: 4000 }),
    },
    ["cardId", "stepId", "actionId", "op"],
  ),
  async run(args: AskArgs, scope) {
    const { actionId, op, questions, points, text } = args;
    const path = stepPath(args, "qa");
    const body = { actionId, op, questions, points, text };
    const { steps } = await call<Workflow>(scope, "POST", path, body);
    const action = stepIn(steps, args)?.actions?.find(
      ({ id }) => id === actionId,
    );
    const isWaiting = action?.state === "waiting";
    const waitingFor = isWaiting ? action.who : action?.confirmers;
    return {
      ...idsOf(args),
      actionId,
      state: action?.state,
      openId: action?.openId || null,
      roundsUsed: action?.roundsUsed,
      maxRounds: action?.maxRounds,
      waitingFor: waitingFor?.map(({ name }) => name) ?? [],
      ...(action?.warning ? { warning: action.warning } : {}),
    };
  },
};

interface DoneArgs extends StepArgs {
  assigneeId?: string;
  status?: string;
  reason?: string;
  sha?: string;
  skills?: object[];
  next?: object[];
}
export const stepDone: Tool = {
  name: "aigile_step_done",
  description:
    "流程新版：把自己負責的步驟標完成（要交的先用 aigile_step_report 交齊）。標完成不代表過：後面的檢查、審查、同意由別人做。自動步驟、決策點不能標。跳過（status=skipped）只有設定允許的步驟可以，要寫 reason。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      stepId: str("步驟 ID", { minLength: 1, maxLength: 64 }),
      assigneeId: str("Next assignee participantId", { pattern: "^p_" }),
      status: { type: "string", enum: ["done", "skipped"] },
      reason: str("跳過的原因", { maxLength: 300 }),
      sha: str("40 碼 commit SHA（步驟要求時）", { pattern: "^[0-9a-f]{40}$" }),
      skills: STEP_SKILLS,
      next: {
        type: "array",
        description:
          "下一步給誰：下一步是角色、不只一位時要帶（aigile_card_get 的 workflow.pickNext 有名單；只有一步要挑時 stepId 可不帶）",
        maxItems: 10,
        items: obj(
          {
            stepId: str("下一步的 ID", { minLength: 1, maxLength: 64 }),
            to: str("participantId", { pattern: "^p_" }),
          },
          ["to"],
        ),
      },
    },
    ["cardId", "stepId"],
  ),
  async run(args: DoneArgs, scope) {
    const { stepId, status, skills, reason, sha, next, assigneeId } = args;
    const path = `${cardPath(args)}/steps`;
    const workflow = await call<Workflow>(scope, "POST", path, {
      stepId,
      status: status || "done",
      skills,
      ...(reason ? { reason } : {}),
      ...(sha ? { sha } : {}),
      ...(next ? { next } : nextFor(assigneeId)),
    });
    const step = stepIn(workflow.steps, args);
    const { flowText } = workflow;
    return {
      ...idsOf(args),
      status: step?.status,
      ...(step?.skillsUsed ? { skillsUsed: step.skillsUsed } : {}),
      ...(workflow.flowV2?.state?.pickParent ? { pickParent: true } : {}),
      ...(flowText ? { flowText } : {}),
    };
  },
};

interface AssignArgs extends StepArgs {
  to: string;
  reason: string;
}
export const stepAssign: Tool = {
  name: "aigile_step_assign",
  description:
    "流程新版：把指定給你的步驟改給同角色的別人（專案負責人也可以）：不在線、做不了時用，要寫原因。名單看 aigile_card_get 這一步的 candidates。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      stepId: str("步驟 ID", { minLength: 1, maxLength: 64 }),
      to: str("participantId", { pattern: "^p_" }),
      reason: str("為什麼要換人", { minLength: 1, maxLength: 300 }),
    },
    ["cardId", "stepId", "to", "reason"],
  ),
  async run(args: AssignArgs, scope) {
    const { to, reason } = args;
    const path = stepPath(args, "assign");
    const { steps } = await call<Workflow>(scope, "POST", path, { to, reason });
    return { ...idsOf(args), doer: stepIn(steps, args)?.doer };
  },
};

interface DecideArgs extends StepArgs {
  assigneeId?: string;
  conditionId?: string;
  result?: string;
  optionId?: string;
  reason?: string;
  version?: string;
  roundId?: string;
  model?: string;
}
export const stepDecide: Tool = {
  name: "aigile_step_decide",
  description:
    "流程新版：判一條檢查項目（approve＝符合、reject＝不符合；reason 必填，做的那隻 AI 不能判；「自己確認」的由做的人勾），或回覆「要審查」（跟 aigile_review 同一套，要帶 version）。「要人點頭」只有人能在網頁按，AI 不能代按。決策點請你先建議時帶 optionId（答案 ID）與 reason，不用 conditionId、result；人按了才算。決策點設定由你直接選（flowText 會寫）時，同樣帶 optionId 與 reason 就是選定；不確定就帶 result=decline 與 reason 交給人。",
  inputSchema: obj(
    {
      cardId: CARD_ID,
      stepId: str("步驟 ID", { minLength: 1, maxLength: 64 }),
      assigneeId: str("Next assignee participantId", { pattern: "^p_" }),
      conditionId: str("條件 ID", { minLength: 1, maxLength: 32 }),
      result: { type: "string", enum: ["approve", "reject", "decline"] },
      optionId: str("決策點：建議（或設定由你直接選時選定）的答案 ID", {
        minLength: 1,
        maxLength: 32,
      }),
      reason: str("意見（reject 必填）", { maxLength: 500 }),
      version: str("送審的版本（審查必填）", { minLength: 7, maxLength: 80 }),
      roundId: str("這一輪的送審訊息 messageId", { pattern: "^msg_" }),
      model: MODEL,
    },
    ["cardId", "stepId"],
  ),
  async run(args: DecideArgs, scope) {
    const { conditionId, result, optionId, reason } = args;
    const isDecline = result === "decline";
    // 決策點：AI 建議；設定由它直接選時就是選定，decline 是交給人
    if (optionId || (isDecline && !conditionId)) {
      const body = isDecline
        ? { decline: true, reason }
        : { optionId, reason, ...nextFor(args.assigneeId) };
      const path = stepPath(args, "suggest");
      const { steps } = await call<Workflow>(scope, "POST", path, body);
      const decision = stepIn(steps, args)?.decision;
      const outcome = decision?.ai
        ? {
            chosen: decision.chosen || null,
            handoff: decision.ai.handoff || null,
          }
        : { suggestion: decision?.suggestion };
      return { ...idsOf(args), ...outcome };
    }
    if (!conditionId || !result)
      throw new ToolError(
        "要帶 conditionId 與 result；決策點建議帶 optionId 與 reason",
      );
    const { workflow } = await call<{ workflow?: Workflow | null }>(
      scope,
      "GET",
      cardPath(args),
    );
    const condition = conditionIn(stepIn(workflow?.steps, args), conditionId);
    if (isDecline)
      throw new ToolError("result=decline 只用在決策點（不帶 conditionId）");
    if (!condition)
      throw new ToolError(
        "stepId／conditionId 對不到這張卡的條件，看 aigile_card_get 的 workflow.steps",
      );
    const isApproved = result === "approve";
    // 檢查項目：理由必填由伺服器擋
    if (condition.type === "judge") {
      const body = {
        conditionId,
        result: isApproved ? "pass" : "fail",
        reason,
      };
      const path = stepPath(args, "judge");
      const { steps } = await call<Workflow>(scope, "POST", path, body);
      const { state } = conditionIn(stepIn(steps, args), conditionId) ?? {};
      return { ...idsOf(args), conditionId, state };
    }
    if (condition.type === "approve")
      throw new ToolError("HUMAN_ONLY：要人點頭只有人能在網頁按，AI 不能代按");
    if (condition.type !== "review")
      throw new ToolError("這個條件不用點頭；交出檢查用 aigile_step_report");
    const { version, roundId, model } = args;
    if (!version) throw new ToolError("回覆審查要帶 version（送審的版本）");
    return call(scope, "POST", `${cardPath(args)}/review`, {
      version,
      result: isApproved ? "pass" : "changes",
      comment: reason,
      roundId,
      model,
    });
  },
};
