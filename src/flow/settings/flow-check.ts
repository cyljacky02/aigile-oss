// 存流程之前檢查整份設定，回傳要存的樣子。人、角色、程式庫都要是專案現在有的
import { CARD_TYPES } from "../../cards/card-fields.ts";
import { parentFlow } from "../../cards/card-parents.ts";
import { DECISION, NOTE } from "../../cards/card-view.ts";
import { authorsOf } from "./flow-check-people.ts";
import {
  type CheckContext,
  readStep,
  type StepPlace,
} from "./flow-check-step.ts";
import {
  check,
  readBoolean,
  readId,
  readList,
  readObject,
  readOption,
  readString,
  readStrings,
  unique,
} from "./flow-check-values.ts";
import { hasV2 } from "../flow-rules.ts";
import { FLOW_CARD_TYPES } from "../flow-select.ts";
import { validateV2Flow } from "./flow-step-links.ts";
import type {
  AfterFlow,
  Flow,
  FlowRepository,
  FlowSettings,
  Step,
} from "../flow-types.ts";

const MAX_FLOWS = 40;
const MAX_CARD_TYPES = 50;
const MAX_STEPS = 80;
const MAX_EDITORS = 20;
const MAX_REPOSITORIES = 50;

/** 前面的步驟都要在，而且不能繞圈 */
function checkOrder(steps: Step[]) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    const step = byId.get(id);
    check(
      step && !visiting.has(id),
      "Unknown prerequisite or dependency cycle",
    );
    visiting.add(id);
    step.dependsOn.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  for (const { id } of steps) visit(id);
}
/** 流程走完，請人選母卡時用的 */
function readAfter(flow: Record<string, unknown>): AfterFlow | null {
  const { after }: { after?: unknown } = parentFlow(flow as object);
  if (after === undefined || after === null) return null;
  const input = readObject(after);
  const title = input.title ? readString(input.title) : null;
  const titleIncludes = input.titleIncludes
    ? readString(input.titleIncludes)
    : null;
  const type = input.type ? readOption(input.type, FLOW_CARD_TYPES) : null;
  const flowId = input.flowId ? readId(input.flowId) : null;
  return {
    ...(title ? { title } : {}),
    ...(titleIncludes ? { titleIncludes } : {}),
    ...(type ? { type } : {}),
    ...(flowId ? { flowId } : {}),
  };
}

function readFlow(
  input: unknown,
  context: CheckContext,
  /** 同一種卡只能對到一條 */
  taken: Set<string>,
): Flow {
  const flow = readObject(input);
  const id = readId(flow.id);
  const emergency = readBoolean(flow.emergency);
  const isDefault = readBoolean(flow.isDefault);
  const cardTypes = readStrings(flow.cardTypes, MAX_CARD_TYPES);
  for (const type of [...cardTypes, ...(isDefault ? [null] : [])]) {
    const key = JSON.stringify([emergency, type]);
    check(!taken.has(key), "Card type or default matches multiple workflows");
    taken.add(key);
  }
  const inputs = readList(flow.steps, MAX_STEPS).map(readObject);
  const place: StepPlace = {
    flow: id,
    emergency,
    authors: authorsOf(inputs),
    lastOrder: -1,
  };
  const steps = inputs.map((step) => readStep(step, place, context));
  validateV2Flow(steps, check);
  unique(steps.map((step) => step.id));
  checkOrder(steps);
  const after = readAfter(flow);
  const editors =
    flow.editors === undefined || flow.editors === null
      ? []
      : readList(flow.editors, MAX_EDITORS);
  // AI、不在專案的人直接略過
  const people = new Set<string>();
  for (const editor of editors) {
    check(typeof editor === "string", "Flow editors must be participant IDs");
    if (context.humans.has(editor)) people.add(editor);
  }
  return {
    id,
    name: readString(flow.name),
    emergency,
    isDefault,
    cardTypes,
    steps,
    ...(after ? { after } : {}),
    ...(people.size ? { editors: [...people] } : {}),
  };
}
function readRepository(input: unknown, urls: Set<string>): FlowRepository {
  const repository = readObject(input);
  const { url } = repository;
  check(typeof url === "string" && urls.has(url), "Unknown project repository");
  return {
    url,
    canPushBranch: readBoolean(repository.canPushBranch),
    diffSource: readOption(repository.diffSource, ["git", "local", "none"]),
    allowContent: readBoolean(repository.allowContent),
    visibility: readOption(repository.visibility, [
      "lines",
      "summary",
      "local",
    ]),
  };
}
function readTypeDefaults(input: unknown, flows: Flow[]) {
  const defaults: Record<string, string | null> = {};
  if (input === undefined) return defaults;
  for (const [type, flowId] of Object.entries(readObject(input))) {
    check(
      CARD_TYPES.includes(type) && ![DECISION, NOTE].includes(type),
      "Unknown card type for a workflow default",
    );
    const flow = flows.find(({ id }) => id === flowId);
    check(
      flowId === null || (flow && hasV2(flow)),
      "Unknown workflow for a card type",
    );
    defaults[type] = flow?.id ?? null;
  }
  return defaults;
}

export function validateWorkflow(
  input: unknown,
  context: Omit<CheckContext, "confirmProjectName">,
): FlowSettings {
  const settings = readObject(input);
  const mode = readOption(settings.mode, ["auto", "configured"]);
  const taken = new Set<string>();
  const flowContext = {
    ...context,
    confirmProjectName: settings.confirmProjectName,
  };
  const flows = readList(settings.flows, MAX_FLOWS).map((flow) =>
    readFlow(flow, flowContext, taken),
  );
  unique(flows.map(({ id }) => id));
  const repositories = readList(settings.repositories, MAX_REPOSITORIES).map(
    (repository) => readRepository(repository, context.repositoryUrls),
  );
  unique(repositories.map(({ url }) => url));
  const typeDefaults = readTypeDefaults(settings.typeDefaults, flows);
  return {
    mode,
    flows,
    repositories,
    ...(Object.keys(typeDefaults).length ? { typeDefaults } : {}),
  };
}
