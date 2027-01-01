// 卡片在哪一欄、那一句話，由流程算好存起來（card_flows.state），看板直接讀。跟存的不一樣才寫，走完就自動結案
import { and, eq, sql } from "drizzle-orm";
import type { Db, Person, Statement } from "./api.ts";
import * as cardState from "./card-state.js";
import type { CloseSelection } from "./card-status.ts";
import { everClaimed } from "./card-team.ts";
import type { Card } from "./card-view.ts";
import { type Orm } from "./db/client.ts";
import { card_flows, cards } from "./db/schema.ts";
import type { FlowCardFinish } from "./flow-card-finish.ts";
import type { AppliedState } from "./flow-card-state.ts";
import type { WorkflowStep } from "./flow-card-steps.ts";
import type { CardStep } from "./flow-card-types.ts";
import { addLog, systemLog } from "./flow-card-writes.ts";
import type { CardPeople, LoadedNewFlow, Scope } from "./flow-loaded-types.ts";
import { stateView, type SavedState } from "./flow-saved-state.ts";
import { ownersOf } from "./flow-select.ts";
import type { FlowStage } from "./flow-stage.ts";
import { closedByHand, flowStatus, manualStatus } from "./flow-status.ts";
import type { StatusInput } from "./flow-status-work.ts";

const DONE = "已完成";
const ARCHIVED = "已封存";
/** 欄不歸流程管 */
export const STANDALONE = ["決策", "人類紀錄"];
/** 已經在等別的，上游改版不用再擋 */
const SETTLED = ["done", "stageWait", "paused"];
/** 平台自己發的、別人發來的，不算有人開始做 */
const NOT_STARTED = [
  "ask",
  "assign",
  "timeout",
  "timeoutThen",
  "version",
  "revise",
  "reviseKind",
];

