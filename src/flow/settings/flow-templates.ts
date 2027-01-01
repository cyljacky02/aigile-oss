// 內建的流程範本，和從其他專案複製流程。只產生草稿，存檔時跟自己改的一樣檢查
import {
  deployment,
  fullDevelopment,
  quickDevelopment,
  type TemplateTools,
} from "./flow-template-steps.ts";
import { isV2 } from "../flow-rules.ts";
import type {
  Flow,
  NewStep,
  Owner,
  PassCondition,
  Step,
} from "../flow-types.ts";

type Language = "zh" | "en";
interface Template {
  zh: string;
  en: string;
  isDefault: boolean;
  steps: (tools: TemplateTools) => NewStep[];
}
const TEMPLATES = new Map<string, Template>([
  [
    "dev-full",
    {
      zh: "開發流程（完整）",
      en: "Development flow (Full)",
      isDefault: true,
      steps: fullDevelopment,
    },
  ],
  [
    "dev-quick",
    {
      zh: "開發流程（快速）",
      en: "Development flow (Quick)",
      isDefault: true,
      steps: quickDevelopment,
    },
  ],
  [
    "deploy",
    {
      zh: "部屬流程（平台＋開源）",
      en: "Deploy flow (Platform + OSS)",
      isDefault: false,
      steps: deployment,
    },
  ],
]);
export const FLOW_TEMPLATE_IDS = [...TEMPLATES.keys()];

export const templateName = (id: string, language: Language = "zh"): string =>
  TEMPLATES.get(id)?.[language] ?? id;

/** 專案沒有的角色，改用了哪一個 */
export interface RoleNote {
  role: string;
  use: string;
}
const DEFAULT_ROLE = "PG";
/** 沒有這個角色時先試這些 */
const SUBSTITUTES: Record<string, string[] | undefined> = {
  REL: ["SRE", DEFAULT_ROLE],
};

interface TemplateOptions {
  /** 這個專案有的角色 */
  roles: ReadonlySet<string>;
  /** 步驟、選項、檢查項目用哪種語言 */
  lang?: Language;
}
export interface FlowTemplate {
  id: string;
  name: string;
  flows: Flow[];
  notes: RoleNote[];
}

export function buildTemplate(
  id: string,
  { roles, lang = "zh" }: TemplateOptions,
): FlowTemplate | null {
  const template = TEMPLATES.get(id);
  if (!template) return null;
  const notes: RoleNote[] = [];
  const role = (wanted: string): Owner => {
    if (roles.has(wanted)) return { kind: "role", id: wanted };
    const substitutes = SUBSTITUTES[wanted] ?? [];
    const use = substitutes.find((other) => roles.has(other)) ?? DEFAULT_ROLE;
    if (!notes.some((note) => note.role === wanted))
      notes.push({ role: wanted, use });
    return { kind: "role", id: use };
  };
  const name = templateName(id, lang);
  const flow: Flow = {
    id: crypto.randomUUID(),
    name,
    emergency: false,
    isDefault: template.isDefault,
    cardTypes: [],
    steps: template.steps({
      say: (chinese, english) => (lang === "en" ? english : chinese),
      role,
    }),
  };
  return { id, name, flows: [flow], notes };
}

/** 一次套好幾個範本；開發流程走完接部署流程 */
export function buildSet(
  ids: readonly string[],
  options: TemplateOptions,
): { flows: Flow[]; notes: RoleNote[] } {
  const picked = [...new Set(ids)].flatMap(
    (id) => buildTemplate(id, options) ?? [],
  );
  const development = picked.find(({ id }) => id.startsWith("dev-"));
  const deploy = picked.find(({ id }) => id === "deploy");
  if (development && deploy)
    development.flows[0].after = {
      title: "{來源卡標題}",
      flowId: deploy.flows[0].id,
    };
  const flows = picked.flatMap((template) => template.flows);
  if (flows.length && !flows.some((flow) => flow.isDefault))
    flows[0].isDefault = true;
  const notes = new Map<string, RoleNote>();
  for (const note of picked.flatMap((template) => template.notes))
    if (!notes.has(note.role)) notes.set(note.role, note);
  return { flows, notes: [...notes.values()] };
}

// ---------- 從其他專案複製 ----------
interface CopyOptions {
  /** 這個專案有的角色 */
  roles: ReadonlySet<string>;
  /** 成員在原本的專案是什麼角色 */
  roleOf: (person: string) => string | null | undefined;
}

/** 那個專案的人換掉：同意改成專案負責人，檢查項目改成 AI 判；指到別步的條件和審查拿掉 */
function copyCondition(condition: PassCondition): PassCondition[] {
  switch (condition.type) {
    case "gate":
    case "review":
      return [];
    case "judge": {
      const mode = condition.judge.mode === "self" ? "self" : "ai";
      return [{ ...condition, judge: { mode } }];
    }
    case "approve":
      return [{ ...condition, who: [{ kind: "lead" }], mode: "any" }];
    default:
      return [condition];
  }
}

/** 跟原本的專案綁在一起的設定拿掉。直接改 step */
function detach(step: Step) {
  delete step.assignees;
  delete step.review;
  step.approval.eligibleIds = [];
  if (!isV2(step)) return;
  delete step.auto;
  delete step.hooks;
  delete step.skills;
  if (step.decision) {
    delete step.decision.ai;
    delete step.decision.suggest;
    delete step.decision.rules;
    step.decision.who = [{ kind: "lead" }];
  }
  for (const todo of step.actions ?? []) todo.confirm = [{ kind: "lead" }];
  const { conditions } = step;
  conditions.pass = conditions.pass.flatMap(copyCondition);
  delete conditions.back?.escalate;
  delete conditions.trouble;
}

/** 其他專案的流程複製成草稿。指名的人換成他在原專案的角色，這個專案沒有的角色換成 PG */
export function copyFlows(
  flows: readonly Flow[],
  { roles, roleOf }: CopyOptions,
): { flows: Flow[]; notes: RoleNote[] } {
  const notes: RoleNote[] = [];
  const copyOwner = (owner: Owner): Owner => {
    const isRole = owner.kind === "role";
    const role = isRole ? owner.id : roleOf(owner.id) || DEFAULT_ROLE;
    if (roles.has(role)) return { kind: "role", id: role };
    if (isRole && !notes.some((note) => note.role === role))
      notes.push({ role, use: DEFAULT_ROLE });
    return { kind: "role", id: DEFAULT_ROLE };
  };
  const copies = flows.map((flow) => {
    const copy = structuredClone(flow);
    delete copy.after;
    delete copy.editors;
    for (const step of copy.steps) {
      step.assignee = copyOwner(step.assignee);
      detach(step);
    }
    return Object.assign(copy, { id: crypto.randomUUID(), isDefault: false });
  });
  return { flows: copies, notes };
}
