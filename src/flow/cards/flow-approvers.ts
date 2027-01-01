// 一個動作的同意：誰的算、要幾位，和現在同意了幾位
import type { People, Person } from "../../api.ts";
import type { AskedItem } from "./approval-asks.ts";
import type { Card } from "../../cards/card-view.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { PersonRef, Vote } from "../flow-card-types.ts";
import type {
  CardPeople,
  Leaders,
  LoadedFlow,
  ReleaseBatches,
  SavedApproval,
} from "../flow-loaded-types.ts";
import { isV2 } from "../flow-rules.ts";
import { ownersOf } from "../flow-select.ts";
import type { Flow, FlowDefinition, Step, Who } from "../flow-types.ts";

export const MAX_MISSING = 10;

export interface ApprovalRule {
  need: number;
  eligible: string[];
}
/** 一項同意的進度 */
export interface ApprovalProgress {
  action: string;
  sha?: string;
  repo?: string;
  repoName?: string;
  have: number;
  need: number;
  done: boolean;
  by: Vote[];
  /** 按了但不在能同意的人裡 */
  notCounted?: PersonRef[];
  missing: PersonRef[];
}
type CountedItem = Pick<AskedItem, "action"> & Partial<AskedItem>;

export const personRef = (people: People, id: string): PersonRef => ({
  participantId: id,
  name: people.get(id)?.name || "?",
});
interface Deps extends Pick<CardPeople, "roleNamesIn"> {
  releaseBatches: Pick<ReleaseBatches, "flowFor">;
  humansIn: FlowCardLoad["humansIn"];
}
export function flowApprovers({
  releaseBatches: { flowFor },
  humansIn,
  roleNamesIn,
}: Deps) {
  /** 新版流程：條件「要人同意」寫的人，沒寫就是專案負責人 */
  function namedApprovers(
    who: Who[],
    { leads, requester }: Leaders,
    members: string[],
    people: People,
    project: string,
  ) {
    const idsOf = ({ kind, id }: Who): string[] => {
      if (kind === "person") return id ? [id] : [];
      if (kind === "lead") return leads;
      if (kind === "requester") return requester ? [requester] : leads;
      return members.filter((member) =>
        roleNamesIn(people.get(member)!, project).includes(id!),
      );
    };
    const ids = who.length ? who.flatMap(idsOf) : leads;
    return [...new Set(ids)].filter((id) => members.includes(id));
  }
  /** 沒套流程就只認發請示的 AI 的主人。每次重算：離開專案、停用、變唯讀的人不算 */
  function ruleOf(
    {
      definition,
      card,
      exceptions = [],
      locked = null,
    }: {
      definition: FlowDefinition | undefined;
      card: Pick<Card, "type" | "owner_id"> | undefined;
      exceptions?: LoadedFlow["exceptions"];
      /** 新版流程的卡 */
      locked?: (Leaders & { flow: Pick<Flow, "steps"> }) | null;
    },
    action: string,
    author: Person | undefined,
    people: People,
    project: string,
  ): ApprovalRule {
    const byType =
      definition?.mode === "configured"
        ? flowFor(definition, { type: card?.type ?? "" }, exceptions)
        : null;
    const flow = locked?.flow ?? byType;
    const step = flow?.steps.find((item) => item.action === action);
    const members = humansIn(people, project);
    if (!flow || !step) {
      const owner = author?.kind === "ai" ? author.owner_id : null;
      return { need: 1, eligible: owner ? [owner] : members };
    }
    const { approval } = step;
    const need = approval?.required ? approval.count : 0;
    if (locked && isV2(step)) {
      const who = (step.conditions?.pass ?? []).flatMap((condition) =>
        condition.type === "approve" ? condition.who : [],
      );
      return {
        need,
        eligible: namedApprovers(who, locked, members, people, project),
      };
    }
    const authors = new Set([
      card?.owner_id,
      ...flow.steps
        .filter((item) => item.action === "develop")
        .flatMap(ownersOf)
        .filter(({ kind }) => kind === "person")
        .map(({ id }) => id),
    ]);
    const { eligibleIds, allowAuthor } = approval;
    const pool = eligibleIds.length
      ? eligibleIds.filter((id) => members.includes(id))
      : members;
    return {
      need,
      eligible: pool.filter((id) => allowAuthor || !authors.has(id)),
    };
  }
  const stepRule = (card: Card, loaded: LoadedFlow, step: Step) =>
    ruleOf(
      {
        definition: loaded.definition,
        card,
        exceptions: loaded.exceptions,
        locked: loaded.v2who && { ...loaded.v2who, flow: loaded.flow },
      },
      step.action,
      loaded.people.get(card.owner_id ?? ""),
      loaded.people,
      card.project,
    );

  return { ruleOf, stepRule };
}
export type FlowApprovers = ReturnType<typeof flowApprovers>;

/** isAny：不分哪個版本，同意過這個動作就算 */
export function summary(
  item: CountedItem,
  { need, eligible }: ApprovalRule,
  saved: Pick<SavedApproval, "action" | "repo" | "target" | "participant_id">[],
  people: People,
  { isAny = false }: { isAny?: boolean } = {},
): ApprovalProgress {
  const { action, sha, repo, repoName } = item;
  const isSame = (row: (typeof saved)[number]) =>
    row.action === action &&
    (isAny || (row.repo === repo && row.target === sha));
  const ids = [
    ...new Set(saved.filter(isSame).map((row) => row.participant_id)),
  ];
  const refs = (list: string[]) => list.map((id) => personRef(people, id));
  const counted = ids.filter((id) => eligible.includes(id));
  const ignored = ids.filter((id) => !eligible.includes(id));
  const done = counted.length >= need;
  return {
    action,
    ...(sha ? { sha } : {}),
    ...(repo || repoName ? { repo, repoName } : {}),
    have: counted.length,
    need,
    done,
    by: refs(counted),
    ...(ignored.length ? { notCounted: refs(ignored) } : {}),
    missing: done
      ? []
      : refs(
          eligible.filter((id) => !counted.includes(id)).slice(0, MAX_MISSING),
        ),
  };
}
