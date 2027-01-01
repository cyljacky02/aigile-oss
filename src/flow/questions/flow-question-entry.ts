// 回答頁的一則：題目、重點或草稿，它在哪張卡的哪一步，和現在看的人能做什麼
import { and, desc, eq, inArray } from "drizzle-orm";
import { ApiError, type Person, type Viewer } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_step_events, cards } from "../../db/schema.ts";
import type { FlowCardLoad } from "../cards/flow-card-load.ts";
import type {
  Answer,
  CardStep,
  Question,
  StepEvent,
  TodoRound,
  TodoState,
} from "../flow-card-types.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type LoadedNewFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import { parseValue } from "../state/flow-progress.ts";
import type { QuestionPlace } from "./flow-question-notices.ts";
import { assertHuman } from "./flow-questions.ts";
import { OPENERS, qaId } from "./flow-questions-state.ts";
import { isV2 } from "../flow-rules.ts";
import type { StepTodo } from "../flow-types.ts";

const PAGE_ID = /^q_(\d{1,12})$/;

/** 打開的一則 */
export interface Entry extends QuestionPlace {
  event: StepEvent;
  setting: StepTodo;
  loaded: LoadedNewFlow;
  current: CardStep;
  action: TodoState;
  round: TodoRound | null;
}
interface Deps {
  orm: Orm;
  projectName(project: string): string;
  projectsOf(person: Person): string[];
  assertWritable(me: Viewer, project: string): Promise<void>;
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedNewFlow,
    me: Person,
  ): Promise<CardStep[]>;
}
const gone = () => new ApiError(404, "NOT_FOUND", "找不到這一則");
export const closed = (message: string) => new ApiError(409, "CLOSED", message);
export const questionsOf = ({ value }: StepEvent) =>
  parseValue<{ questions: Question[] }>(value).questions ?? [];

/** 同一則題目、同一個做法 */
export const isAbout = (event: StepEvent) => [
  eq(card_step_events.card_seq, event.card_seq),
  eq(card_step_events.step_id, event.step_id),
  eq(card_step_events.condition_id, event.condition_id ?? ""),
  eq(card_step_events.round, event.seq),
];
export const isMine = (kind: string, me: Person) =>
  and(eq(card_step_events.ev, kind), eq(card_step_events.by_id, me.id));

export function flowQuestionEntry({
  orm,
  projectName,
  projectsOf,
  assertWritable,
  load,
  stepsOf,
}: Deps) {
  /** 重算過步驟之後，換成新的狀態 */
  function withSteps(
    entry: Omit<Entry, "current" | "action" | "round">,
    steps: CardStep[],
  ): Entry {
    const { event, step, actionId } = entry;
    const current = steps.find(({ stepId }) => stepId === step.id);
    const action = current?.actions?.find(({ id }) => id === actionId);
    if (!current || !action) throw gone();
    const id = qaId(event.seq);
    const round = action.rounds.find((item) => item.id === id) ?? null;
    return { ...entry, current, action, round };
  }
  async function entryOf(
    id: string,
    me: Person,
    ctx: Scope,
    previous: LoadedFlow | null = null,
  ): Promise<Entry> {
    const seq = PAGE_ID.exec(id)?.[1];
    const [found] = seq
      ? await orm
          .select({ event: card_step_events, card: cards })
          .from(card_step_events)
          .innerJoin(cards, eq(cards.seq, card_step_events.card_seq))
          .where(
            and(
              eq(card_step_events.seq, Number(seq)),
              inArray(card_step_events.ev, [...OPENERS]),
            ),
          )
      : [];
    if (!found || !projectsOf(me).includes(found.card.project)) throw gone();
    const { event, card } = found;
    const loaded = await load(card, ctx, previous);
    if (!loaded.flow || !isNewFlow(loaded)) throw gone();
    const step = loaded.flow.steps.find(({ id: own }) => own === event.step_id);
    const setting = isV2(step)
      ? step.actions?.find((item) => item.id === event.condition_id)
      : undefined;
    if (!step || !setting) throw gone();
    const steps = await stepsOf(card, ctx, loaded, me);
    const actionId = setting.id;
    return withSteps({ event, card, step, actionId, setting, loaded }, steps);
  }
  /** 先存著、還沒送的回答 */
  async function draftOf({ event }: Entry, me: Person) {
    const [draft] = await orm
      .select({ seq: card_step_events.seq, value: card_step_events.value })
      .from(card_step_events)
      .where(and(...isAbout(event), isMine("qdraft", me)))
      .orderBy(desc(card_step_events.seq))
      .limit(1);
    return draft as typeof draft | undefined;
  }
  async function view(entry: Entry, me: Person) {
    const { event, card, action, round, loaded } = entry;
    const id = qaId(event.seq);
    const isOpen = action.openId === id;
    const isAsk = event.ev === "ask";
    const answered = round?.answers?.find(
      ({ by }) => by.participantId === me.id,
    );
    const draft = isAsk && !answered ? await draftOf(entry, me) : undefined;
    const [seat] = action.choices;
    const saved = parseValue<Pick<TodoRound, "text" | "points">>(event.value);
    return {
      id,
      kind: event.ev,
      state: isOpen ? "open" : "closed",
      project: projectName(card.project),
      askedBy: round?.by ?? null,
      round: event.round,
      maxRounds: action.maxRounds,
      at: event.at,
      ...(seat && seat.ownerId !== me.id
        ? {
            delegated: {
              ownerId: seat.ownerId,
              ownerName: loaded.people.get(seat.ownerId)?.name,
              until: seat.until,
            },
          }
        : {}),
      request: { title: card.title, text: card.reason || "" },
      ...(isAsk
        ? {
            questions: questionsOf(event),
            answeredBy: (round?.answers ?? []).map(({ by }) => by),
            mine: {
              answered: !!answered,
              answers: answered?.items ?? [],
              draft:
                parseValue<{ items: Answer[] }>(draft?.value ?? null).items ??
                [],
            },
          }
        : {
            ...(event.ev === "draft"
              ? { text: saved.text || "" }
              : { points: saved.points ?? [] }),
            confirms: round?.confirms ?? [],
            fixes: round?.fixes ?? [],
          }),
      canAnswer: isOpen && action.canAnswer,
      canConfirm: isOpen && action.canConfirm,
    };
  }
  /** 現在能回答、確認的 */
  async function open(
    id: string,
    me: Viewer,
    ctx: Scope,
    can: "canAnswer" | "canConfirm",
  ) {
    assertHuman(me);
    const entry = await entryOf(id, me, ctx);
    const { action, card, event } = entry;
    await assertWritable(me, card.project);
    if (action[can] && action.openId === qaId(event.seq)) return entry;
    const pool = can === "canAnswer" ? action.who : action.confirmers;
    const isInPool = pool?.some(({ participantId }) => participantId === me.id);
    throw isInPool
      ? closed("這一則已經收了，或你已經回過")
      : new ApiError(403, "FORBIDDEN", "這一則不是問你的");
  }

  return { withSteps, entryOf, draftOf, view, open };
}
export type FlowQuestionEntry = ReturnType<typeof flowQuestionEntry>;
