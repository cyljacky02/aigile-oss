// 標一步完成或跳過：卡片負責人、做這一步的人、專案負責人能標。平台自己判斷的不能手動標；條件、同意都過了才能完成
import { and, eq, exists, not, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type Viewer,
} from "../../api.ts";
import { hasSetting } from "../../app-settings.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_step_events, card_steps } from "../../db/schema.ts";
import type { FlowAssign } from "./flow-assign.ts";
import { isGiven, type FlowAssignPeople } from "./flow-assign-people.ts";
import type { FlowCardApproval } from "./flow-card-approval.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import { shortSha } from "./flow-card-next.ts";
import type { CardStep, StepMark } from "../flow-card-types.ts";
import {
  addEventIf,
  addLogIf,
  hasEvent,
  personLog,
  saveMark,
  systemLog,
} from "./flow-card-writes.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import { notReadyText } from "../state/flow-guide.ts";
import {
  isNewFlow,
  type CardPeople,
  type LoadedFlow,
  type NoFlow,
  type Scope,
  type WorkflowView,
} from "../flow-loaded-types.ts";
import { protectSha, resetsOf } from "../state/flow-progress.ts";
import { NO_REVIEW } from "./flow-review-step.ts";
import { isDecision, isV2 } from "../flow-rules.ts";
import { ownersOf } from "../flow-select.ts";
import type { FlowSendBack } from "./flow-send-back.ts";
import { skillUse, skillUseWrites } from "../flow-skills.ts";
import type { FlowStage } from "./flow-stage.ts";
import {
  assertGates,
  assertMarkable,
  conflict,
  MAX_REASON,
  readMarking,
} from "./flow-step-marking.ts";
import type { FlowStepOpen } from "./flow-step-open.ts";
import type { Step } from "../flow-types.ts";
import { keepSoFar } from "../../request-transaction.ts";

