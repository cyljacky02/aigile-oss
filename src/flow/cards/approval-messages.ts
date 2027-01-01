// 訊息列表上的請示：每一項同意了幾位、還差誰、卡片上按過沒、沒算的原因
import { and, asc, eq, inArray, or } from "drizzle-orm";
import type { People, Person } from "../../api.ts";
import {
  askItems,
  isAsk,
  mentionsCard,
  type AskedItem,
} from "./approval-asks.ts";
import { EARLY, TYPED_OK } from "./approval-replies.ts";
import type { Card } from "../../cards/card-view.ts";
import { anyOf, type Orm } from "../../db/client.ts";
import {
  approvals,
  card_flows,
  card_msgs,
  card_step_events,
  cards,
} from "../../db/schema.ts";
import { personRef, summary, type FlowApprovers } from "./flow-approvers.ts";
import { isWithdrawn, reportedSha } from "./flow-card-approval.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { StepEvent } from "../flow-card-types.ts";
import type {
  Leaders,
  ReleaseBatches,
  SavedApproval,
  Scope,
} from "../flow-loaded-types.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { hasV2, PROTECT_ACTIONS } from "../flow-rules.ts";
import { approvalEvent } from "./flow-seats.ts";
import type { Flow, FlowDefinition } from "../flow-types.ts";
import type { Message } from "../../messages/message-view.ts";
import type { Repo } from "../../reviews/review-rules.ts";

type LinkedCard = Pick<
  Card,
  "seq" | "proj_no" | "type" | "owner_id" | "created_by" | "project"
> & { message_id: string; snapshot: string | null };
type LockedCard = Leaders & { flow: Flow };
/** 卡片上同一步按的 */
interface CardVote {
  cardId: string;
  stepName: string;
  /** 算誰的，代理時是本人 */
  principal: string;
  actor: string;
  at: string;
}

