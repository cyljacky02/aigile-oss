// 以前「下一階段」連起來的卡：上一張、下一張是誰，交了什麼，上游改版了沒。現在不會再連新的，舊的照樣能看、能退回
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ApiError, type Person } from "../../api.ts";
import { everClaimed } from "../../cards/card-team.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_flows, card_step_events, cards } from "../../db/schema.ts";
import type { StepEvent } from "../flow-card-types.ts";
import type { CardPeople, Scope } from "../flow-loaded-types.ts";
import { parseValue } from "../state/flow-progress.ts";
import { isDecision } from "../flow-rules.ts";
import { SYSTEM_ACTIONS } from "../flow-select.ts";
import type { Flow, Step } from "../flow-types.ts";

/** 這些事件的 step_id */
export const STAGE = "_stage";
const MAX_BACK = 3;
const CLOSED = ["已完成", "已封存"];

/** 上一階段交的東西 */
export interface StageOutput {
  step: string;
  label?: string;
  value: string;
  docs?: object[];
}
export type RevisionKind = "content" | "text";
/** 下一段做到哪：結案不動、還沒開工直接換、做到一半要人選 */
export type RevisionState = "closed" | "fresh" | "doing";
interface StageLink {
  from?: number;
  to?: number;
  flow?: string;
  outputs?: StageOutput[];
  joined?: boolean;
}
export interface RevisionFields {
  from: number;
  /** 第幾次改版 */
  n: number;
  kind: RevisionKind;
  note: string;
  state: RevisionState;
  outputs: StageOutput[];
}
export interface Revision extends RevisionFields {
  seq: number;
  by: string;
  at: string;
}
type StageFlow = Pick<Flow, "steps"> & { next?: { maxBack?: number } };
type StageEvent = Pick<
  StepEvent,
  "seq" | "ev" | "value" | "reason" | "by_id" | "at"
>;

export const noStage = (message: string) =>
  new ApiError(409, "NO_STAGE", message);
/** 退回的目的地：人做的步驟 */
export const canRedo = (step: Step) =>
  !isDecision(step) &&
  !("auto" in step && step.auto) &&
  !SYSTEM_ACTIONS.has(step.action);
export const maxBackOf = (flow: StageFlow | null) =>
  flow?.next?.maxBack || MAX_BACK;

/** pending：內容有改、下一段做到一半、還沒有人選 */
export function revisionOf(
  events: StageEvent[],
): { last: Revision; pending: Revision | null } | null {
  let pending: Revision | null = null;
  let last: Revision | null = null;
  const about = (event: StageEvent) =>
    parseValue<{ of: number }>(event.value).of ?? NaN;
  for (const event of events.filter(({ ev }) => ev === "revise")) {
    // 負責人改判過的，以最後一次為準
    const judged = events.findLast(
      (item) => item.ev === "reviseKind" && about(item) === event.seq,
    );
    const saved = parseValue<RevisionFields>(event.value) as RevisionFields;
    const revision: Revision = {
      ...saved,
      kind: judged
        ? parseValue<RevisionFields>(judged.value).kind!
        : saved.kind,
      seq: event.seq,
      by: event.by_id,
      at: event.at,
    };
    const isChosen = events.some(
      (item) => item.ev === "reviseChoice" && about(item) >= event.seq,
    );
    if (isChosen) pending = null;
    else if (revision.kind === "content" && revision.state === "doing")
      pending = revision;
    last = revision;
  }
  return last && { last, pending };
}

