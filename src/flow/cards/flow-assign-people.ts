// 步驟指定的是角色時，誰能做、現在是誰做、該挑誰。不寫資料庫
import { eq } from "drizzle-orm";
import { claimsOf } from "../../cards/card-team.ts";
import type { Card } from "../../cards/card-view.ts";
import type { Orm } from "../../db/client.ts";
import { card_flows, cards } from "../../db/schema.ts";
import type { CardStep } from "../flow-card-types.ts";
import { clean } from "../state/flow-guide-text.ts";
import type { Candidate } from "../state/flow-guide-todo.ts";
import type { CardPeople, LoadedNewFlow } from "../flow-loaded-types.ts";
import { choicesOf, parseValue, resetsOf } from "../state/flow-progress.ts";
import { descendants, isDecision, isV2, pathState } from "../flow-rules.ts";
import { ownersOf } from "../flow-select.ts";
import type { NewStep, Step } from "../flow-types.ts";
import type { Member } from "../../people/people.ts";

export const DAY_MS = 24 * 3600_000;
/** 待命心跳多久內算在線 */
const STANDBY_MS = 20 * 60_000;

/** 怎麼定的：前面的人挑、沒挑用預設、平台挑、給這張卡的負責人、改派、退回重做、只有一位、卡片負責人 */
export type DoerSource =
  | "picked"
  | "default"
  | "auto"
  | "mine"
  | "reassign"
  | "choose"
  | "again"
  | "only"
  | "owner";
export interface Doer {
  id: string;
  how: DoerSource;
  /** 指定過才有 */
  byId?: string;
  at?: string;
  seq?: number;
  reason?: string | null;
}
const GIVEN: DoerSource[] = [
  "picked",
  "default",
  "auto",
  "mine",
  "reassign",
  "choose",
];
/** 指定給某一位了：同角色的別人不能動，卡片負責人照舊 */
export const isGiven = (doer: Doer | null): boolean =>
  !!doer && GIVEN.includes(doer.how);

export interface Choosable extends Candidate {
  memberType: string;
  /** 最近一次上線 */
  seen: number;
}
/** 接下來要挑人的一步 */
export interface StepPick {
  step: NewStep;
  /** 已經有人選，可以不用再挑 */
  kept: Doer | null;
  list: Choosable[];
  best: Choosable | null;
  /** best 是認領的人或卡片負責人 */
  isMine: boolean;
}

export const rolesOf = (step: Step) =>
  ownersOf(step)
    .filter(({ kind }) => kind === "role")
    .map(({ id }) => id);
/** 要人做、每張卡各做的 */
export const isDoable = (step: Step): step is NewStep =>
  isV2(step) && !isDecision(step) && !step.auto && step.scope !== "batch";
/** AI 要在線；人在線或一天內上線過 */
const isAvailable = ({ online, memberType, seen }: Choosable) =>
  online || (memberType !== "ai" && Date.now() - seen < DAY_MS);
export function showCandidate({ seen, ...person }: Choosable) {
  return {
    ...person,
    lastSeenAt: seen ? new Date(seen).toISOString() : null,
  };
}

interface Deps extends Pick<CardPeople, "projectsOf" | "roIn" | "roleNamesIn"> {
  orm: Orm;
  isOnline(person: Member): boolean;
}

