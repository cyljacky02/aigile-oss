// 流程步驟指定的技能：哪些能選、現在能不能用、AI 裝了沒，和做完時回報用了哪一版
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  max,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ApiError, type Person, type Statement } from "../api.ts";
import { asStatement, insertIf, type Orm } from "../db/client.ts";
import {
  card_log,
  card_step_events,
  skill_installs,
  skill_uses,
  skills,
} from "../db/schema.ts";
import type { SkillState, StepEvent } from "./flow-card-types.ts";
import type { SkillRef, Step } from "./flow-types.ts";
import { SHARED, targetOf } from "../knowledge/skill-package.ts";

const MAX_REASON = 300;
const USED = "skillsUsed"; // card_step_events.ev

/** 流程可以選的技能，versions 是上架過、還能指定的版本 */
export interface CatalogSkill {
  id: string;
  name: string;
  version: number;
  status: string;
  description: string;
  hasScripts: boolean;
  roles: string[];
  versions: number[];
  scriptVersions: number[];
}
/** 做完時回報的一項 */
interface UsedSkill {
  name: string;
  requestedVersion: number | null;
  version?: number;
  mismatch?: boolean;
  skipped?: string;
}

/** 上架中的才能指定，可以固定在它的舊版。等審的只有上傳的人（pendingBy）和能管的人（manage）看得到 */
export async function flowSkillCatalog(
  orm: Orm,
  project: string,
  {
    pendingBy = null,
    manage = false,
  }: { pendingBy?: string | null; manage?: boolean } = {},
): Promise<CatalogSkill[]> {
  const columns = {
    id: skills.id,
    name: skills.name,
    version: skills.version,
    status: skills.status,
    has_scripts: skills.has_scripts,
    description: skills.description,
  };
  const mayRead = manage
    ? undefined
    : pendingBy
      ? eq(skills.uploaded_by, pendingBy)
      : sql`false`;
  const own = await orm
    .select({ ...columns, roles: skills.roles })
    .from(skills)
    .where(
      and(
        eq(skills.project, project),
        or(
          inArray(skills.status, ["published", "superseded"]),
          and(eq(skills.status, "pending"), mayRead),
        ),
      ),
    )
    .orderBy(asc(skills.name), desc(skills.version));
  // 這個專案選用的共用技能，也能指定給步驟
  const shared = await orm
    .select({ ...columns, roles: skill_uses.roles })
    .from(skill_uses)
    .innerJoin(
      skills,
      and(
        eq(skills.project, SHARED),
        eq(skills.name, skill_uses.name),
        eq(skills.status, "published"),
      ),
    )
    .where(eq(skill_uses.project, project));
  const rows = [...own, ...shared];
  const versions = Map.groupBy(
    rows.filter(({ status }) => status !== "pending"),
    ({ name }) => name,
  );
  return rows
    .filter(({ status }) => status !== "superseded")
    .map((row) => {
      const usable = versions.get(row.name) ?? [];
      return {
        id: row.id,
        name: row.name,
        version: row.version,
        status: row.status,
        description: row.description,
        hasScripts: !!row.has_scripts,
        roles: targetOf(row).roles,
        versions: usable.map(({ version }) => version),
        scriptVersions: usable
          .filter(({ has_scripts }) => has_scripts)
          .map(({ version }) => version),
      };
    });
}

/** 步驟指定的技能，現在是哪一版、能不能用 */
export function resolveFlowSkills(
  refs: SkillRef[] | undefined,
  catalog: CatalogSkill[],
): SkillState[] {
  return (refs ?? []).map(({ name, version: wanted }) => {
    const published = catalog.find(
      (skill) => skill.name === name && skill.status === "published",
    );
    const version = wanted ?? published?.version ?? null;
    const has = (list?: number[]) =>
      version !== null && !!list?.includes(version);
    return {
      name,
      version,
      fixed: wanted != null,
      available: has(published?.versions),
      latest: published?.version ?? null,
      hasScripts: has(published?.scriptVersions),
    };
  });
}

/** 加上這隻 AI 裝了哪一版 */
export async function withSkillInstallation(
  orm: Orm,
  project: string,
  refs: SkillState[] | undefined,
  participant: string | null | undefined,
): Promise<SkillState[]> {
  if (!refs?.length || !participant) return refs ?? [];
  const usedHere = orm
    .select({ name: skill_uses.name })
    .from(skill_uses)
    .where(eq(skill_uses.project, project));
  const rows = await orm
    .select({ name: skills.name, version: skills.version })
    .from(skill_installs)
    .innerJoin(skills, eq(skills.id, skill_installs.skill_id))
    .where(
      and(
        eq(skill_installs.ai_id, participant),
        or(
          eq(skills.project, project),
          and(eq(skills.project, SHARED), inArray(skills.name, usedHere)),
        ),
      ),
    )
    .orderBy(desc(skill_installs.at), desc(skills.version));
  return refs.map((ref) => {
    const installed = rows.filter(({ name }) => name === ref.name);
    return {
      ...ref,
      installed: installed.some(({ version }) => version === ref.version),
      installedVersion: installed[0]?.version ?? null,
    };
  });
}

