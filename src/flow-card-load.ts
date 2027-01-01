// 讀一張卡走流程要用的資料：鎖的那一版流程、發生過的事、請示和同意、審查。畫面和標步驟都用這一份，判斷才會一致
import { and, asc, desc, eq } from "drizzle-orm";
import type { People } from "./api.ts";
import { DB_CHILD_SQL } from "./card-db.js";
import { parentFlow } from "./card-parents.ts";
import type { Card } from "./card-view.ts";
import { textCondition, type Orm } from "./db/client.ts";
import {
  card_flows,
  card_sizes,
  card_step_events,
  card_steps,
} from "./db/schema.ts";
import type { CardSize, StepEvent, StepMark } from "./flow-card-types.ts";
import type {
  CardPeople,
  CardReview,
  Leaders,
  LoadedFlow,
  Lock,
  LockedFlow,
  NewerFlow,
  NoFlow,
  ReleaseBatches,
  SavedSize,
  Scope,
} from "./flow-loaded-types.ts";
import { readAsks, readUploads } from "./flow-card-asks.ts";
import { hasV2, isV2, PROTECT_ACTIONS } from "./flow-rules.ts";
import { BUILTIN_COMPLETION } from "./flow-select.ts";
import { afterManualClose, closedByHand } from "./flow-status.ts";
import type { Flow, FlowDefinition } from "./flow-types.ts";
import type { Waiver } from "./project-approval-rules.ts";
import type { Repo } from "./review-rules.ts";

const CLOSE_SKIPPED = "直接結案略過：";
const CLOSED = ["已完成", "已封存", "已取消"];

