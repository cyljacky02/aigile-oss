// 讀卡片流程時順便做的：人數夠了但沒鎖版的補鎖、算逾時。和看板清單讀存好的狀態、流程以外的動作之後重算
import { and, desc, eq, isNotNull, ne, not, sql } from "drizzle-orm";
import type { Db, People, Person } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { anyOf, asStatement, type Orm } from "../../db/client.ts";
import {
  card_flows,
  card_log,
  card_msgs,
  card_step_events,
  cards,
  messages,
} from "../../db/schema.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import { STANDALONE } from "./flow-card-sync.ts";
import type { CardStep, TodoState } from "../flow-card-types.ts";
import { addEventIf, addLog, systemLog } from "./flow-card-writes.ts";
import type {
  CardPeople,
  LoadedFlow,
  LoadedNewFlow,
  NoFlow,
  ReleaseBatches,
  Scope,
  WorkflowView,
} from "../flow-loaded-types.ts";
import { stepTimeout } from "../state/flow-progress.ts";
import type { FlowQuestionNotices } from "../questions/flow-question-notices.ts";
import { hasV2, isV2 } from "../flow-rules.ts";
import { stateView, type StateView } from "../state/flow-saved-state.ts";
import { ownersOf } from "../flow-select.ts";
import type { FlowDefinition, Step } from "../flow-types.ts";

const CLOSED = ["已完成", "已封存"];
const MAX_ACTIVITY = 30;
const MAX_LOG = 500;