interface Deps {
  orm: Orm;
  cardKey(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  peopleMap(ctx: Scope): Promise<People>;
  releaseBatches: Pick<
    ReleaseBatches,
    "approvalState" | "batchRows" | "except"
  >;
  memberReady(): Promise<unknown>;
  reposMap(): Promise<Record<string, { items: Repo[] } | undefined>>;
  workflowOf(projects: string[]): Promise<Record<string, FlowDefinition>>;
  v2On(project: string): Promise<boolean>;
  leadersOf: FlowCardLoad["leadersOf"];
  ruleOf: FlowApprovers["ruleOf"];
}

export function approvalMessages({
  orm,
  cardKey,
  peopleMap,
  releaseBatches: { approvalState, batchRows, except },
  memberReady,
  reposMap,
  workflowOf,
  v2On,
  leadersOf,
  ruleOf,
}: Deps) {
  const readLinks = (ids: string[]): Promise<LinkedCard[]> =>
    orm
      .select({
        message_id: card_msgs.message_id,
        seq: cards.seq,
        proj_no: cards.proj_no,
        type: cards.type,
        owner_id: cards.owner_id,
        created_by: cards.created_by,
        project: cards.project,
        snapshot: card_flows.snapshot,
      })
      .from(card_msgs)
      .innerJoin(cards, eq(cards.seq, card_msgs.card_seq))
      .leftJoin(card_flows, eq(card_flows.card_seq, cards.seq))
      .where(anyOf(card_msgs.message_id, ids))
      .then((rows) => rows);
  /** 走新版流程的卡，照它鎖的那一版 */
  async function lockedCards(ctx: Scope, links: LinkedCard[], people: People) {
    const locked = new Map<number, LockedCard>();
    for (const card of links) {
      const { seq, snapshot, project } = card;
      if (locked.has(seq) || !snapshot || !(await v2On(project))) continue;
      const flow = parseFlow(snapshot);
      if (flow && hasV2(flow))
        locked.set(seq, { ...(await leadersOf(ctx, people, card)), flow });
    }
    return locked;
  }
  const readEvents = (seqs: number[]): Promise<StepEvent[]> =>
    orm
      .select()
      .from(card_step_events)
      .where(
        and(
          anyOf(card_step_events.card_seq, seqs),
          or(
            inArray(card_step_events.ev, ["report", "back", "version", "jump"]),
            eq(card_step_events.condition_id, "sys"),
          ),
        ),
      )
      .orderBy(asc(card_step_events.seq))
      .then((rows) => rows);

  /** 對到哪些卡片步驟、卡上按過誰、撤回過誰。同一個版本才算，退回作廢的不算 */
  function onCards(
    { id, text }: Message,
    { action, sha }: AskedItem,
    links: LinkedCard[],
    locked: Map<number, LockedCard>,
    events: StepEvent[],
  ) {
    const steps: Pick<CardVote, "cardId" | "stepName">[] = [];
    const votes: CardVote[] = [];
    const withdrawn: CardVote[] = [];
    if (!PROTECT_ACTIONS.has(action)) return { steps, votes, withdrawn };
    for (const card of links) {
      const flow = locked.get(card.seq)?.flow;
      if (card.message_id !== id || !flow) continue;
      if (!mentionsCard(cardKey(card), text)) continue;
      const ofCard = events.filter(({ card_seq }) => card_seq === card.seq);
      const resets = resetsOf(ofCard);
      for (const step of flow.steps) {
        if (step.action !== action) continue;
        const at = { cardId: cardKey(card), stepName: step.name };
        steps.push(at);
        const live = ofCard.filter(
          ({ step_id, condition_id, seq }) =>
            step_id === step.id &&
            condition_id === "sys" &&
            seq > (resets.seq.get(step.id) || 0),
        );
        for (const event of live) {
          const vote = approvalEvent(event.value);
          const row = { ...at, actor: event.by_id, at: event.at };
          if (
            event.ev === "approve" &&
            vote.sha === sha &&
            !isWithdrawn(live, event)
          )
            votes.push({ ...row, principal: vote.onBehalf || event.by_id });
          if (event.ev === "withdraw" && event.value === sha)
            withdrawn.push({ ...row, principal: event.by_id });
        }
      }
    }
    return { steps, votes, withdrawn };
  }

  /** 訊息 id → 每一項的進度。只有 AI 發的請示才有：人跟人之間的 [需確認] 不是授權 */
  async function forMessages(ctx: Scope, rows: Message[]) {
    const found = new Map<string, object[]>();
    const asks = rows.filter(({ text }) => isAsk(text));
    if (!asks.length) return found;
    await memberReady(); // 誰能同意要排除唯讀的人
    const ids = asks.map(({ id }) => id);
    const projects = [...new Set(asks.flatMap(({ project }) => project || []))];
    const [saved, links, batches] = await Promise.all([
      orm.select().from(approvals).where(anyOf(approvals.message_id, ids)),
      readLinks(ids),
      batchRows(asks),
    ]);
    const people = await peopleMap(ctx);
    const [definitions, repos] = await Promise.all([
      workflowOf(projects),
      reposMap(),
    ]);
    const itemsOf = ({ text, project }: Message) =>
      askItems(text, repos[project ?? ""]?.items ?? []);
    const cardOf = new Map(links.map((card) => [card.message_id, card]));
    const configured = links.filter(({ message_id }) => {
      const ask = asks.find(({ id }) => id === message_id);
      return definitions[ask?.project ?? ""]?.mode === "configured";
    });
    const exceptions = new Map(
      await Promise.all(
        [...new Set(configured.map(({ seq }) => seq))].map(
          async (seq) => [seq, await except(seq)] as const,
        ),
      ),
    );
    const locked = await lockedCards(ctx, links, people);
    const withItems = new Set(
      asks.filter((ask) => itemsOf(ask).length).map(({ id }) => id),
    );
    const seqs = [...locked.keys()].filter((seq) =>
      links.some((card) => card.seq === seq && withItems.has(card.message_id)),
    );
    const events = seqs.length ? await readEvents(seqs) : [];
    /** 卡片這一步交的版本 */
    const shaOnCard = (seq: number, action: string) => {
      const flow = locked.get(seq)?.flow;
      const step = flow?.steps.find((item) => item.action === action);
      if (!flow || !step) return null;
      const ofCard = events.filter(({ card_seq }) => card_seq === seq);
      return reportedSha(flow, step, ofCard, resetsOf(ofCard));
    };

    for (const ask of asks) {
      const items = itemsOf(ask);
      const author = people.get(ask.author_id);
      if (!items.length || author?.kind !== "ai") continue;
      const mine = saved.filter(({ message_id }) => message_id === ask.id);
      const project = ask.project ?? "";
      const batch = approvalState(ask.text, project, batches, items);
      const card = cardOf.get(ask.id);
      const seq = card?.seq ?? 0;
      const rule = {
        definition: definitions[project],
        card,
        exceptions: exceptions.get(seq),
        locked: locked.get(seq),
      };
      found.set(
        ask.id,
        items.map((item) => {
          const { action, sha } = item;
          const approvers = ruleOf(rule, action, author, people, project);
          const same = onCards(ask, item, links, locked, events);
          const votes = batch?.valid === false ? [] : same.votes;
          const counted =
            batch?.valid === false
              ? []
              : [...mine, ...votes.map((vote) => savedAs(item, vote))];
          const progress = summary(item, approvers, counted, people);
          const pressed = votes.filter(({ principal }) =>
            approvers.eligible.includes(principal),
          );
          const gone = progress.done ? undefined : same.withdrawn.at(-1);
          const view = {
            ...progress,
            ...(same.steps.length ? { card: same.steps[0] } : {}),
            ...(pressed.length
              ? {
                  onCard: pressed.map(
                    ({ cardId, stepName, actor, principal, at }) => ({
                      cardId,
                      stepName,
                      ...personRef(people, actor),
                      ...(actor !== principal ? { onBehalf: principal } : {}),
                      at,
                    }),
                  ),
                }
              : {}),
            ...(gone
              ? {
                  withdrawn: {
                    cardId: gone.cardId,
                    stepName: gone.stepName,
                    ...personRef(people, gone.principal),
                    at: gone.at,
                  },
                }
              : {}),
            ...(batch ? { batch } : {}),
          };
          if (batch?.valid === false) return { ...view, done: false };
          const reported = card ? shaOnCard(card.seq, action) : null;
          const isAsked = items.some(
            (other) => other.action === action && other.sha === reported,
          );
          if (reported && !isAsked)
            return {
              ...view,
              done: false,
              shaMismatch: { asked: [sha], reported },
            };
          return { ...view, ...ignoredOf(mine, item, view.done, people) };
        }),
      );
    }
    return found;
  }
  return { forMessages };
}

function parseFlow(text: string) {
  try {
    return JSON.parse(text) as Flow | null;
  } catch {
    return null;
  }
}
const savedAs = (
  { action, repo, sha }: AskedItem,
  { principal }: CardVote,
) => ({
  action,
  repo,
  target: sha,
  participant_id: principal,
});
/** 回了但沒算的：打字「同意照辦」、還沒輪到就先同意。畫面在那則回覆下提示 */
function ignoredOf(
  saved: SavedApproval[],
  { action }: AskedItem,
  isDone: boolean,
  people: Map<string, Person>,
) {
  if (isDone) return {};
  const repliesOf = (rows: SavedApproval[]) =>
    rows.map(({ target, participant_id }) => ({
      replyId: target,
      by: personRef(people, participant_id),
    }));
  const typed = repliesOf(saved.filter((row) => row.action === TYPED_OK));
  const early = repliesOf(
    saved.filter((row) => row.action === EARLY && row.repo === action),
  );
  return {
    ...(typed.length ? { typedOkIgnored: typed } : {}),
    ...(early.length ? { earlyIgnored: early } : {}),
  };
}