export function flowAssignPeople({
  orm,
  projectsOf,
  roIn,
  roleNamesIn,
  isOnline,
}: Deps) {
  /** 叫得醒的：雲端 AI 看模型設定，其他 AI 看登入碼過期沒 */
  const isReady = (person: Member) => {
    if (person.status !== "active") return false;
    if (person.kind !== "ai") return true;
    if (person.cloud_conn) return !person.cloud_err;
    const { token_expires_at: expiresAt } = person;
    return !expiresAt || expiresAt > Date.now();
  };
  const isFit = ({ project }: Card, step: Step, person: Member) =>
    ["ai", "human"].includes(person.kind) &&
    projectsOf(person).includes(project) &&
    !roIn(person, project) &&
    ownersOf(step).some(({ kind, id }) =>
      kind === "person"
        ? id === person.id
        : roleNamesIn(person, project).includes(id),
    );
  const isOnlineNow = (person: Member) =>
    (isOnline(person) && !person.cloud_err) ||
    (person.kind === "ai" &&
      !!person.standby_at &&
      Date.now() - person.standby_at <= STANDBY_MS);

  /** 同一次讀的卡，一步只算一次 */
  const pools = new WeakMap<LoadedNewFlow, Map<string, Member[]>>();
  /** 能做這一步的人 */
  function poolOf(card: Card, loaded: LoadedNewFlow, step: Step): Member[] {
    const known = pools.get(loaded) ?? new Map<string, Member[]>();
    pools.set(loaded, known);
    const found =
      known.get(step.id) ??
      [...loaded.people.values()].filter(
        (person) => isReady(person) && isFit(card, step, person),
      );
    known.set(step.id, found);
    return found;
  }
  /** 擔任這一步但叫不醒的 AI，通知負責人時列出來 */
  function unreachableText(card: Card, loaded: LoadedNewFlow, step: Step) {
    const names = [...loaded.people.values()]
      .filter(
        (person: Member) =>
          person.status === "active" &&
          person.kind === "ai" &&
          !isReady(person) &&
          isFit(card, step, person),
      )
      .map(
        ({ name, cloud_err }: Member) =>
          `${clean(name, 20)}：${cloud_err ? clean(cloud_err, 60) : "Token 過期"}`,
      );
    return names.length ? `（叫不醒：${names.join("、")}）` : "";
  }
  /** 有角色、而且不只一位能做，才要挑 */
  const isPickable = (card: Card, loaded: LoadedNewFlow, step: Step): boolean =>
    isDoable(step) &&
    rolesOf(step).length > 0 &&
    poolOf(card, loaded, step).length > 1;

  /** 現在是誰做：指定過的、退回重做的原本那位、只有一位、卡片負責人本來就擔任 */
  function doerOf(card: Card, loaded: LoadedNewFlow, step: Step): Doer | null {
    if (!isDoable(step)) return null;
    const { events } = loaded.v2;
    const pool = poolOf(card, loaded, step);
    const has = (id: string | null | undefined): id is string =>
      pool.some((person) => person.id === id);
    if (pool.length > 1) {
      const last = rolesOf(step).length
        ? events.findLast(
            ({ ev, step_id }) => ev === "assign" && step_id === step.id,
          )
        : undefined;
      const saved = parseValue<{ to: string; how: DoerSource }>(
        last?.value ?? null,
      );
      if (last && saved.how && has(saved.to))
        return {
          id: saved.to,
          how: saved.how,
          byId: last.by_id,
          at: last.at,
          seq: last.seq,
          reason: last.reason || null,
        };
      const mark = loaded.marks.find(({ step_id }) => step_id === step.id);
      if (mark && has(mark.by_id) && resetsOf(events).at.has(step.id))
        return { id: mark.by_id, how: "again" };
    }
    const [only] = pool;
    if (pool.length === 1) return { id: only.id, how: "only" };
    return has(card.owner_id) ? { id: card.owner_id, how: "owner" } : null;
  }

  // ---------- 挑誰 ----------
  /** 每個人手上幾張進行中的卡；流程卡看在等誰，其他看負責人 */
  async function countWork() {
    const rows = await orm
      .select({ owner: cards.owner_id, state: card_flows.state })
      .from(cards)
      .leftJoin(card_flows, eq(card_flows.card_seq, cards.seq))
      .where(eq(cards.status, "進行中"));
    const counts = new Map<string, number>();
    for (const { owner, state } of rows) {
      const { kind = "", waits } = parseValue<{
        kind: string;
        waits: string[];
      }>(state);
      const isWaiting = ["doing", "redo"].includes(kind) && waits?.length;
      for (const id of isWaiting ? waits : owner ? [owner] : [])
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }
  const work = new WeakMap<LoadedNewFlow, Map<string, number>>();
  /** 這張卡做過同角色步驟的人，最近的在前 */
  function didSameRole({ flow, marks }: LoadedNewFlow, step: Step) {
    const roles = rolesOf(step);
    const isSame = (id: string) =>
      flow.steps.some(
        (other) =>
          other.id === id &&
          rolesOf(other).some((role) => roles.includes(role)),
      );
    const done = marks
      .filter(
        ({ status, step_id }) =>
          status === "done" && step_id !== step.id && isSame(step_id),
      )
      .sort((one, other) => other.at.localeCompare(one.at));
    return [...new Set(done.map(({ by_id }) => by_id))];
  }
  /** 在線的先，再來是手上少的、最近上線的 */
  async function candidatesOf(
    card: Card,
    loaded: LoadedNewFlow,
    step: Step,
  ): Promise<Choosable[]> {
    const counts = work.get(loaded) ?? (await countWork());
    work.set(loaded, counts);
    const did = didSameRole(loaded, step);
    return poolOf(card, loaded, step)
      .map((person) => ({
        participantId: person.id,
        name: person.name,
        memberType: person.kind,
        online: isOnlineNow(person),
        seen: Math.max(person.last_seen_at || 0, person.standby_at || 0),
        busy: counts.get(person.id) ?? 0,
        duty: clean(person.kind === "ai" ? person.duties : person.role, 40),
        ...(did.includes(person.id) ? { didSameRole: true } : {}),
      }))
      .sort(
        (one, other) =>
          Number(other.online) - Number(one.online) ||
          one.busy - other.busy ||
          other.seen - one.seen ||
          one.name.localeCompare(other.name, "zh-Hant"),
      );
  }
  /** 先認領的人，再來卡片負責人；都不行就做過同角色的、在線最閒的、一天內上線過的人 */
  async function suggest(
    card: Card,
    loaded: LoadedNewFlow,
    step: Step,
    list: Choosable[],
  ): Promise<{ best: Choosable | null; why: string | null }> {
    const available = list.filter(isAvailable);
    const find = (id: string | null | undefined) =>
      available.find(({ participantId }) => participantId === id);
    const claimed = (await claimsOf(orm, [card.seq])).get(card.seq)?.by;
    const claimer = find(claimed);
    if (claimer) return { best: claimer, why: "認領人" };
    const owner = find(card.owner_id);
    if (owner) return { best: owner, why: "卡片負責人" };
    const again = didSameRole(loaded, step).map(find).find(Boolean);
    return {
      best:
        again ?? available.find(({ online }) => online) ?? available[0] ?? null,
      why: null,
    };
  }

  /** 這一步過了馬上會開、要挑人的；還要等別步的由最後做完的那位挑。optionId：決策點選這個答案之後 */
  function openedBy(
    card: Card,
    loaded: LoadedNewFlow,
    steps: CardStep[],
    stepId: string,
    optionId: string | null,
  ) {
    const { flow, v2 } = loaded;
    // 改選的話，後面做過的要重來
    const redone = optionId ? descendants(flow, stepId) : new Set<string>();
    const closed = new Set(
      steps
        .filter(({ status }) => ["done", "skipped", "notRun"].includes(status))
        .map((step) => step.stepId)
        .filter((id) => !redone.has(id)),
    );
    const choice = Object.fromEntries(
      [...choicesOf(flow, v2.events)].map(([id, saved]) => [
        id,
        saved.optionId,
      ]),
    );
    const now = pathState(flow, {
      choice,
      closed: (id) => id !== stepId && closed.has(id),
      size: v2.size,
    });
    const then = pathState(flow, {
      choice: { ...choice, ...(optionId ? { [stepId]: optionId } : {}) },
      closed: (id) => id === stepId || closed.has(id),
      size: v2.size,
    });
    return flow.steps
      .filter(
        ({ id }) =>
          id !== stepId &&
          then.get(id) === "open" &&
          (optionId || now.get(id) !== "open") &&
          !steps.find((step) => step.stepId === id)?.noDoer,
      )
      .filter(isDoable)
      .filter((step) => isPickable(card, loaded, step));
  }
  async function picksAfter(
    card: Card,
    loaded: LoadedNewFlow,
    steps: CardStep[],
    stepId: string,
    optionId: string | null = null,
  ): Promise<StepPick[]> {
    const picks: StepPick[] = [];
    for (const step of openedBy(card, loaded, steps, stepId, optionId)) {
      const doer = doerOf(card, loaded, step);
      const list = await candidatesOf(card, loaded, step);
      const { best, why } = await suggest(card, loaded, step, list);
      picks.push({
        step,
        kept: isGiven(doer) || doer?.how === "again" ? doer : null,
        list,
        best,
        isMine: !!why,
      });
    }
    return picks;
  }
  return {
    poolOf,
    unreachableText,
    isPickable,
    isOnlineNow,
    doerOf,
    candidatesOf,
    suggest,
    picksAfter,
  };
}
export type FlowAssignPeople = ReturnType<typeof flowAssignPeople>;