interface Deps extends Pick<CardPeople, "peopleMap" | "roleNamesIn"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  load: FlowCardLoad["load"];
  readLock: FlowCardLoad["readLock"];
  releaseBatches: Pick<ReleaseBatches, "flowFor" | "except">;
  workflowOf(projects: string[]): Promise<Record<string, FlowDefinition>>;
  v2On(project: string): Promise<boolean>;
  v2Projects(): Promise<string[]>;
  cardWorkflow(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow | null,
    me: Person | null,
  ): Promise<WorkflowView | null>;
  locking: Pick<
    FlowQuestionNotices,
    "nextVersion" | "lockedText" | "hasAnswered"
  >;
}
export function flowCardUpkeep({
  orm,
  db,
  nowIso,
  load,
  readLock,
  releaseBatches: { flowFor, except },
  workflowOf,
  v2On,
  v2Projects,
  cardWorkflow,
  locking: { nextVersion, lockedText, hasAnswered },
  peopleMap,
  roleNamesIn,
}: Deps) {
  // ---------- 補鎖版 ----------
  /** 確認的人數夠了；代簽的算在本人身上 */
  function confirmedBy({
    state,
    locked,
    openId,
    rounds,
    mode,
    confirmOwners,
  }: TodoState) {
    if (state !== "confirming" || locked || !openId) return null;
    const round = rounds.find(({ id }) => id === openId);
    const votes = round?.confirms ?? [];
    const by = votes.map((vote) => vote.onBehalf || vote.by.participantId);
    const isEnough =
      mode === "all"
        ? confirmOwners.length > 0 &&
          confirmOwners.every((id) => by.includes(id))
        : by.length > 0;
    return isEnough
      ? {
          by,
          about: Number(openId.slice(2)),
          last: votes.at(-1)?.by.participantId,
        }
      : null;
  }
  /** 以前寫到一半中斷的：人數夠了但沒鎖版。true：有補 */
  async function repairLocks(
    card: Card,
    { v2 }: LoadedNewFlow,
    steps: CardStep[],
    me: Person | null,
  ) {
    let isRepaired = false;
    for (const { stepId, name, actions = [] } of steps)
      for (const action of actions) {
        const found = confirmedBy(action);
        const opened = v2.events.find(({ seq }) => seq === found?.about);
        if (!found || !opened) continue;
        const { by, about, last } = found;
        const version = await nextVersion(card.seq);
        const at = nowIso();
        const place = { card, step: { id: stepId, name }, actionId: action.id };
        const isLocked = hasAnswered(
          place,
          about,
          eq(card_step_events.ev, "lock"),
        );
        const text = `流程「${name}」需求鎖版：第 ${version} 版（自動補鎖）`;
        await db.batch([
          asStatement(
            addEventIf(
              orm,
              card.seq,
              {
                stepId,
                conditionId: action.id,
                ev: "lock",
                round: about,
                value: { to: about, by, version, ...lockedText(opened) },
                by: last || me?.id || "system",
                at,
              },
              not(isLocked),
            ),
          ),
          asStatement(
            addLog(orm, systemLog(card.seq, at, text.slice(0, MAX_LOG))),
          ),
        ]);
        isRepaired = true;
      }
    return isRepaired;
  }

  // ---------- 逾時 ----------
  /** 有動靜：卡片負責人、做這一步的人、能同意或判的人，在卡上的訊息和紀錄 */
  function isInvolved(
    { owner_id: ownerId, project }: Card,
    people: People,
    step: Step,
    { conditions = [], actions = [] }: CardStep,
    id: string,
  ) {
    if (id === ownerId) return true;
    const person = people.get(id);
    const isOwner = ownersOf(step).some((owner) =>
      owner.kind === "person"
        ? owner.id === id
        : !!person && roleNamesIn(person, project).includes(owner.id),
    );
    if (isOwner) return true;
    const waiting = [
      ...conditions.flatMap((condition) => {
        if (condition.type === "judge")
          return [...condition.judges.ai, ...condition.judges.human];
        return "eligible" in condition ? (condition.eligible ?? []) : [];
      }),
      ...actions.flatMap(({ who = [], confirmers }) => [...who, ...confirmers]),
    ];
    return waiting.some(({ participantId }) => participantId === id);
  }
  async function addTimeouts(
    card: Card,
    { flow, people, marks, v2 }: LoadedNewFlow,
    steps: CardStep[],
  ) {
    const waiting = flow.steps.flatMap((step) => {
      const current = steps.find(({ stepId }) => stepId === step.id);
      const isTimed =
        isV2(step) &&
        step.conditions.trouble?.timeout &&
        current &&
        ["ready", "review"].includes(current.status);
      return isTimed ? [{ step, current }] : [];
    });
    if (!waiting.length) return;
    const activity = [
      ...(await orm
        .select({ id: messages.author_id, at: messages.created_at })
        .from(card_msgs)
        .innerJoin(messages, eq(messages.id, card_msgs.message_id))
        .where(eq(card_msgs.card_seq, card.seq))
        .orderBy(desc(messages.seq))
        .limit(MAX_ACTIVITY)),
      ...(await orm
        .select({ id: card_log.by_id, at: card_log.at })
        .from(card_log)
        .where(and(eq(card_log.card_seq, card.seq), ne(card_log.via, "系統")))
        .orderBy(desc(card_log.at))
        .limit(MAX_ACTIVITY)),
    ];
    for (const { step, current } of waiting) {
      const last = activity
        .filter(({ id }) => isInvolved(card, people, step, current, id))
        .map(({ at }) => at)
        .sort()
        .at(-1);
      const timeout = stepTimeout({
        flow,
        step,
        startAt: v2.lock.at,
        marks,
        events: v2.events,
        activity: last,
        now: Date.now(),
      });
      if (!timeout) continue;
      // 只給排程用，不出現在 API
      for (const name of ["remindNow", "thenNow"] as const)
        Object.defineProperty(timeout, name, { enumerable: false });
      current.timeout = timeout;
    }
  }

  // ---------- 看板清單 ----------
  async function newFlowSeqs(list: Card[]) {
    if (!list.length) return [];
    const projects = await v2Projects();
    return list
      .filter(({ project }) => projects.includes(project))
      .map(({ seq }) => seq);
  }
  const readStates = (seqs: number[]) =>
    orm
      .select({ seq: card_flows.card_seq, state: card_flows.state })
      .from(card_flows)
      .where(
        and(isNotNull(card_flows.state), anyOf(card_flows.card_seq, seqs)),
      );
  /** 還寫著「等確認」、有確認但沒鎖版的卡：算一次就會補鎖，不用等人打開 */
  async function repairListed(
    states: { seq: number; state: string | null }[],
    ctx: Scope,
  ) {
    const waiting = states
      .filter(
        ({ state }) => stateView(state ?? "", new Map())?.act === "confirm",
      )
      .map(({ seq }) => seq);
    if (!waiting.length) return false;
    const half = await orm
      .selectDistinct({ seq: card_step_events.card_seq })
      .from(card_step_events)
      .where(
        and(
          anyOf(card_step_events.card_seq, waiting),
          eq(card_step_events.ev, "confirm"),
          sql`not exists (
            select 1 from ${card_step_events} locked
            where locked.card_seq = ${card_step_events.card_seq}
              and locked.step_id = ${card_step_events.step_id}
              and locked.condition_id = ${card_step_events.condition_id}
              and locked.ev = 'lock' and locked.round = ${card_step_events.round})`,
        ),
      );
    for (const { seq } of half) {
      const card = await readCard(seq);
      if (card)
        await cardWorkflow(card, ctx, null, null).catch((error: Error) =>
          console.error("repair unlocked confirm failed:", error.message),
        );
    }
    return half.length > 0;
  }
  async function readCard(seq: number) {
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card as Card | undefined;
  }
  /** 卡片編號 → 欄和那一句話 */
  async function flowViews(list: Card[], ctx: Scope) {
    const views = new Map<number, StateView>();
    const seqs = await newFlowSeqs(list);
    if (!seqs.length) return views;
    const people = await peopleMap(ctx);
    let states = await readStates(seqs);
    if (await repairListed(states, ctx)) states = await readStates(seqs);
    for (const { seq, state } of states) {
      const view = stateView(state ?? "", people);
      if (view) views.set(seq, view);
    }
    return views;
  }
  /** 這幾張裡哪些是流程管的 */
  async function flowSeqs(list: Card[]) {
    const seqs = await newFlowSeqs(list);
    const states = seqs.length ? await readStates(seqs) : [];
    return new Set(states.map(({ seq }) => seq));
  }

  // ---------- 給別的模組用 ----------
  /** 流程管的卡，狀態不能手改 */
  async function flowManaged(card: Card) {
    const { type, project, status, seq } = card;
    if (STANDALONE.includes(type) || !(await v2On(project))) return false;
    const lock = await readLock(seq);
    if (lock) return lock.flow_id !== "";
    if (CLOSED.includes(status)) return false;
    const definition = (await workflowOf([project]))[project];
    return (
      definition?.mode === "configured" &&
      hasV2(flowFor(definition, card, await except(seq)))
    );
  }
  /** 接單、換人、送審、上傳比較、同意之後重算；算不出來不影響那個動作 */
  async function syncFlow(
    seq: number,
    ctx: Scope,
    previous: LoadedFlow | null = null,
    me: Person | null = null,
  ) {
    const card = seq ? await readCard(seq) : undefined;
    if (!card || !(await v2On(card.project))) return;
    try {
      const loaded = previous ? await load(card, ctx, previous) : null;
      await cardWorkflow(card, ctx, loaded, me);
    } catch (error) {
      console.error(
        "flow status failed:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  return {
    repairLocks,
    addTimeouts,
    flowViews,
    flowSeqs,
    flowManaged,
    syncFlow,
  };
}
export type FlowCardUpkeep = ReturnType<typeof flowCardUpkeep>;
