// 跟 AI 討論流程時，跟專案有關的：誰能談、名單、正在討論的流程、能跟誰談，和畫面打開時的內容
import { and, desc, eq, ilike, or } from "drizzle-orm";
import {
  ApiError,
  type Person,
  type RequestScope,
  type Viewer,
} from "../../api.ts";
import { cloud_agents, project_events } from "../../db/schema.ts";
import { FLOW_AI_LIMITS, oneLine } from "./flow-ai-prompt.ts";
import type { ProposalContext } from "./flow-ai-proposal.ts";
import type { FlowAiDeps } from "./flow-ai-deps.ts";
import {
  publicSession,
  type AfterStage,
  type Session,
  type SessionStore,
} from "./flow-ai-session.ts";
import { flowSkillCatalog, type CatalogSkill } from "../flow-skills.ts";
import type { Step } from "../flow-types.ts";

/** 待命心跳在這段時間內就是在線（跟技能同步同一個數字） */
const STANDBY_MS = 20 * 60_000;

/** 專案能動手的人、AI，和能用的角色、技能 */
interface Roster {
  people: Person[];
  humans: Set<string>;
  roles: Set<string>;
  skills: CatalogSkill[];
}
/** 正在討論的流程，現在存的內容 */
interface Baseline {
  /** 給畫面和 AI 看：第幾版、叫什麼、誰存的 */
  info: {
    revision: number;
    name: string | null;
    others: string[];
    at?: string;
    by?: string | null;
  };
  original: Step[];
  stage: AfterStage;
}
interface Talker {
  person: Person;
  online: boolean;
}

export const forbidden = (message: string) =>
  new ApiError(403, "FORBIDDEN", message);
/** 名單寫成給 AI 看的樣子 */
export const rosterNames = ({ people, roles, skills }: Roster) => ({
  special: ["@專案負責人", "@提出的人"],
  roles: [...roles].map((role) => `@${role}`),
  people: people.map(({ name, kind }) => ({
    name: `@${oneLine(name, 40)}`,
    human: kind === "human",
  })),
  skills: skills.map(({ name, version, versions }) => ({
    name,
    version,
    versions,
  })),
});

