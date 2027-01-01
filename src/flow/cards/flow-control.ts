// 人對整張卡的流程做的：暫停和繼續、直接改狀態、叫醒等著的 AI、設卡片大小；和開卡時指定流程
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
} from "../../api.ts";
import { dbAncestors } from "../../cards/card-db.ts";
import type { CloseSelection } from "../../cards/card-status.ts";
import type { FlowLock } from "../../cards/card-store.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import {
  card_flows,
  card_sizes,
  card_step_events,
  cards,
} from "../../db/schema.ts";
import { humanOnly } from "./flow-approve.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import {
  addEvent,
  addEventIf,
  addLog,
  addLogIf,
  FLOW_STEP,
  personLog,
} from "./flow-card-writes.ts";
import {
  bumpVersion,
  cardConflict,
  isSameVersion,
  PAUSE,
  type FlowClose,
} from "./flow-close.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type NoFlow,
  type Scope,
  type WorkflowView,
} from "../flow-loaded-types.ts";
import { hasV2 } from "../flow-rules.ts";
import { manualStatus } from "../state/flow-status.ts";
import { flowOff, readText, type FlowStepOpen } from "./flow-step-open.ts";
import type { FlowDefinition } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

const DONE = "已完成";
const ARCHIVED = "已封存";
const MAX_SIZE_REASON = 300;
/** 不走流程的類型 */
const STANDALONE = ["決策", "人類紀錄"];

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  createMessage: SendMessage;
  open: FlowStepOpen;
  load: FlowCardLoad["load"];
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null,
    me: Person,
  ): Promise<WorkflowView | null>;
  after(card: Card, ctx: Scope, me: Person): Promise<object>;
  syncFlow(seq: number, ctx: Scope): Promise<unknown>;
  closeFlow: FlowClose["closeFlow"];
  readWorkflow(project: string): Promise<FlowDefinition>;
  v2On(project: string): Promise<boolean>;
  projectsOf(person: Person): string[];
}
export function flowControl({
  orm,
  db,
  nowIso,
  cardKey,
  createMessage,
  open: { start, cardOf, openFlow, assertHumanLead, assertWritable, notify },
  load,
  cardWorkflow,
  after,
  syncFlow,
  closeFlow,
  readWorkflow,
  v2On,
  projectsOf,
}: Deps) {
  /** 新卡照類型套流程，或人指定的；null 是不管流程 */
  async function createFlowLock(
    project: string,
    type: string,
    chosen: unknown,
    me: Person,
    uid: string,
    at: string,
  ): Promise<FlowLock | null> {
    const isChosen = chosen !== undefined;
    const isOn = await v2On(project);
    if (!isOn && !isChosen) return null;
    const { mode, flows, typeDefaults, revision } = await readWorkflow(project);
    const flowId = isChosen ? chosen : typeDefaults?.[type];
    if (flowId === undefined) return null;
    if (mode !== "configured" || !isOn || STANDALONE.includes(type))
      throw invalid("這張卡目前無法選擇流程。");
    if (isChosen && me.kind !== "human")
      throw humanOnly("只有人類能指定新卡的流程。");
    const flow = flows.find(({ id }) => id === flowId);
    if (flowId !== null && !hasV2(flow))
      throw invalid("flowId 需是專案的新版流程，或 null（不走流程）。");
    const lock = {
      flow_id: flow?.id ?? "",
      revision,
      snapshot: JSON.stringify(flow ?? null),
      set_by: isChosen ? me.id : "system",
      at,
    };
    const values = Object.fromEntries(
      Object.entries(lock).map(([name, value]) => [
        name,
        sql`${value}`.as(name),
      ]),
    );
    const card = orm
      .select({ card_seq: cards.seq, ...values })
      .from(cards)
      .where(eq(cards.uid, uid));
    return {
      manual: flowId === null,
      statement: asStatement(orm.insert(card_flows).select(card as never)),
    };
  }

  /** 人直接改走流程的卡的狀態。false：不歸流程管，照一般的卡改 */
  async function manualFlowStatus(
    ctx: Scope,
    me: Person,
    card: Card,
    status: string,
    reason: string,
    selection: CloseSelection,
  ) {
    if (me.kind !== "human") return false;
    if (status === ARCHIVED || card.status === ARCHIVED) return false;
    const loaded = await load(card, ctx);
    if (!loaded.flow || !isNewFlow(loaded)) return false;
    await cardWorkflow(card, ctx, loaded, me);
    if (card.status === status) return true;
    if (status === DONE) {
      await closeFlow(ctx, me, card, loaded, { reason }, selection);
      return true;
    }
    const at = nowIso();
    const isSame = isSameVersion(orm, card);
    const text = `狀態 ${card.status} → ${status}（人工）${reason ? `，原因：${reason}` : ""}`;
    const [added] = await db.batch([
      asStatement(
        addEventIf(
          orm,
          card.seq,
          {
            stepId: FLOW_STEP,
            ev: "manualStatus",
            value: { status, waiting: status === "進行中" },
            reason,
            by: me.id,
            at,
          },
          isSame,
        ),
      ),
      asStatement(addLogIf(orm, personLog(card.seq, at, me, text), isSame)),
      asStatement(bumpVersion(orm, card)),
    ]);
    if (!added) throw cardConflict();
    await syncFlow(card.seq, ctx);
    return true;
  }

  const routes = new Hono<ApiEnv>()
    // 暫停要寫原因；不改步驟狀態，只是不往下走
    .post("/api/cards/:id/flow-pause", async (c) => {
      const { me, ctx, card, body } = await start(c);
      await assertHumanLead(ctx, me, card, "只有專案負責人能暫停或繼續流程");
      const loaded = await openFlow(card, ctx);
      const { paused, notifyIds } = body;
      if (typeof paused !== "boolean")
        throw invalid("paused 需為 true 或 false");
      const at = nowIso();
      const event = {
        stepId: FLOW_STEP,
        conditionId: PAUSE,
        by: me.id,
        at,
      };
      if (!paused) {
        await db.batch([
          asStatement(addEvent(orm, card.seq, { ...event, ev: "resume" })),
          asStatement(addLog(orm, personLog(card.seq, at, me, "繼續流程"))),
        ]);
        return c.json(await after(card, ctx, me));
      }
      if ([DONE, ARCHIVED].includes(card.status))
        throw new ApiError(409, "CARD_CLOSED", "這張卡已結案，不能暫停");
      const reason = readText(body.reason);
      if (!reason) throw invalid("暫停一定要寫原因（reason）");
      const view = await cardWorkflow(card, ctx, loaded, me);
      const isMember = (id: string) => {
        const person = loaded.people.get(id);
        return !!person && projectsOf(person).includes(card.project);
      };
      const chosen = Array.isArray(notifyIds)
        ? [...new Set(notifyIds.map(String))].filter(isMember)
        : null;
      await db.batch([
        asStatement(
          addEvent(orm, card.seq, {
            ...event,
            ev: "pause",
            value: chosen && { notifyIds: chosen },
            reason,
          }),
        ),
        asStatement(
          addLog(
            orm,
            personLog(card.seq, at, me, `暫停流程（原因：${reason}）`),
          ),
        ),
      ]);
      const doers = (view?.steps ?? [])
        .filter(({ status }) => ["ready", "review"].includes(status))
        .map(({ doer }) => doer?.participantId);
      await notify(
        ctx,
        me,
        card,
        chosen ?? [card.owner_id, ...doers],
        `[通知] ${cardKey(card)} 流程已暫停（原因：${reason}），先不要往下做，等專案負責人繼續。`,
        `flowv2_pause_${card.seq}_${at}`,
      );
      return c.json(await cardWorkflow(card, ctx, null, me));
    })
    // 以前的「集合流程」換成母子卡了，看過說明就不再顯示
    .post("/api/cards/:id/collection-upgrade-ack", async (c) => {
      const me = c.get("me");
      const card = await cardOf(c);
      await assertWritable(me, card.project);
      const { v2 } = await openFlow(card, c.get("ctx"));
      if (!v2.events.some(({ ev }) => ev === "collectionUpgradeAck"))
        await addEvent(orm, card.seq, {
          stepId: FLOW_STEP,
          conditionId: "__upgrade__",
          ev: "collectionUpgradeAck",
          by: me.id,
          at: nowIso(),
        });
      return c.json({ ok: true });
    })
    // 人重開的卡在等人叫醒做的 AI
    .post("/api/cards/:id/flow-wake", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const card = await cardOf(c);
      await assertWritable(me, card.project);
      if (me.kind !== "human") throw humanOnly("只有人類能叫醒負責的 AI。");
      const loaded = await openFlow(card, ctx);
      const manual = manualStatus(loaded.v2.events);
      const notWaiting = (message: string) =>
        new ApiError(409, "NOT_WAITING_FOR_WAKE", message);
      if (!manual?.waiting) throw notWaiting("這張卡目前沒有等待人工叫醒。");
      const view = await cardWorkflow(card, ctx, loaded, me);
      const state = view?.flowV2?.state;
      const step = view?.steps?.find(({ stepId }) => stepId === state?.stepId);
      const [onlyOne, another] = state?.waits ?? [];
      const id =
        step?.doer?.participantId ||
        state?.owner?.participantId ||
        (another ? undefined : onlyOne?.participantId);
      const person = loaded.people.get(id ?? "");
      if (!step || person?.kind !== "ai" || person.status !== "active")
        throw invalid("目前的步驟沒有負責 AI。");
      // 同時按只叫一次
      const last = orm
        .select({ seq: sql`max(${card_step_events.seq})` })
        .from(card_step_events)
        .where(
          and(
            eq(card_step_events.card_seq, card.seq),
            sql`${card_step_events.ev} in ('manualStatus', 'manualWake', 'jump', 'version')`,
          ),
        );
      const claimed = await addEventIf(
        orm,
        card.seq,
        { stepId: FLOW_STEP, ev: "manualWake", by: me.id, at: nowIso() },
        sql`(${last}) = ${manual.seq}`,
      ).returning();
      if (!claimed.length) throw notWaiting("這張卡的通知狀態已變更。");
      await createMessage(ctx, me, {
        project: card.project,
        text: `[通知] ${cardKey(card)} 已重新打開，請繼續「${step.name}」。`,
        recipientIds: [person.id],
        replyFrom: [person.id],
        requestId: `flow_manual_wake_${card.seq}_${manual.seq}`,
      });
      await addLog(
        orm,
        personLog(card.seq, nowIso(), me, `通知負責人繼續「${step.name}」`),
      );
      return c.json(await cardWorkflow(card, ctx, null, me));
    })
    // 往大改、勾上有動資料庫誰都可以；往小改、取消只有專案負責人，要寫原因
    .put("/api/cards/:id/size", async (c) => {
      const { me, ctx, card, body } = await start(c);
      if (!(await v2On(card.project))) throw flowOff();
      const { size, touchesDb } = body;
      if (size !== "major" && size !== "minor")
        throw invalid("size 只能是 major 或 minor");
      if (typeof touchesDb !== "boolean")
        throw invalid("touchesDb 需為 true／false");
      const [saved] = await orm
        .select()
        .from(card_sizes)
        .where(eq(card_sizes.card_seq, card.seq))
        .orderBy(desc(card_sizes.seq))
        .limit(1);
      const before = (saved as typeof saved | undefined) ?? {
        size: "major",
        touches_db: 0,
      };
      const isSmaller =
        (before.size === "major" && size === "minor") ||
        (!!before.touches_db && !touchesDb);
      const reason = readText(body.reason, MAX_SIZE_REASON);
      if (isSmaller) {
        await assertHumanLead(
          ctx,
          me,
          card,
          "改成小改、取消「有動資料庫」只有專案負責人能改",
          "MANAGER_ONLY",
        );
        if (!reason)
          throw invalid("改成小改、取消「有動資料庫」要寫原因（reason）");
      }
      const at = nowIso();
      const parents: Awaited<ReturnType<typeof dbAncestors>> =
        touchesDb && !before.touches_db
          ? await dbAncestors(orm, card, cardKey(card), me.id, at)
          : { seqs: [], stmts: [] };
      const text = `卡片大小：${size === "major" ? "大改" : "小改"}、${touchesDb ? "有動資料庫" : "沒動資料庫"}${reason ? `：${reason}` : ""}`;
      await db.batch([
        asStatement(
          orm.insert(card_sizes).values({
            card_seq: card.seq,
            size,
            touches_db: Number(touchesDb),
            reason: reason || null,
            by_id: me.id,
            at,
          }),
        ),
        asStatement(addLog(orm, personLog(card.seq, at, me, text))),
        ...parents.stmts,
      ]);
      for (const seq of parents.seqs) await syncFlow(seq, ctx);
      return c.json(await after(card, ctx, me));
    });
  return { routes, createFlowLock, manualFlowStatus };
}
