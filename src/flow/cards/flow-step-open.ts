// 動一張卡的流程之前共用的：找卡片和步驟、擋住停掉和上游改版的，和找人、發通知
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type Viewer,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { cards } from "../../db/schema.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep, Seat, StepState } from "../flow-card-types.ts";
import type { ConditionState } from "../flow-condition-types.ts";
import {
  isNewFlow,
  type CardPeople,
  type LoadedFlow,
  type LoadedNewFlow,
  type NoFlow,
  type Scope,
  type WorkflowOptions,
  type WorkflowView,
} from "../flow-loaded-types.ts";
import { isV2 } from "../flow-rules.ts";
import type { FlowStage } from "./flow-stage.ts";
import type { NewStep, Who } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

export const MAX_REASON = 500;
/** 去掉頭尾空白、截短；不是文字就是空的 */
export const readText = (value: unknown, max = MAX_REASON) =>
  (typeof value === "string" ? value.trim() : "").slice(0, max);
export const flowOff = () =>
  new ApiError(
    409,
    "FLOW_V2_OFF",
    "這張卡沒用流程新版（開關關著，或流程沒有新版步驟）",
  );
export const notReady = (message: string) =>
  new ApiError(409, "CONDITION_NOT_READY", message);

/** 正在動的一步 */
export interface OpenStep {
  loaded: LoadedNewFlow;
  step: NewStep;
  /** 現在的狀態 */
  current: CardStep;
  steps: CardStep[];
}
export const conditionOf = (
  { conditions }: Pick<StepState, "conditions"> | CardStep,
  id: unknown,
): ConditionState | undefined => conditions?.find((item) => item.id === id);
/** 這一票算誰的。指定代理誰就只找那一位，沒指定就自己的先 */
export const seatOf = (
  { choices }: { choices?: Seat[] },
  onBehalf: unknown,
): Seat | undefined =>
  onBehalf
    ? choices?.find(({ ownerId }) => ownerId === onBehalf)
    : choices?.[0];

interface Deps extends CardPeople {
  orm: Orm;
  cardSeqByKey(key: string): Promise<number | null>;
  readJson: ReadJson;
  assertWritable(me: Viewer, project: string): Promise<void>;
  createMessage: SendMessage;
  humansIn: FlowCardLoad["humansIn"];
  load: FlowCardLoad["load"];
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null,
    me: Person | null,
    options?: WorkflowOptions,
  ): Promise<WorkflowView | null>;
  assertNotRevised: FlowStage["assertNotRevised"];
}
export function flowStepOpen({
  orm,
  cardSeqByKey,
  readJson,
  assertWritable,
  createMessage,
  humansIn,
  load,
  cardWorkflow,
  assertNotRevised,
  peopleMap,
  projectsOf,
  roIn,
  roleNamesIn,
  isManager,
}: Deps) {
  async function cardOf(c: Context<ApiEnv>): Promise<Card> {
    const seq = await cardSeqByKey(c.req.param("id") ?? "");
    const [card] = seq
      ? await orm.select().from(cards).where(eq(cards.seq, seq))
      : [];
    if (!card || !projectsOf(c.get("me")).includes(card.project))
      throw new ApiError(404, "NOT_FOUND", "找不到這張卡");
    return card;
  }
  const readBody = async (c: Context<ApiEnv>) =>
    (await readJson(c.req.raw)) ?? {};
  /** 大部分的動作都從這裡開始：讀內容、找卡片、不是唯讀 */
  async function start(c: Context<ApiEnv>) {
    const me = c.get("me");
    const body = await readBody(c);
    const card = await cardOf(c);
    await assertWritable(me, card.project);
    return { me, ctx: c.get("ctx"), body, card };
  }
  /** 走新版流程的卡 */
  async function openFlow(card: Card, ctx: Scope): Promise<LoadedNewFlow> {
    const loaded = await load(card, ctx);
    if (!loaded.flow || !isNewFlow(loaded)) throw flowOff();
    return loaded;
  }
  async function openStep(
    ctx: Scope,
    me: Person,
    card: Card,
    stepId: string | undefined,
  ): Promise<OpenStep> {
    const loaded = await openFlow(card, ctx);
    const step = loaded.flow.steps.find(({ id }) => id === stepId);
    if (!isV2(step))
      throw invalid(
        "stepId 不是這張卡流程裡的新版步驟；可用的見 GET /api/cards/:id 的 workflow.steps（version: 2）",
      );
    await assertNotRevised(card);
    const view = await cardWorkflow(card, ctx, loaded, me, { stepsOnly: true });
    const steps = view?.steps ?? [];
    // 好幾步同時走時，停掉是整張一起停
    if (steps.some((item) => item.stopped && item.stepId !== step.id))
      throw new ApiError(
        409,
        "CARD_STOPPED",
        "這張卡已整張停掉，要專案負責人處理",
      );
    const current = steps.find((item) => item.stepId === step.id)!;
    return { loaded, step, current, steps };
  }
  /** 只有人類的專案負責人能做的 */
  async function assertHumanLead(
    ctx: Scope,
    me: Viewer,
    { project }: Card,
    message: string,
    code = "FORBIDDEN",
  ) {
    if (
      me.kind !== "human" ||
      roIn(me, project) ||
      !(await isManager(ctx, me, project))
    )
      throw new ApiError(403, code, message);
  }

  // ---------- 找人、通知 ----------
  async function leadsOf(ctx: Scope, project: string) {
    const people = await peopleMap(ctx);
    const leads: string[] = [];
    for (const id of humansIn(people, project))
      if (await isManager(ctx, people.get(id)!, project)) leads.push(id);
    return leads;
  }
  /** 設定裡寫的人；沒寫是專案負責人 */
  async function whoIds(
    ctx: Scope,
    { project }: Card,
    who: Who | null | undefined,
  ) {
    if (!who || who.kind === "lead") return leadsOf(ctx, project);
    if (who.kind === "person") return [who.id];
    const people = await peopleMap(ctx);
    return humansIn(people, project).filter((id) =>
      roleNamesIn(people.get(id)!, project).includes(who.id ?? ""),
    );
  }
  /** 沒送到不影響已經存好的，例如收件人不在專案 */
  async function notify(
    ctx: Scope,
    me: Person,
    { project }: Card,
    ids: (string | null | undefined)[],
    text: string,
    requestId: string,
    needsReply = true,
  ) {
    const to = [...new Set(ids)].filter(
      (id): id is string => !!id && id !== me.id,
    );
    if (to.length)
      await createMessage(ctx, me, {
        project,
        text,
        recipientIds: to,
        replyFrom: needsReply ? [to[0]] : [],
        requestId,
      }).catch(() => null);
  }
  /** 代理別人按的，在紀錄後面寫清楚 */
  async function onBehalfText(ctx: Scope, me: Person, seat: Seat) {
    const { ownerId, from, until } = seat;
    if (ownerId === me.id) return "";
    const owner = (await peopleMap(ctx)).get(ownerId);
    const dates = from && until ? `，代理 ${from}–${until}` : "";
    return `（${me.name} 代 ${owner?.name || ownerId}${dates}）`;
  }
  return {
    readBody,
    start,
    assertWritable,
    cardOf,
    openFlow,
    openStep,
    assertHumanLead,
    leadsOf,
    whoIds,
    notify,
    onBehalfText,
  };
}
export type FlowStepOpen = ReturnType<typeof flowStepOpen>;
