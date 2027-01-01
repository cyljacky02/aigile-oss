// 退回上一階段的 API，和上游改版：來源卡的人發改版，下一段做到一半的擋住，由人選繼續、重做、退回。
// 人寫的字只當資料：存表、記卡片紀錄、放進通知，不組成給 AI 照做的指令
import { asc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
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
import { card_step_events } from "../../db/schema.ts";
import type { StepEvent } from "../flow-card-types.ts";
import { addEvent } from "./flow-card-writes.ts";
import type { CardPeople, Scope } from "../flow-loaded-types.ts";
import { parseValue } from "../state/flow-progress.ts";
import { descendants } from "../flow-rules.ts";
import {
  canRedo,
  noStage,
  revisionOf,
  STAGE,
  type FlowStage,
  type Revision,
  type RevisionKind,
  type RevisionState,
  type StageOutput,
} from "./flow-stage.ts";
import type { FlowStageBack } from "./flow-stage-back.ts";
import type { Flow } from "../flow-types.ts";

const KINDS: Record<RevisionKind, string> = {
  content: "內容有改",
  text: "只改文字",
};
const CHOICES = {
  continue: "繼續（照舊版）",
  redo: "重做（照新版）",
  back: "退回上一段",
};
const MAX_REASON = 500;
const MAX_NOTE = 300;

interface Deps extends Pick<CardPeople, "projectsOf"> {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  cardSeqByKey(key: string): Promise<number | null>;
  cardKey(card: Card): string;
  back: FlowStageBack;
  assertWritable(me: Viewer, project: string): Promise<void>;
  /** 重算那張卡、叫醒輪到的人 */
  after(card: Card, ctx: Scope, me: Person): Promise<unknown>;
  stage: FlowStage;
}

const readText = (value: unknown, max: number) =>
  (typeof value === "string" ? value.trim() : "").slice(0, max);
const isKind = (value: unknown): value is RevisionKind =>
  typeof value === "string" && Object.hasOwn(KINDS, value);
const isChoice = (value: unknown): value is keyof typeof CHOICES =>
  typeof value === "string" && Object.hasOwn(CHOICES, value);
const forbidden = (message: string) => new ApiError(403, "FORBIDDEN", message);

/** 每一步每一項留最後一次交的 */
function outputsOf(steps: Flow["steps"], events: StepEvent[]): StageOutput[] {
  const last = new Map<string, StageOutput>();
  for (const { ev, step_id, value } of events) {
    if (ev !== "report") continue;
    const report = parseValue<{
      ref: string;
      key: string;
      label: string;
      value: string;
      docs: object[];
    }>(value);
    last.set(`${step_id}\u0000${report.ref}`, {
      step: steps.find(({ id }) => id === step_id)?.name || step_id,
      label: report.label || report.key,
      value: report.value || "",
      ...(report.docs?.length ? { docs: report.docs } : {}),
    });
  }
  return [...last.values()];
}

export function flowStageRoutes({
  orm,
  readJson,
  nowIso,
  cardSeqByKey,
  cardKey,
  back: { log, say, sendBack },
  assertWritable,
  after,
  projectsOf,
  stage,
}: Deps) {
  const { cardOf, flowOf, linkOf, readRevisions, isLead } = stage;
  async function recalculate(seq: number, ctx: Scope, me: Person) {
    const card = await cardOf(seq);
    if (card) await after(card, ctx, me).catch(() => null);
  }
  async function open(c: Context<ApiEnv>) {
    const me = c.get("me");
    const seq = await cardSeqByKey(c.req.param("id") ?? "");
    const card = await cardOf(seq ?? undefined);
    if (!card || !projectsOf(me).includes(card.project))
      throw new ApiError(404, "NOT_FOUND", "找不到這張卡");
    await assertWritable(me, card.project);
    return { me, ctx: c.get("ctx"), card };
  }

  // ---------- 上游改版 ----------
  async function nextCard({ seq }: Card) {
    const { to, joined } = await linkOf(seq, "to");
    const next = joined ? null : await cardOf(to);
    if (!next) throw noStage("這張卡沒有下一階段的卡");
    return next;
  }
  async function tellRevision(
    ctx: Scope,
    me: Person,
    source: Card,
    next: Card,
    { n, kind, note }: Pick<Revision, "n" | "kind" | "note">,
    state: RevisionState,
    at: string,
  ) {
    const head = `上游 ${cardKey(source)} 改版 v${n} → v${n + 1}（${KINDS[kind]}）：${note}`;
    const whatNow = () => {
      if (state === "closed") return "這張卡已結案，只記一行";
      if (kind === "text") return "只通知，照常做";
      return state === "fresh"
        ? "還沒開工，已換新版"
        : "這張卡暫停，要人在卡上選繼續／重做／退回";
    };
    await log(next.seq, me, at, `${head}；${whatNow()}`);
    if (state !== "closed")
      await say(
        ctx,
        me,
        next,
        [next.owner_id],
        `[通知] ${cardKey(next)}「${next.title}」${head}。${whatNow()}。`,
        `stage_revise_${next.seq}_${n}_${kind}`,
        state === "doing" && kind === "content",
      );
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/cards/:id/stage-back", async (c) => {
      const body = (await readJson(c.req.raw)) ?? {};
      const { me, ctx, card } = await open(c);
      const source = await cardOf((await linkOf(card.seq, "from")).from);
      if (!source)
        throw noStage("這張卡不是上一階段交過來的，沒有上一階段可以退");
      if (me.id !== card.owner_id && !(await isLead(ctx, me, card.project)))
        throw forbidden("只有這張卡的負責人或專案負責人能退回上一階段");
      const reason = readText(body.reason, MAX_REASON);
      if (!reason) throw invalid("退回上一階段要寫原因（reason，500 字內）");
      return c.json(await sendBack(ctx, me, card, source, reason, body.stepId));
    })
    .post("/api/cards/:id/revise", async (c) => {
      const body = (await readJson(c.req.raw)) ?? {};
      const { me, ctx, card } = await open(c);
      if (me.id !== card.owner_id && !(await isLead(ctx, me, card.project)))
        throw forbidden("只有這張卡的負責人或專案負責人能發改版");
      const kind = body.kind ?? "content";
      const note = readText(body.note, MAX_NOTE);
      if (!isKind(kind))
        throw invalid("kind 只能是 content（內容有改）或 text（只改文字）");
      if (!note) throw invalid("要寫一行改了什麼（note，300 字內）");
      const next = await nextCard(card);
      const at = nowIso();
      const state = await stage.progressOf(next);
      const sent = (await readRevisions(next.seq)).filter(
        ({ ev, value }) =>
          ev === "revise" &&
          parseValue<{ from: number }>(value).from === card.seq,
      );
      const n = sent.length + 1;
      const events = await orm
        .select()
        .from(card_step_events)
        .where(eq(card_step_events.card_seq, card.seq))
        .orderBy(asc(card_step_events.seq));
      const outputs = outputsOf((await flowOf(card.seq))?.steps ?? [], events);
      await addEvent(orm, next.seq, {
        stepId: STAGE,
        ev: "revise",
        value: { from: card.seq, n, kind, note, state, outputs },
        by: me.id,
        at,
      });
      await log(
        card.seq,
        me,
        at,
        `發上游改版 v${n} → v${n + 1}（${KINDS[kind]}）給 ${cardKey(next)}：${note}`,
      );
      await tellRevision(ctx, me, card, next, { n, kind, note }, state, at);
      await recalculate(next.seq, ctx, me);
      return c.json({
        cardId: cardKey(card),
        revision: { to: cardKey(next), n, kind, state },
      });
    })
    // 專案負責人改判最近一次改版是內容還是文字
    .post("/api/cards/:id/revise-kind", async (c) => {
      const body = (await readJson(c.req.raw)) ?? {};
      const { me, ctx, card } = await open(c);
      if (!(await isLead(ctx, me, card.project)))
        throw forbidden("只有專案負責人能改判");
      const { kind } = body;
      const reason = readText(body.reason, MAX_NOTE);
      if (!isKind(kind)) throw invalid("kind 只能是 content 或 text");
      if (!reason) throw invalid("改判要寫原因（reason）");
      const next = await nextCard(card);
      const last = revisionOf(await readRevisions(next.seq))?.last;
      if (last?.from !== card.seq)
        throw new ApiError(409, "NO_REVISION", "還沒發過改版");
      if (last.kind === kind)
        throw new ApiError(409, "SAME_KIND", `本來就是「${KINDS[last.kind]}」`);
      const at = nowIso();
      await addEvent(orm, next.seq, {
        stepId: STAGE,
        ev: "reviseKind",
        value: { of: last.seq, kind },
        reason,
        by: me.id,
        at,
      });
      await log(
        card.seq,
        me,
        at,
        `改判上游改版 v${last.n + 1}：${KINDS[last.kind]} → ${KINDS[kind]}（${reason}）`,
      );
      await tellRevision(
        ctx,
        me,
        card,
        next,
        { ...last, kind },
        last.state,
        at,
      );
      await recalculate(next.seq, ctx, me);
      return c.json({
        cardId: cardKey(card),
        revision: { to: cardKey(next), n: last.n, kind },
      });
    })
    .post("/api/cards/:id/revise-choice", async (c) => {
      const body = (await readJson(c.req.raw)) ?? {};
      const { me, ctx, card } = await open(c);
      const pending = await stage.pendingOf(card.seq);
      if (!pending)
        throw new ApiError(409, "NO_REVISION", "這張卡沒有在等選的改版");
      if (!(await stage.canChoose(ctx, me, card)))
        throw forbidden(
          "只有這張卡的負責人（人類）或專案負責人能選；AI 不能代選",
        );
      const { choice } = body;
      const reason = readText(body.reason, MAX_REASON);
      if (!isChoice(choice))
        throw invalid("choice 只能是 continue、redo 或 back");
      if (!reason) throw invalid("三種都要寫理由（reason）");
      const source = await cardOf(pending.from);
      const at = nowIso();
      if (choice === "back" && source)
        await sendBack(ctx, me, card, source, reason);
      if (choice === "redo") {
        const flow = await flowOf(card.seq);
        const first = flow?.steps.find(canRedo);
        if (flow && first)
          await addEvent(orm, card.seq, {
            stepId: first.id,
            ev: "back",
            value: {
              to: first.id,
              tos: [first.id],
              range: [first.id, ...descendants(flow, first.id)],
              from: first.id,
              why: "upstream",
            },
            reason,
            by: me.id,
            at,
          });
      }
      await addEvent(orm, card.seq, {
        stepId: STAGE,
        ev: "reviseChoice",
        value: { of: pending.seq, choice },
        reason,
        by: me.id,
        at,
      });
      const chosen = `選「${CHOICES[choice]}」（${reason}）`;
      const version = `v${pending.n + 1}`;
      await log(card.seq, me, at, `上游改版 ${version}：${chosen}`);
      if (source)
        await log(
          source.seq,
          me,
          at,
          `下一階段 ${cardKey(card)} 對改版 ${version} ${chosen}`,
        );
      await recalculate(card.seq, ctx, me);
      return c.json({ cardId: cardKey(card), choice });
    });
  return { routes };
}