interface Deps extends Pick<CardPeople, "peopleMap" | "roIn" | "isManager"> {
  orm: Orm;
  cardKey(card: Card): string;
}
export function flowStage({ orm, cardKey, peopleMap, roIn, isManager }: Deps) {
  async function cardOf(seq: number | undefined): Promise<Card | null> {
    if (!seq) return null;
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card ?? null;
  }
  async function lockOf(seq: number) {
    const [lock] = await orm
      .select()
      .from(card_flows)
      .where(eq(card_flows.card_seq, seq));
    return lock as typeof lock | undefined;
  }
  async function flowOf(seq: number): Promise<StageFlow | null> {
    const lock = await lockOf(seq);
    return lock ? { steps: [], ...parseValue<StageFlow>(lock.snapshot) } : null;
  }
  /** 一張卡可以是別人的下一階段（from），又有自己的下一階段（to） */
  async function linkOf(seq: number, side: "from" | "to") {
    const from = sql`${card_step_events.value}::json ->> 'from'`;
    const [event] = await orm
      .select({ value: card_step_events.value })
      .from(card_step_events)
      .where(
        and(
          eq(card_step_events.card_seq, seq),
          eq(card_step_events.step_id, STAGE),
          eq(card_step_events.ev, "stage"),
          side === "from" ? sql`${from} is not null` : sql`${from} is null`,
        ),
      )
      .orderBy(asc(card_step_events.seq))
      .limit(1);
    return parseValue<StageLink>(event?.value ?? null);
  }
  const readRevisions = (seq: number): Promise<StageEvent[]> =>
    orm
      .select()
      .from(card_step_events)
      .where(
        and(
          eq(card_step_events.card_seq, seq),
          eq(card_step_events.step_id, STAGE),
          inArray(card_step_events.ev, [
            "revise",
            "reviseKind",
            "reviseChoice",
          ]),
        ),
      )
      .orderBy(asc(card_step_events.seq))
      .then((rows) => rows);

  const isLead = async (ctx: Scope, me: Person, project: string) =>
    me.kind === "human" &&
    !roIn(me, project) &&
    (await isManager(ctx, me, project));
  /** 改版後要繼續、重做還是退回：卡片負責人是人就他，或專案負責人 */
  const canChoose = async (ctx: Scope, me: Person, card: Card) =>
    me.kind === "human" &&
    !roIn(me, card.project) &&
    (me.id === card.owner_id || (await isManager(ctx, me, card.project)));

  /** 還在等人選的改版 */
  async function pendingOf(seq: number) {
    const pending = revisionOf(await readRevisions(seq))?.pending;
    return pending && (await linkOf(seq, "from")).from === pending.from
      ? pending
      : null;
  }
  /** 標步驟、交東西、同意、選答案之前：上游改版了就擋住 */
  async function assertNotRevised({ seq }: Card) {
    const pending = await pendingOf(seq);
    if (!pending) return;
    const { n, note } = pending;
    const source = await cardOf(pending.from);
    throw new ApiError(
      409,
      "UPSTREAM_CHANGED",
      `上游 ${source ? cardKey(source) : ""} 改版了（v${n} → v${n + 1}：${note}），這張卡暫停；要人在卡片上選「繼續／重做／退回」。AI 不能代選，請發 [需確認]。`,
    );
  }
  /** 卡片那一句：等人選的是哪張卡的改版 */
  async function upstreamWait({ seq }: Card) {
    const pending = await pendingOf(seq);
    if (!pending) return null;
    const source = await cardOf(pending.from);
    return { card: source ? cardKey(source) : "" };
  }
  async function progressOf(card: Card): Promise<RevisionState> {
    if (CLOSED.includes(card.status)) return "closed";
    const state = (await lockOf(card.seq))?.state;
    const isFresh = state
      ? state.includes('"kind":"notStarted"')
      : card.status === "待處理";
    return isFresh ? "fresh" : "doing";
  }

  // ---------- 畫面和 AI 看的 ----------
  async function previousStage(
    ctx: Scope,
    me: Person | null,
    card: Card,
    events: StepEvent[],
    link: StageLink & { from: number },
  ) {
    const source = await cardOf(link.from);
    const flow = await flowOf(link.from);
    const max = maxBackOf(flow);
    const used = events.filter(({ ev }) => ev === "stageBack").length;
    const mayBack =
      !!me &&
      (me.id === card.owner_id || (await isLead(ctx, me, card.project)));
    return {
      from: source && {
        cardId: cardKey(source),
        title: source.title,
        status: source.status,
        flowName: link.flow || "",
        ...(link.outputs?.length ? { outputs: link.outputs } : {}),
      },
      back: {
        used,
        max,
        steps: (flow?.steps ?? [])
          .filter(canRedo)
          .map(({ id, name }) => ({ stepId: id, name })),
        ...(mayBack ? { canBack: used < max } : {}),
      },
      text: source
        ? `上一階段：${cardKey(source)}（流程「${link.flow || ""}」）走完交過來的；上一階段交的東西有問題要退回：請寫原因找專案負責人，由人按退回（已退 ${used}／${max} 次）。`
        : null,
    };
  }
  async function nextStage(
    ctx: Scope,
    me: Person | null,
    card: Card,
    to: number,
  ) {
    const next = await cardOf(to);
    if (!next) return null;
    const isMyLead = !!me && (await isLead(ctx, me, card.project));
    const theirs = me ? revisionOf(await readRevisions(next.seq))?.last : null;
    return {
      cardId: cardKey(next),
      title: next.title,
      status: next.status,
      claimed: await everClaimed(orm, next.seq),
      ...(isMyLead || me?.id === card.owner_id ? { canRevise: true } : {}),
      ...(theirs?.from === card.seq
        ? {
            revision: {
              n: theirs.n,
              kind: theirs.kind,
              note: theirs.note,
              ...(isMyLead ? { canRejudge: true } : {}),
            },
          }
        : {}),
    };
  }
  async function revisionView(ctx: Scope, me: Person | null, card: Card) {
    const found = revisionOf(await readRevisions(card.seq));
    if (!found) return null;
    const { pending } = found;
    const { from, n, kind, note, at, by, outputs } = pending ?? found.last;
    const source = await cardOf(from);
    const people = await peopleMap(ctx);
    return {
      cardId: source ? cardKey(source) : "",
      n,
      kind,
      note,
      at,
      by: people.get(by)?.name || "",
      pending: !!pending,
      ...(outputs?.length ? { outputs } : {}),
      ...(pending && me && (await canChoose(ctx, me, card))
        ? { canChoose: true }
        : {}),
    };
  }
  /** 卡片上的「上一階段／下一階段」；text 是給 AI 的 */
  async function view(
    card: Card,
    events: StepEvent[],
    me: Person | null = null,
    ctx: Scope = {},
  ) {
    const ofStage = events.filter(({ step_id }) => step_id === STAGE);
    // 以前標成緊急的，下一階段不算
    const isUrgent = ofStage.some(({ ev }) => ev === "collectionUrgent");
    const links = ofStage
      .filter(({ ev }) => ev === "stage")
      .map(({ value }) => parseValue<StageLink>(value))
      .filter(({ joined, from }) => !joined && (!isUrgent || from));
    if (!links.length) return null;
    const link = {
      ...links.find(({ from }) => from),
      ...links.find(({ from }) => !from),
    };
    const { from, to } = link;
    const previous = from
      ? await previousStage(ctx, me, card, events, { ...link, from })
      : null;
    const next = to ? await nextStage(ctx, me, card, to) : null;
    const revision = await revisionView(ctx, me, card);
    if (!previous?.from && !next) return null;
    const { n = 0, pending = false, outputs } = revision ?? {};
    const lines = [
      previous?.text,
      pending
        ? `上游改版 v${n} → v${n + 1}：這張卡暫停，不要做。等人在卡片上選繼續／重做／退回；你不能代選，需要的話發 [需確認]。`
        : null,
    ].filter(Boolean);
    return {
      ...(previous?.from
        ? { from: { ...previous.from, ...(outputs ? { outputs } : {}) } }
        : {}),
      ...(previous ? { back: previous.back } : {}),
      ...(next ? { to: next } : {}),
      ...(revision ? { revision } : {}),
      ...(lines.length ? { text: lines.join("\n") } : {}),
    };
  }
  return {
    view,
    assertNotRevised,
    upstreamWait,
    cardOf,
    flowOf,
    linkOf,
    readRevisions,
    pendingOf,
    progressOf,
    isLead,
    canChoose,
  };
}
export type FlowStage = ReturnType<typeof flowStage>;