/** 給做的人看的一句：用哪些技能；AI 的話再說裝了沒、怎麼裝、怎麼回報 */
export function skillDirection(refs: SkillState[] | undefined, ai: boolean) {
  if (!refs?.length) return "";
  const noteOf = ({ available, installed, installedVersion }: SkillState) => {
    if (!available) return "（已下架）";
    if (!ai || installed) return "";
    return installedVersion
      ? `（上次同步為第 ${installedVersion} 版）`
      : "（尚未回報安裝）";
  };
  const labels = refs
    .map(
      (ref) =>
        `${ref.name}${ref.version ? ` 第 ${ref.version} 版` : ""}${noteOf(ref)}`,
    )
    .join("、");
  if (!ai) return `建議用技能 ${labels}`;
  const missing = refs.filter(
    ({ available, installed }) => available && !installed,
  );
  const isReady = refs.every(
    ({ available, installed }) => available && installed,
  );
  const sync = isReady
    ? "上次同步的技能都已裝好，版本正確。"
    : `${missing.length ? "請由主人在「我的 AI」按同步，或沿用技能庫的 aigile-setup.mjs --skills-only 同步指令。" : ""}${missing.some(({ hasScripts }) => hasScripts) ? "含腳本的版本要主人先按「允許」。" : ""}裝不上請回報 [受阻]。`;
  return `用技能 ${labels}。${sync}交件與標完成都帶 skills，每項填 {name, version} 或 {name, skipped: "原因"}。`;
}

/** 讀 AI 回報的技能：指定的每一項都要有，填版本或略過的原因。人不用回報 */
export async function skillUse(
  orm: Orm,
  project: string,
  refs: SkillRef[] | undefined,
  me: Pick<Person, "kind">,
  input: unknown,
): Promise<UsedSkill[]> {
  if (!refs?.length || me.kind !== "ai") return [];
  const required = resolveFlowSkills(
    refs,
    await flowSkillCatalog(orm, project),
  );
  const missing = () =>
    new ApiError(
      400,
      "SKILL_REQUIRED",
      `請在 skills 回報每個指定技能的實際版本，或填 skipped 說明原因：${required.map(({ name }) => name).join("、")}`,
    );
  if (!Array.isArray(input) || input.length !== required.length)
    throw missing();
  const given: ({
    name?: unknown;
    version?: unknown;
    skipped?: unknown;
  } | null)[] = input;
  return required.map(({ name, version: requestedVersion }) => {
    const [answer, another] = given.filter((item) => item?.name === name);
    if (!answer || another) throw missing();
    const { version, skipped } = answer;
    const reason = typeof skipped === "string" ? skipped.trim() : "";
    if (reason && reason.length <= MAX_REASON && version === undefined)
      return { name, skipped: reason, requestedVersion };
    if (skipped !== undefined || !isVersion(version)) throw missing();
    return {
      name,
      version,
      requestedVersion,
      mismatch: requestedVersion !== null && version !== requestedVersion,
    };
  });
}
const isVersion = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 1;

/** 把用了哪些技能寫進卡片紀錄。跟上一次一樣就不寫；since：這一步從哪個事件重新算；condition：另外要成立才寫的條件 */
export function skillUseWrites(
  orm: Orm,
  card: { seq: number },
  step: Pick<Step, "id" | "name">,
  me: Pick<Person, "id">,
  at: string,
  used: UsedSkill[],
  events: StepEvent[],
  since: number,
  condition?: SQL,
): Statement[] {
  if (!used.length) return [];
  const value = JSON.stringify(used);
  const last = events.findLast(
    ({ step_id, ev, seq }) => step_id === step.id && ev === USED && seq > since,
  );
  if (last?.value === value && last.by_id === me.id) return [];
  const summary = used
    .map(({ name, version, requestedVersion, mismatch, skipped }) =>
      skipped
        ? `${name} 略過（${skipped}）`
        : `${name} 第 ${version} 版${mismatch ? `（要第 ${requestedVersion} 版）` : ""}`,
    )
    .join("、");
  // 寫入當下再看一次：同時送兩次只記一次
  const lastUse = orm
    .select({ seq: max(card_step_events.seq) })
    .from(card_step_events)
    .where(
      and(
        eq(card_step_events.card_seq, card.seq),
        eq(card_step_events.step_id, step.id),
        eq(card_step_events.ev, USED),
        gt(card_step_events.seq, since),
      ),
    );
  const isNew = and(
    condition,
    notExists(
      orm
        .select({ seq: card_step_events.seq })
        .from(card_step_events)
        .where(
          and(
            eq(card_step_events.seq, sql`(${lastUse})`),
            eq(card_step_events.value, value),
            eq(card_step_events.by_id, me.id),
          ),
        ),
    ),
  );
  return [
    asStatement(
      insertIf(
        orm,
        card_log,
        {
          card_seq: card.seq,
          at,
          by_id: me.id,
          via: "API",
          text: `流程「${step.name}」技能：${summary}`,
        },
        isNew,
      ),
    ),
    asStatement(
      insertIf(
        orm,
        card_step_events,
        {
          card_seq: card.seq,
          step_id: step.id,
          ev: USED,
          value,
          by_id: me.id,
          at,
        },
        isNew,
      ),
    ),
  ];
}