interface Deps extends CardPeople {
  orm: Orm;
  /** 只給 card-state.js 組好的 SQL 用：卡片狀態的寫入都從那裡來 */
  db: Pick<Db, "run">;
  nowIso(): string;
  upstreamWait: FlowStage["upstreamWait"];
  /** 欄換了：母子卡、關聯卡、通知 */
  afterStatus(
    ctx: Scope,
    me: Person,
    card: Card,
    from: string,
    to: string,
    selection?: CloseSelection,
  ): Promise<unknown>;
  finish: FlowCardFinish;
}
export function flowCardSync({
  orm,
  db,
  nowIso,
  upstreamWait,
  afterStatus,
  finish: { returnToCreator, askParent },
  peopleMap,
  projectsOf,
  roIn,
  roleNamesIn,
}: Deps) {
  /** 誰做這一步；還沒指定給誰、卡片負責人也不擔任，就是設定的人或角色 */
  function doersOf(
    { owner_id: ownerId, project }: Card,
    { flow, people }: LoadedNewFlow,
    { doer, stepId }: CardStep,
  ) {
    if (doer) return { ids: [doer.participantId], role: null };
    const owners = ownersOf(flow.steps.find(({ id }) => id === stepId));
    const idsOf = (wanted: string) =>
      owners.filter(({ kind }) => kind === wanted).map(({ id }) => id);
    const persons = idsOf("person");
    const roles = idsOf("role");
    const owner = people.get(ownerId ?? "");
    const isInRole =
      owner?.status === "active" &&
      projectsOf(owner).includes(project) &&
      !roIn(owner, project) &&
      roles.some((role) => roleNamesIn(owner, project).includes(role));
    if (ownerId && (persons.includes(ownerId) || isInRole))
      return { ids: [ownerId], role: null };
    return { ids: persons, role: roles[0] || null };
  }
  async function isStarted(
    { seq, status }: Card,
    { marks, v2: { events, lock } }: LoadedNewFlow,
  ) {
    if (marks.length) return true;
    const isMoved = events.some(
      ({ by_id, ev }) => by_id !== "system" && !NOT_STARTED.includes(ev),
    );
    if (isMoved) return true;
    const wasStarted = lock.state
      ? !lock.state.includes('"kind":"notStarted"')
      : status === "進行中";
    return wasStarted || everClaimed(orm, seq);
  }
  /** 現在該是什麼狀態；null 是流程還沒開始，或沒有步驟 */
  async function nextState(
    card: Card,
    loaded: LoadedNewFlow,
    steps: WorkflowStep[],
    { leads, eligible }: AppliedState,
  ): Promise<SavedState | null> {
    const { flow, people, review, v2 } = loaded;
    const { events } = v2;
    const doers = (step: CardStep) => doersOf(card, loaded, step);
    const escalators: StatusInput["escalators"] = (back) => {
      const who = back?.escalate;
      if (!who || who.kind === "lead") return leads;
      return who.kind === "person" ? [who.id] : eligible([who]);
    };
    const computed = flowStatus({
      steps,
      events,
      started: await isStarted(card, loaded),
      ownerId: card.owner_id,
      doers,
      escalators,
      review,
      leads,
      isHuman: (id) => people.get(id)?.kind === "human",
    });
    const manual = manualStatus(events);
    let state = computed as SavedState | null;
    if (manual) {
      const { status = "", waiting, parent } = manual;
      state = parent
        ? { column: status, kind: "parentClosed", parent }
        : {
            ...computed,
            column: status,
            kind: waiting ? "manualWaiting" : "manualStatus",
          };
    }
    const isWaitingParent =
      state?.kind === "done" &&
      !closedByHand(events) &&
      !manual &&
      flow.after &&
      !card.parent_seq &&
      card.status !== DONE &&
      !events.some(({ ev }) => ev === "parentPicked");
    if (state && isWaitingParent)
      Object.assign(state, {
        column: "待處理",
        pickParent: true,
        parentOptions: flow.after,
      });
    // 上游改版：暫停等人選
    const upstream =
      state && !manual && !SETTLED.includes(state.kind)
        ? await upstreamWait(card)
        : null;
    if (state && upstream) {
      const human = [card.owner_id, ...(state.waits ?? [])].find(
        (id) => people.get(id ?? "")?.kind === "human",
      );
      const { stepId, stepName } = state;
      state = {
        column: "待確認",
        kind: "upstream",
        card: upstream.card,
        waits: human ? [human] : leads.slice(0, 5),
        ...(stepId ? { stepId, stepName } : {}),
      };
    }
    if (!state) return null;
    const { stepId } = state;
    const current = steps.find((step) => step.stepId === stepId);
    if (current && !current.auto) {
      const ids =
        current.kind === "decision" ? (state.waits ?? []) : doers(current).ids;
      const [only] = ids;
      const isOne = ids.length === 1 && people.get(only)?.status === "active";
      state.ownerId = isOne ? only : null;
    }
    if (!manual && ![...SETTLED, "upstream"].includes(state.kind)) {
      const turns = steps
        .filter(
          (step) =>
            step.skills?.length &&
            step.status === "ready" &&
            step.phase === "doing" &&
            !step.noDoer &&
            !step.stopped,
        )
        .flatMap((step) =>
          doers(step)
            .ids.filter((id) => people.get(id)?.kind === "ai")
            .map((ai) => ({
              ai,
              refs: step.skills?.map(({ name, version, fixed }) => ({
                name,
                version: fixed ? version : null,
              })),
            })),
        );
      if (turns.length) state.skillTurns = turns;
    }
    return state;
  }

  /** 換欄。autoClose：走完自動結案，同時算驗收過 */
  async function moveCard(
    ctx: Scope,
    me: Person | null,
    card: Card,
    loaded: LoadedNewFlow,
    state: SavedState,
    autoClose: boolean,
    at: string,
  ) {
    const { seq, status: from } = card;
    const { column: to, doneBy, doneAt } = state;
    const hand = closedByHand(loaded.v2.events);
    const isEnd = to === DONE;
    const by = isEnd ? hand?.by || doneBy || card.owner_id || "system" : null;
    const endedAt = isEnd ? doneAt || at : null;
    const set = autoClose
      ? {
          done_by: by,
          done_at: doneAt || card.done_at || at,
          verified_by: "system",
          verified_at: at,
        }
      : {
          done_by: by,
          done_at: endedAt,
          ...(isEnd ? {} : { verified_by: null, verified_at: null }),
        };
    const unchanged = autoClose
      ? "seq = ? AND status = ? AND verified_at IS NULL"
      : "seq = ? AND status = ?";
    const text = autoClose
      ? "流程走完自動結案"
      : `狀態 ${from} → ${to}（流程）`;
    const { update, log } = cardState.transition(
      card,
      to,
      { by: "system", via: "系統", text },
      { at, set, where: [unchanged, [seq, from]] },
    );
    const [statement, args] = update as Statement;
    const { changes } = await db.run(statement, ...args);
    if (!changes) return false;
    if (log) await addLog(orm, systemLog(seq, at, text));
    Object.assign(card, {
      status: to,
      ...set,
      done_at: isEnd ? doneAt || card.done_at || at : null,
    });
    const actor =
      me ?? (await peopleMap(ctx)).get(card.done_by || card.owner_id || "");
    if (actor)
      await afterStatus(
        ctx,
        actor,
        card,
        from,
        to,
        autoClose
          ? { flowOnly: true }
          : (hand?.childSelection as CloseSelection | undefined),
      );
    if (isEnd) await returnToCreator(card, loaded.people, at);
    return true;
  }
  /** 只管沒封存的卡；套上流程之前就完成的不動 */
  async function syncState(
    card: Card,
    loaded: LoadedNewFlow,
    steps: WorkflowStep[],
    applied: AppliedState,
    ctx: Scope,
    me: Person | null,
  ) {
    const { people, v2 } = loaded;
    const { lock, events } = v2;
    const saved = () => (lock.state ? stateView(lock.state, people) : null);
    const isUntouched =
      STANDALONE.includes(card.type) ||
      card.status === ARCHIVED ||
      (card.status === DONE && !lock.state);
    if (isUntouched) return saved();
    const state = await nextState(card, loaded, steps, applied);
    if (!state) return saved();
    const text = JSON.stringify(state);
    const { column, kind } = state;
    const autoClose =
      kind === "done" &&
      column === DONE &&
      !closedByHand(events) &&
      !manualStatus(events) &&
      !card.verified_at;
    if (text === lock.state && card.status === column && !autoClose)
      return stateView(text, people);

    const at = nowIso();
    // 存的還是讀到的那個才寫，晚算完的舊結果不會蓋掉新的
    const written = await orm
      .update(card_flows)
      .set({ state: text })
      .where(
        and(
          eq(card_flows.card_seq, card.seq),
          sql`coalesce(${card_flows.state}, '') = ${lock.state || ""}`,
        ),
      )
      .returning();
    if (!written.length) return stateView(text, people);
    const { version } = card;
    let isMoved: boolean;
    if (autoClose || card.status !== column)
      isMoved = await moveCard(ctx, me, card, loaded, state, autoClose, at);
    else {
      const touched = await orm
        .update(cards)
        .set({ updated_at: at, version: sql`${cards.version} + 1` })
        .where(eq(cards.seq, card.seq))
        .returning();
      isMoved = touched.length > 0;
    }
    if (isMoved) Object.assign(card, { updated_at: at, version: version + 1 });
    lock.state = text;
    if (state.pickParent)
      await askParent(ctx, me, card, loaded, applied.leads).catch(() => null);
    return stateView(text, people);
  }
  return { syncState };
}
export type FlowCardSync = ReturnType<typeof flowCardSync>;