export function flowAiProject(
  {
    orm,
    peopleMap,
    projectsOf,
    roIn,
    roleNamesIn,
    isManager,
    assertWritable,
    roleDefsMap,
    builtinRoles,
    v2On,
    workflowRead,
    cloud,
  }: FlowAiDeps,
  sessions: SessionStore,
) {
  async function assertOn(project: string) {
    if (!(await v2On(project)))
      throw new ApiError(409, "FLOW_V2_OFF", "新版流程沒開");
  }
  /** 能改流程的人才能談 */
  async function gate(ctx: RequestScope, me: Viewer, project: string) {
    if (!projectsOf(me).includes(project))
      throw forbidden("Project membership required");
    await assertOn(project);
    const isAllowed =
      me.kind === "human" &&
      !roIn(me, project) &&
      (await isManager(ctx, me, project));
    if (!isAllowed) throw forbidden("只有能改流程的人可以跟 AI 討論流程");
    await assertWritable(me, project);
  }
  const canWork = (person: Person, project: string) =>
    person.status === "active" &&
    projectsOf(person).includes(project) &&
    !roIn(person, project);

  async function readRoster(
    ctx: RequestScope,
    project: string,
  ): Promise<Roster> {
    const people = [...(await peopleMap(ctx)).values()].filter(
      (person) =>
        ["human", "ai"].includes(person.kind) && canWork(person, project),
    );
    const custom = ((await roleDefsMap())[project] ?? [])
      .filter(({ status }) => status !== "disabled")
      .map(({ key }) => key);
    const held = people.flatMap((person) => roleNamesIn(person, project));
    const skills = await flowSkillCatalog(orm, project);
    const humans = people.filter(({ kind }) => kind === "human");
    return {
      people,
      humans: new Set(humans.map(({ id }) => id)),
      roles: new Set([...builtinRoles, ...held, ...custom].filter(Boolean)),
      skills: skills.filter(({ status }) => status === "published"),
    };
  }
  /** 檢查 AI 提的流程時要對照的 */
  const proposalContext = (
    project: string,
    { people, humans, roles, skills }: Roster,
    original: Step[],
  ): ProposalContext<Person> => ({
    people,
    humans,
    roles,
    skills,
    roleNamesIn: (person) => roleNamesIn(person, project),
    newId: () => crypto.randomUUID().replaceAll("-", ""),
    original,
  });

  /** 這一版是什麼時候、誰存的 */
  async function savedBy(ctx: RequestScope, project: string, revision: number) {
    const text = `流程設定 v${revision}`;
    const [event] = await orm
      .select({ at: project_events.at, actor_id: project_events.actor_id })
      .from(project_events)
      .where(
        and(
          eq(project_events.project_id, project),
          or(
            eq(project_events.text, text),
            ilike(project_events.text, `${text}（%`),
          ),
        ),
      )
      .orderBy(desc(project_events.at))
      .limit(1);
    if (!event) return {};
    const people = await peopleMap(ctx);
    const by = event.actor_id && people.get(event.actor_id)?.name;
    return { at: event.at, by: by || null };
  }
  async function readBaseline(
    ctx: RequestScope,
    project: string,
    flowId: string | null | undefined,
  ): Promise<Baseline> {
    const { flows, revision } = await workflowRead(project);
    const selected = flowId
      ? flows.find(({ id }) => id === flowId)
      : (flows.find(({ isDefault }) => isDefault) ?? flows[0]);
    const others = flows.filter((flow) => flow !== selected);
    const after = selected?.after;
    const target = others.find(({ id }) => id === after?.flowId);
    return {
      info: {
        revision,
        name: selected?.name || null,
        others: others.map(({ name }) => name),
        ...(revision ? await savedBy(ctx, project, revision) : {}),
      },
      original: selected?.steps ?? [],
      stage: {
        flows: others.map(({ id, name }) => ({ id, name })),
        next: target
          ? {
              flow: target.name,
              how: "pick",
              ...(after?.title ? { title: after.title } : {}),
            }
          : null,
      },
    };
  }

  /** 自己名下、在這個專案的本機 AI。沒待命、Token 過期的不能選 */
  async function talkersOf(
    ctx: RequestScope,
    me: Viewer,
    project: string,
  ): Promise<Talker[]> {
    const rows = await orm
      .select({ id: cloud_agents.ai_id })
      .from(cloud_agents);
    const cloudIds = new Set(rows.map(({ id }) => id));
    const isOnline = ({ standby_at, token_expires_at }: Person) =>
      !!standby_at &&
      Date.now() - standby_at <= STANDBY_MS &&
      !(token_expires_at && token_expires_at <= Date.now());
    return [...(await peopleMap(ctx)).values()]
      .filter(
        (person) =>
          person.kind === "ai" &&
          person.owner_id === me.id &&
          canWork(person, project) &&
          !cloudIds.has(person.id),
      )
      .map((person) => ({ person, online: isOnline(person) }));
  }

  /** 畫面打開時、每次說完之後的內容 */
  async function view(
    ctx: RequestScope,
    me: Viewer,
    project: string,
    session: Session,
  ) {
    const models = await cloud().usableModels(project);
    const talkers = await talkersOf(ctx, me, project);
    const historyCount = await sessions.countPast(project);
    const { info } = await readBaseline(ctx, project, session.flowId);
    const { turns, tokens, dayTokens, files, fileChars } = FLOW_AI_LIMITS;
    return {
      ready:
        models.length > 0 ||
        talkers.some(({ online }) => online) ||
        !!session.wait,
      models,
      talkers: talkers.map(({ person, online }) => ({
        aiId: person.id,
        name: person.name,
        online,
      })),
      limits: { turns, tokens, dayTokens, files, fileChars },
      today: await sessions.usageOf(project),
      session: publicSession(session),
      baseline: info,
      historyCount,
    };
  }
  return {
    assertOn,
    gate,
    readRoster,
    proposalContext,
    readBaseline,
    talkersOf,
    view,
  };
}
export type FlowAiProject = ReturnType<typeof flowAiProject>;