interface Deps extends CardPeople {
  orm: Orm;
  nowIso(): string;
  cardKey(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  releaseBatches: ReleaseBatches;
  /** 唯讀名單、專案角色是快取，用之前要先載入 */
  memberReady(): Promise<unknown>;
  reposMap(): Promise<Record<string, { items: Repo[] } | undefined>>;
  workflowOf(
    projects: string[],
    ctx?: Scope,
  ): Promise<Record<string, FlowDefinition>>;
  reviewOf(card: Card, ctx: Scope): Promise<CardReview>;
  /** 專案開了新版流程沒 */
  v2On(project: string): Promise<boolean>;
  projectActionWaivers(
    project: string,
    ctx: Scope,
  ): Promise<Map<string, Waiver>>;
}

export function flowCardLoad({
  orm,
  nowIso,
  cardKey,
  releaseBatches: { flowFor, except, batchRows },
  memberReady,
  reposMap,
  workflowOf,
  reviewOf,
  v2On,
  projectActionWaivers,
  peopleMap,
  projectsOf,
  roIn,
  isManager,
}: Deps) {
  /** 專案裡能操作的人類 */
  const humansIn = (people: People, project: string) =>
    [...people.values()]
      .filter(
        (person) =>
          person.kind === "human" &&
          person.status === "active" &&
          projectsOf(person).includes(project) &&
          !roIn(person, project),
      )
      .map(({ id }) => id);
  async function leadersOf(
    ctx: Scope,
    people: People,
    card: Pick<Card, "project" | "created_by">,
  ): Promise<Leaders> {
    const humans = humansIn(people, card.project);
    const leads: string[] = [];
    for (const id of humans)
      if (await isManager(ctx, people.get(id)!, card.project)) leads.push(id);
    // AI 開的卡，提出的人是它的主人
    const maker = people.get(card.created_by);
    const requester = maker?.kind === "ai" ? maker.owner_id : card.created_by;
    return {
      leads,
      requester: requester && humans.includes(requester) ? requester : null,
    };
  }

  const readLock = async (seq: number): Promise<Lock | undefined> => {
    const [lock] = await orm
      .select()
      .from(card_flows)
      .where(eq(card_flows.card_seq, seq));
    return lock;
  };
  const readEvents = (seq: number): Promise<StepEvent[]> =>
    orm
      .select()
      .from(card_step_events)
      .where(eq(card_step_events.card_seq, seq))
      .orderBy(asc(card_step_events.seq))
      .then((rows) => rows);
  /** 沒人設過就照「有動資料庫」走，結案的不算；子卡有動，這張一定有動 */
  async function readSize(card: Card): Promise<SavedSize> {
    const [[row], { rows }] = await Promise.all([
      orm
        .select()
        .from(card_sizes)
        .where(eq(card_sizes.card_seq, card.seq))
        .orderBy(desc(card_sizes.seq))
        .limit(1),
      orm.execute<Pick<Card, "seq" | "project" | "proj_no">>(
        textCondition(DB_CHILD_SQL, [card.seq, card.project, card.project]),
      ),
    ]);
    const size: SavedSize = row
      ? {
          size: row.size as CardSize["size"],
          touchesDb: !!row.touches_db,
          by: row.by_id,
          at: row.at,
          set: true,
        }
      : {
          size: "major",
          touchesDb: !CLOSED.includes(card.status),
          set: false,
        };
    const [child] = rows;
    return child ? { ...size, touchesDb: true, basis: cardKey(child) } : size;
  }

  /** 專案的流程跟卡片鎖的不一樣。比的是卡片鎖的那一條，不一定是卡片類型對到的 */
  function newerOf(
    lock: Lock,
    locked: Flow,
    { flows, revision }: FlowDefinition,
  ): NewerFlow | null {
    const own = flows.find(({ id }) => id === locked.id);
    const change = { from: lock.revision, to: revision };
    if (!own) return { ...change, gone: true };
    const isChanged =
      lock.revision < revision &&
      hasV2(own) &&
      JSON.stringify(own) !== lock.snapshot;
    return isChanged ? change : null;
  }
  /** 卡片第一次用到新版流程時鎖版，之後照鎖的走 */
  async function lockedFlow(
    card: Card,
    definition: FlowDefinition,
    flow: Flow | null | undefined,
  ) {
    let lock = await readLock(card.seq);
    if (lock?.flow_id === "") return "manual";
    const fresh = !lock && !!flow && hasV2(flow);
    if (fresh) {
      await orm
        .insert(card_flows)
        .values({
          card_seq: card.seq,
          flow_id: flow.id,
          revision: definition.revision,
          snapshot: JSON.stringify(flow),
          from_step: null,
          set_by: "system",
          at: nowIso(),
        })
        .onConflictDoNothing({ target: card_flows.card_seq });
      lock = await readLock(card.seq);
    }
    if (!lock) return null;
    const saved = JSON.parse(lock.snapshot) as
      (Flow & { collection?: unknown }) | null;
    if (!saved || !hasV2(saved)) return null;
    const [events, size] = await Promise.all([
      readEvents(card.seq),
      readSize(card),
    ]);
    const v2: LockedFlow = {
      lock,
      fresh,
      newer: newerOf(lock, saved, definition),
      ...(saved.collection ? { upgradedFromCollection: true } : {}),
      events: afterManualClose(events),
      size,
    };
    return { flow: parentFlow(saved), v2 };
  }

  const readMarks = (seq: number, flowId: string): Promise<StepMark[]> =>
    orm
      .select({
        step_id: card_steps.step_id,
        name: card_steps.name,
        status: card_steps.status,
        revision: card_steps.revision,
        reason: card_steps.reason,
        sha: card_steps.sha,
        by_id: card_steps.by_id,
        at: card_steps.at,
      })
      .from(card_steps)
      .where(and(eq(card_steps.card_seq, seq), eq(card_steps.flow_id, flowId)))
      .then((rows) => rows);

  /** previous：同一次請求前面讀過的。設定和人沿用，步驟和事件重讀 */
  async function load(
    card: Card,
    ctx: Scope,
    previous: LoadedFlow | null = null,
  ): Promise<LoadedFlow | NoFlow> {
    const { project } = card;
    const [definition, exceptions, , isNew] = await Promise.all([
      previous?.definition ??
        workflowOf([project], ctx).then((found) => found[project]),
      previous?.exceptions ?? except(card.seq),
      previous ? null : memberReady(),
      v2On(project),
    ]);
    const byType =
      definition.mode === "configured"
        ? flowFor(definition, card, exceptions)
        : null;
    const locked = isNew ? await lockedFlow(card, definition, byType) : null;
    if (locked === "manual")
      return { definition, flow: null, exceptions, manual: true };
    const flow = locked?.flow ?? byType;
    const v2 = locked?.v2 ?? null;
    if (!flow) return { definition, flow: null, exceptions };

    const { steps } = flow;
    const needsUploads =
      !!v2 ||
      steps.some(({ completion }) => BUILTIN_COMPLETION.includes(completion));
    // 找請示要掃訊息，流程有要人同意的步驟才查（PLAT-635）
    const needsAsks = steps.some(({ approval }) => approval?.required);
    const hasProtected = steps.some(
      (step) => PROTECT_ACTIONS.has(step.action) && isV2(step),
    );
    const [
      people,
      savedMarks,
      { recs, asks },
      uploads,
      repos,
      review,
      waivers,
    ] = await Promise.all([
      previous?.people ?? peopleMap(ctx),
      readMarks(card.seq, flow.id),
      needsAsks ? readAsks(orm, card, cardKey(card)) : { recs: [], asks: [] },
      needsUploads ? readUploads(orm, card) : { sets: [], requests: [] },
      previous?.repos ?? reposMap().then((all) => all[project]?.items ?? []),
      reviewOf(card, ctx).catch(() => null),
      v2 && hasProtected ? projectActionWaivers(project, ctx) : null,
    ]);
    // 直接結案又重開：結案時替他略過的不算
    const isReopened = v2 && !closedByHand(v2.events);
    const marks = isReopened
      ? savedMarks.filter(
          ({ status, reason }) =>
            !(status === "skipped" && reason?.startsWith(CLOSE_SKIPPED)),
        )
      : savedMarks;
    return {
      definition,
      flow,
      people,
      marks,
      recs,
      asks,
      repos,
      review,
      ...uploads,
      batches: await batchRows(asks),
      exceptions,
      v2,
      v2who: v2 ? await leadersOf(ctx, people, card) : null,
      waivers,
    };
  }

  return {
    load,
    readEvents,
    humansIn,
    leadersOf,
    readLock,
    readMarks,
  };
}
export type FlowCardLoad = ReturnType<typeof flowCardLoad>;