const OPERATIONS: Record<string, string> = {
  commit: "commit",
  pushMain: "推主分支",
  migrate: "正式庫遷移",
  deploy: "部署",
};
interface Deps extends Pick<CardPeople, "roleNamesIn" | "isManager"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  open: Pick<FlowStepOpen, "readBody" | "cardOf" | "assertWritable">;
  load: FlowCardLoad["load"];
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow,
    me: Person,
  ): Promise<WorkflowView | null>;
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me: Person | null,
  ): Promise<CardStep[]>;
  after(
    card: Card,
    ctx: Scope,
    me: Person,
    previous: LoadedFlow,
  ): Promise<object>;
  approval: FlowCardApproval;
  assertNotRevised: FlowStage["assertNotRevised"];
  handleMissing: FlowSendBack["handleMissing"];
  doerOf: FlowAssignPeople["doerOf"];
  assign: Pick<FlowAssign, "plan" | "writes">;
}
export function flowStepDone({
  orm,
  db,
  nowIso,
  open: { readBody, cardOf, assertWritable },
  load,
  cardWorkflow,
  stepsOf,
  after,
  approval: { waiverOf, stepApproval },
  assertNotRevised,
  handleMissing,
  doerOf,
  assign,
  roleNamesIn,
  isManager,
}: Deps) {
  async function assertMayMark(
    ctx: Scope,
    me: Viewer,
    card: Card,
    loaded: LoadedFlow,
    step: Step,
  ) {
    const doer = isNewFlow(loaded) ? doerOf(card, loaded, step) : null;
    const only = doer && isGiven(doer) ? doer : null;
    const isMine = only
      ? only.id === me.id
      : card.owner_id === me.id ||
        ownersOf(step).some(({ kind, id }) =>
          kind === "person"
            ? id === me.id
            : roleNamesIn(me, card.project).includes(id),
        );
    if (isMine || (await isManager(ctx, me, card.project))) return;
    throw new ApiError(
      403,
      "FORBIDDEN",
      only
        ? `這一步已經給 ${loaded.people.get(only.id)?.name || "別人"}，你不用動；要接手請那一位或專案負責人改派`
        : "只有卡片負責人、這一步的負責人或專案負責人能標；不是你的步驟就不用動，要接手先請負責人交接",
    );
  }
  /** 先問問題、收件整理做完，要交的交齊。缺件照設定退回，或轉給負責人 */
  async function assertHandedIn(
    ctx: Scope,
    me: Viewer,
    card: Card,
    loaded: LoadedFlow,
    step: Step,
    current: CardStep,
  ) {
    const waiting = current.actions?.find(({ state }) => state !== "done");
    if (waiting)
      throw conflict(
        "ACTIONS_PENDING",
        waiting.type === "ask"
          ? "「先問問題」還沒做完"
          : "「收件整理」還沒確認",
      );
    const missing = conditionsOf(current, "require", "check").filter(
      ({ state }) => state === "missing",
    );
    if (!missing.length || !isNewFlow(loaded)) return;
    const acting = missing.find(({ onMissing }) => onMissing !== "block");
    const handled = acting
      ? await handleMissing(ctx, me, card, loaded, step, current, acting)
      : null;
    keepSoFar(); // 已經退回或轉給負責人，標完成還是不收
    const checks = missing.filter((condition) => condition.type === "check");
    const mismatch = checks.find((check) => check.diffMismatch)?.diffMismatch;
    const isDiffMissing = checks.some((check) =>
      check.missing.some(
        (ref) =>
          ref === "diff" ||
          check.items.some((item) => item.key === "diff" && item.ref === ref),
      ),
    );
    const diffHint = () => {
      if (mismatch)
        return `；已上傳的程式比較（${mismatch.uploaded.map(shortSha).join("、")}）跟交的 SHA（${shortSha(mismatch.expected)}）不符，請重傳`;
      return isDiffMissing
        ? "；程式比較：有轉接的用 aigile_change_upload，沒轉接的在程式庫跑 aigile-review.mjs --upload-only（帶 cardId），版本要跟交的 SHA 一樣"
        : "";
    };
    const list = missing
      .map(({ id, missing: refs }) => `${id}（缺 ${refs.join("、")}）`)
      .join("；");
    throw conflict(
      "CONDITIONS_PENDING",
      `條件還沒過：${list}。要交的用 aigile_step_report（conditionId 就是這個代號、key 就是缺的那個）${diffHint()}，交齊再標完成；開始前要有的等前面的步驟交${handled ? `；${handled}` : ""}`,
    );
  }
  /** 要人同意的人數夠了，而且是同一個版本 */
  function assertApproved(card: Card, loaded: LoadedFlow, step: Step) {
    const approval = stepApproval(card, loaded, step);
    if (!approval) return;
    const { shaMismatch, done, need, have, missing } = approval;
    if (shaMismatch)
      throw conflict(
        "APPROVAL_REQUIRED",
        `同意的版本（${shaMismatch.asked.map(shortSha).join("、")}）跟這一步交的 SHA（${shortSha(shaMismatch.reported)}）不一樣，不算；請用交的 SHA 重新請示`,
      );
    if (!done)
      throw conflict(
        "APPROVAL_REQUIRED",
        `這一步要 ${need} 位同意，目前 ${have} 位${missing.length ? `，還差 ${missing.map(({ name }) => name).join("、")}` : ""}`,
      );
  }

  /** 標記真的存了，後面的紀錄才寫 */
  const isMarked = (mark: typeof card_steps.$inferSelect) =>
    exists(
      orm
        .select({ step: card_steps.step_id })
        .from(card_steps)
        .where(
          and(
            eq(card_steps.card_seq, mark.card_seq),
            eq(card_steps.flow_id, mark.flow_id),
            eq(card_steps.step_id, mark.step_id),
            eq(card_steps.status, mark.status),
            eq(card_steps.by_id, mark.by_id),
            eq(card_steps.at, mark.at),
          ),
        ),
    );
  type Waiver = Exclude<
    NonNullable<ReturnType<FlowCardApproval["waiverOf"]>>,
    { recorded: true }
  >;
  /** 依專案設定不用問的：設定現在還是這樣才存，並記下是誰、什麼時候設的 */
  function waiverWrites(
    { seq }: Card,
    step: Step,
    me: Viewer,
    mark: typeof card_steps.$inferSelect,
    before: StepMark | undefined,
    { by, at: setAt, revision, key, value }: Waiver,
  ) {
    const { at } = mark;
    const isNewRecord = and(
      isMarked(mark),
      not(
        hasEvent(
          orm,
          seq,
          eq(card_step_events.step_id, step.id),
          eq(card_step_events.ev, "protectionWaived"),
          eq(card_step_events.at, at),
        ),
      ),
    );
    const text = `${OPERATIONS[step.action]} 依專案設定不用問（${by} 於 ${setAt} 設定，第 ${revision} 版）`;
    const isSameMark = and(
      eq(card_steps.at, before?.at ?? ""),
      eq(card_steps.status, before?.status ?? ""),
    );
    return [
      asStatement(saveMark(orm, mark, hasSetting(orm, key, value), isSameMark)),
      asStatement(addLogIf(orm, systemLog(seq, at, text), isNewRecord)),
      asStatement(
        addEventIf(
          orm,
          seq,
          {
            stepId: step.id,
            conditionId: "sys",
            ev: "protectionWaived",
            value: { by, at: setAt, revision },
            by: me.id,
            at,
          },
          isNewRecord,
        ),
      ),
    ];
  }

  const routes = new Hono<ApiEnv>().post("/api/cards/:id/steps", async (c) => {
    const me = c.get("me");
    const ctx = c.get("ctx");
    const body = await readBody(c);
    const card = await cardOf(c);
    const loaded = await load(card, ctx);
    const { flow, definition } = loaded;
    if (!flow) throw conflict("NO_WORKFLOW", "這張卡沒套流程，不用標步驟");
    const step = flow.steps.find(({ id }) => id === body.stepId);
    if (!step)
      throw invalid(
        "stepId 不在這張卡的流程裡；可用的見 GET /api/cards/:id 的 workflow.steps",
      );
    await assertNotRevised(card);
    const locked = isNewFlow(loaded) && isV2(step) ? loaded : null;
    const marking = readMarking(body, step, !!locked);
    const { isDone, sha, reason, isReviewSkipped } = marking;
    await assertMayMark(ctx, me, card, loaded, step);
    await assertWritable(me, card.project);

    const steps = await stepsOf(card, ctx, loaded, locked ? me : null);
    const current = steps.find(({ stepId }) => stepId === step.id)!;
    ctx.mark("flow-check");
    const isAuto = isV2(step) && !!step.auto;
    if (locked && (isDecision(step) || isAuto))
      throw conflict(
        "NOT_MARKABLE",
        isAuto
          ? "自動步驟由平台跑，不能手動標：成功會自己往下，失敗等人決定，你不用動"
          : "決策點要人選，不能手動標：請你建議的話用 aigile_step_decide 帶 optionId、reason，沒請你就不用動",
      );
    if (current.branch)
      throw conflict(
        "STEP_NOT_READY",
        "這張卡沒選到這條，不走這一步：看 aigile_card_get 的 workflow.flowText 現在在哪一步",
      );
    if (locked) assertMarkable(step, current, steps);
    const isPending = current.status === "pending";
    const isFinishing = !!locked && isDone && !isPending;
    const used =
      isFinishing && isV2(step)
        ? await skillUse(orm, card.project, step.skills, me, body.skills)
        : [];
    if (isFinishing) await assertHandedIn(ctx, me, card, loaded, step, current);
    if (isPending)
      throw conflict("STEP_NOT_READY", notReadyText(steps, step.id));
    if (locked && isDone) assertGates(current);
    if (isDone) assertApproved(card, loaded, step); // 照這一步的規則算，跳過改完成也要過

    const waiver = isDone ? waiverOf(loaded, step) : null;
    if (waiver && "recorded" in waiver) {
      if (sha && sha !== waiver.sha)
        throw conflict(
          "STEP_NOT_READY",
          "已完成步驟的版本不能直接替換，請先讓該步驟重走",
        );
      return c.json(await cardWorkflow(card, ctx, loaded, me));
    }
    const events = loaded.v2?.events ?? [];
    const since = resetsOf(events).seq;
    const reported = waiver ? protectSha(flow, step, events, since) : null;
    if (reported && sha && sha !== reported)
      throw conflict(
        "CONDITIONS_PENDING",
        "這次標完成的 SHA 跟已回報的 SHA 不符，請確認執行版本",
      );
    const picks = locked
      ? await assign.plan(card, locked, steps, step.id, me, body.next)
      : [];

    const at = nowIso();
    const { revision } = definition;
    const mark = {
      card_seq: card.seq,
      flow_id: flow.id,
      step_id: step.id,
      name: step.name,
      status: isDone ? "done" : "skipped",
      revision,
      reason:
        ((isReviewSkipped ? NO_REVIEW : "") + reason).slice(0, MAX_REASON) ||
        null,
      sha: reported || sha,
      by_id: me.id,
      at,
    };
    const condition: SQL = isMarked(mark);
    const what = isDone
      ? `完成${sha ? ` ${shortSha(sha)}` : ""}${isReviewSkipped ? `，不用審：${reason}` : ""}`
      : `跳過：${reason}`;
    const log = {
      ...personLog(card.seq, at, me, ""),
      via: "API", // 沿用舊的：人在網頁上標的也記 API
      text: `流程「${step.name}」${what}（v${revision}）`,
    };
    const before = loaded.marks.find(({ step_id }) => step_id === step.id);
    const [changed] = await db.batch([
      ...(waiver
        ? waiverWrites(card, step, me, mark, before, waiver)
        : [asStatement(saveMark(orm, mark))]),
      ...skillUseWrites(
        orm,
        card,
        step,
        me,
        at,
        used,
        events,
        since.get(step.id) || 0,
        condition,
      ),
      asStatement(addLogIf(orm, log, condition)),
      ...(locked ? assign.writes(card, locked, me, picks, condition) : []),
    ]);
    if (!changed && waiver)
      throw conflict(
        "APPROVAL_RULES_CHANGED",
        "條件或完成狀態已更新，請重讀卡片並依目前的規則操作",
      );
    if (loaded.v2) return c.json(await after(card, ctx, me, loaded));
    const now = await load(card, ctx, loaded);
    return c.json(await cardWorkflow(card, ctx, now, me));
  });
  return { routes };
}
