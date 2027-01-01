// 看這一步可以給誰，和改給同角色的別人
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
  type Viewer,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { cards } from "../../db/schema.ts";
import { linesOf, viewPick, type FlowAssign } from "./flow-assign.ts";
import {
  isDoable,
  showCandidate,
  type FlowAssignPeople,
} from "./flow-assign-people.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import { clean } from "../state/flow-guide-text.ts";
import {
  isNewFlow,
  type CardPeople,
  type LoadedFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import { isDecision, isV2 } from "../flow-rules.ts";

const MAX_REASON = 300;

interface Deps extends Pick<CardPeople, "projectsOf" | "isManager"> {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  cardSeqByKey(key: string): Promise<number | null>;
  assertWritable(me: Viewer, project: string): Promise<void>;
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me: Person,
  ): Promise<CardStep[]>;
  /** 往下走，回卡片的流程 */
  after(card: Card, ctx: Scope, me: Person): Promise<object | null>;
  people: Pick<FlowAssignPeople, "isPickable" | "candidatesOf" | "picksAfter">;
  writes: FlowAssign["writes"];
}
export function flowAssignRoutes({
  orm,
  db,
  readJson,
  cardSeqByKey,
  projectsOf,
  isManager,
  assertWritable,
  load,
  stepsOf,
  after,
  people: { isPickable, candidatesOf, picksAfter },
  writes,
}: Deps) {
  async function open(c: Context<ApiEnv>, acceptsDecision: boolean) {
    const me = c.get("me");
    const ctx = c.get("ctx");
    const seq = await cardSeqByKey(c.req.param("id") ?? "");
    const [card] = seq
      ? await orm.select().from(cards).where(eq(cards.seq, seq))
      : [];
    if (!card || !projectsOf(me).includes(card.project))
      throw new ApiError(404, "NOT_FOUND", "找不到這張卡");
    const loaded = await load(card, ctx);
    if (!loaded.flow || !isNewFlow(loaded))
      throw new ApiError(409, "FLOW_V2_OFF", "這張卡沒用流程新版");
    const step = loaded.flow.steps.find(
      ({ id }) => id === c.req.param("stepId"),
    );
    const isAccepted =
      !!step &&
      (isDoable(step) || (acceptsDecision && isV2(step) && isDecision(step)));
    if (!isAccepted)
      throw invalid("這一步不能指定給誰（要是新版、每卡一步、要人做的步驟）");
    const steps = await stepsOf(card, ctx, loaded, me);
    const current = steps.find(({ stepId }) => stepId === step.id)!;
    return { me, ctx, card, loaded, step, steps, current };
  }

  const PATH = "/api/cards/:id/steps/:stepId";
  const routes = new Hono<ApiEnv>()
    // 畫面挑人用：這一步現在給誰、能改給誰，做完之後下一步要給誰
    .get(`${PATH}/people`, async (c) => {
      const { card, loaded, step, steps, current } = await open(c, true);
      const picks = async (optionId: string | null) =>
        (await picksAfter(card, loaded, steps, step.id, optionId)).map((pick) =>
          viewPick(loaded, pick),
        );
      if (isDecision(step)) {
        const { options } = step.decision;
        const { optionId } = queryOf(c);
        const option = options.find(({ id }) => id === optionId);
        if (!option)
          throw invalid(
            `決策點要帶 optionId，是這一題的答案：${options.map(({ id, label }) => `${id}（${clean(label)}）`).join("、")}`,
          );
        if (!current.decision?.canChoose)
          throw new ApiError(
            403,
            "NOT_CHOOSER",
            "只有設定的人或專案負責人能看",
          );
        return c.json({
          stepId: step.id,
          canAssign: false,
          candidates: [],
          next: await picks(option.id),
        });
      }
      const { doer, canAssign, status } = current;
      const list = isPickable(card, loaded, step)
        ? await candidatesOf(card, loaded, step)
        : [];
      return c.json({
        stepId: step.id,
        ...(doer ? { doer } : {}),
        canAssign: !!canAssign,
        candidates: list.map(showCandidate),
        next: ["ready", "review"].includes(status) ? await picks(null) : [],
      });
    })
    // 改給同角色的別人：現在做的人或專案負責人，要寫原因
    .post(`${PATH}/assign`, async (c) => {
      const body = await readJson(c.req.raw);
      const { me, ctx, card, loaded, step, steps, current } = await open(
        c,
        false,
      );
      await assertWritable(me, card.project);
      const refuse = (status: number, code: string, message: string) =>
        new ApiError(status, code, message);
      const { status, branch, doer } = current;
      if (branch || status === "notRun")
        throw refuse(409, "STEP_NOT_READY", "這張卡不走這一步");
      if (steps.some(({ stopped }) => stopped))
        throw refuse(409, "CARD_STOPPED", "這張卡已整張停掉，要專案負責人處理");
      if (!["ready", "pending"].includes(status))
        throw refuse(
          409,
          "STEP_CLOSED",
          "這一步已經標完成，不能改派；要重做先退回",
        );
      if (!isPickable(card, loaded, step))
        throw invalid(
          "這一步只有一位能做，或是直接指定了人；要換人請專案負責人改流程設定",
        );
      if (!doer && status === "pending")
        throw refuse(
          409,
          "STEP_NOT_READY",
          "還沒輪到這一步，也還沒指定給誰；由前一步的人標完成時指定",
        );
      if (
        doer?.participantId !== me.id &&
        !(await isManager(ctx, me, card.project))
      )
        throw refuse(
          403,
          "FORBIDDEN",
          `只有現在做的人${doer ? `（${clean(doer.name, 20)}）` : ""}、專案負責人或管理員能改派`,
        );
      const list = await candidatesOf(card, loaded, step);
      const to = list.find(({ participantId }) => participantId === body?.to);
      if (!to) throw invalid(`to 要是這一步可以做的人：${linesOf(list)}`);
      if (to.participantId === doer?.participantId)
        throw refuse(409, "SAME_DOER", "現在就是這一位");
      const reason =
        typeof body.reason === "string"
          ? body.reason.trim().slice(0, MAX_REASON)
          : "";
      if (!reason) throw invalid("改派要寫原因（reason）");
      await db.batch(
        writes(card, loaded, me, [
          {
            stepId: step.id,
            name: step.name,
            to: to.participantId,
            how: "reassign",
            reason,
          },
        ]),
      );
      return c.json(await after(card, ctx, me));
    });
  return { routes };
}
