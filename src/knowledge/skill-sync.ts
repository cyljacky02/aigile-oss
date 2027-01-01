// 技能同步：AI 該裝哪些、主人允許含腳本的版本、叫醒 AI 跑同步工具、同步工具回報結果。
// 全手動：主人按「同步」或重跑 aigile-setup 才同步，AI 不自己查、不加輪詢。執行照工具權限，不另外問
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  notInArray,
  or,
} from "drizzle-orm";
import { Hono, type Context } from "hono";
import { toolKeys } from "../ai/agent-tools.ts";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  app_settings,
  card_flows,
  cards,
  skill_allows as allows,
  skill_installs as installs,
  skill_syncs as syncs,
  skill_uses,
  skills,
} from "../db/schema.ts";
import { isTargeted, NAME, SHARED, targetOf } from "./skill-package.ts";
import type { ListedSkill, skillCatalog } from "./skill-catalog.ts";

const NO_REPLY_MS = 10 * 60_000;
const STANDBY_MS = 20 * 60_000; // 待命心跳 20 分鐘內＝在線（同「待命中」）
const SCOPE = /^[\p{L}\p{N}_-]{1,64}$/u; // 專案代號放進叫醒指令（--project "<代號>"）：只收字母、數字、底線、連字號，不會拆壞指令
const TOOLS: string[] = toolKeys();

type Sync = typeof syncs.$inferSelect;
type Install = Pick<
  typeof installs.$inferSelect,
  "ai_id" | "skill_id" | "place"
> &
  Pick<typeof skills.$inferSelect, "project" | "name" | "version">;
type SkillItem = ReturnType<typeof itemOf>;
interface Allow {
  aiId: string;
  skillId: string;
}

export interface SyncDeps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  projectsOf(person: Person): string[];
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  roIn(person: Person, project: string): boolean;
  workspaceOf(person: Person): string;
  requireHuman(me: Person): void;
  /** 自己名下的 AI；不是就 404 */
  myAi(me: Viewer, id: string): Promise<Person>;
  /** 有 Token、接入連結就丟錯 */
  assertNoSecret(text: string): Promise<void>;
  writeDm(message: {
    human: Person;
    ai: Person;
    from: string;
    text: string;
    project: string | null;
    requestId: string;
  }): Promise<unknown>;
  /** 平台現在的同步工具 aigile-setup.mjs 的 SHA-256 */
  setupSha: string;
}
type Catalog = ReturnType<typeof skillCatalog>;

/** 同步清單的連結 */
export const syncLink = (base: string) => `${base}/my-ai?sync=1`;
const time = (value: string | null | undefined) =>
  value ? Date.parse(value) || 0 : 0;
const toolIn = (body: Record<string, unknown>) =>
  TOOLS.find((tool) => tool === body.tool) ?? null;
const shaIn = ({ setupSha }: Record<string, unknown>) =>
  typeof setupSha === "string" && /^[0-9a-f]{64}$/.test(setupSha)
    ? setupSha
    : null;
const agentOf = (ai: Person) =>
  `${ai.role_key && ai.role_key !== "custom" ? ai.role_key : "AI"}_${ai.code}`;

/** 給 AI 和「我的 AI」看的一個技能。required：流程指定要用的 */
function itemOf(
  skill: ListedSkill,
  {
    required,
    allowed,
    installed,
  }: { required: boolean; allowed: boolean; installed: boolean },
) {
  const target = targetOf(skill);
  return {
    skillId: skill.id,
    project: skill.project,
    ...(skill.shared ? { shared: true } : {}),
    name: skill.name,
    version: skill.version,
    description: skill.description,
    kind: skill.pack ? "pack" : "skill",
    roles: target.roles,
    // 有指定（角色或 AI）的裝到 AI 自己的代號資料夾；所有 AI 的裝共用區
    own: required || isTargeted(target) || !!skill.pack,
    // 我的 AI 顯示用；指定 AI 時不列別隻的 id
    to: target.ais.length ? "ais" : target.roles.length ? "roles" : "all",
    sha256: skill.sha256,
    size: skill.size,
    hasScripts: !!skill.has_scripts,
    scripts: skill.has_scripts || 0,
    allowed,
    install: allowed,
    installed,
  };
}

/** 這次叫醒同步的範圍：scope＝專案，null 是全部；at＝什麼時候按的 */
interface Claim {
  scope: string | null;
  at: number;
}
/** 存在 app_settings，值是「範圍\n編號\n時間」，範圍 * ＝全部 */
const claimKey = (aiId: string) => `syncscope:${aiId}`;
function readClaim(value: string | undefined): Claim {
  const [scope, , at] = (value ?? "").split("\n");
  return { scope: !scope || scope === "*" ? null : scope, at: time(at) };
}
/** 一隻 AI 的同步事件時間一定嚴格遞增：同一毫秒或時鐘倒退時，取上一個事件加 1 毫秒，先後才不會看錯 */
const nextAt = (claim: Claim, sync: Sync | undefined) =>
  new Date(
    Math.max(
      Date.now(),
      ...[
        claim.at,
        time(sync?.requested_at),
        time(sync?.started_at),
        time(sync?.finished_at),
      ].map((at) => at + 1),
    ),
  ).toISOString();
/** 等叫醒／同步中／已裝／失敗／離線／10 分鐘沒回應 */
function stateOf(
  sync: Sync | undefined,
  standby: boolean,
  now: number,
  claimed: number,
) {
  const requested = time(sync?.requested_at);
  const started = time(sync?.started_at);
  const finished = time(sync?.finished_at);
  // 要嚴格晚於這次按下的時間：同一毫秒的完成是上一輪的，這輪還在等
  const isCurrent = (at: number) => !!at && at >= requested && at > claimed;
  if (isCurrent(finished) && finished >= started)
    return sync?.ok ? "done" : "failed";
  if (isCurrent(started))
    return now - started > NO_REPLY_MS ? "noreply" : "running";
  const asked = Math.max(requested, claimed);
  if (!asked) return "idle";
  if (!standby) return "offline";
  return now - asked > NO_REPLY_MS ? "noreply" : "waiting";
}

export function skillSync(
  {
    orm,
    readJson,
    nowIso,
    peopleMap,
    projectsOf,
    PROJECTS,
    roIn,
    workspaceOf,
    requireHuman,
    myAi,
    assertNoSecret,
    writeDm,
    setupSha,
  }: SyncDeps,
  {
    findSkills,
    usedIn,
    isFor,
    filesOf,
  }: Pick<Catalog, "findSkills" | "usedIn" | "isFor" | "filesOf">,
) {
  const liveProjects = (ai: Person) =>
    projectsOf(ai).filter((id) => PROJECTS.includes(id));
  const keyOf = (project: string, name: string) =>
    JSON.stringify([project, name]);

  // ---------- AI 該裝哪些 ----------
  /** 流程指定這隻 AI 做的步驟要用的技能：沒發給它也要裝。值＝指定的版本，null 是最新版 */
  async function requiredByFlows(ai: Person, projects: string[]) {
    const turns = await orm
      .select({ project: cards.project, state: card_flows.state })
      .from(card_flows)
      .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
      .where(
        and(
          anyOf(
            cards.project,
            projects.filter((project) => !roIn(ai, project)),
          ),
          notInArray(cards.status, ["已完成", "已封存"]),
          ilike(card_flows.state, `%"ai":"${ai.id}"%`),
        ),
      )
      .orderBy(asc(cards.seq));
    const required = new Map<string, number | null>();
    for (const { project, state } of turns) {
      const {
        skillTurns = [],
      }: {
        skillTurns?: {
          ai: string;
          refs: { name: string; version: number | null }[];
        }[];
      } = JSON.parse(state ?? "{}");
      for (const { refs } of skillTurns.filter((turn) => turn.ai === ai.id))
        for (const { name, version } of refs) {
          const key = keyOf(project, name);
          if (required.get(key) == null) required.set(key, version);
        }
    }
    return required;
  }
  /** 這隻 AI 可用的技能：所屬專案、發給它的、已上架的；含腳本的要主人允許「這一版」 */
  async function skillsFor(ai: Person) {
    const projects = liveProjects(ai);
    if (!projects.length) return [];
    const required = await requiredByFlows(ai, projects);
    const candidates = [
      ...(await findSkills(
        anyOf(skills.project, projects),
        inArray(skills.status, [
          "published",
          ...(required.size ? ["superseded"] : []),
        ]),
      ).orderBy(asc(skills.name), desc(skills.version))),
      ...(await usedIn(projects)),
    ];
    const published = new Set(
      candidates
        .filter(({ status }) => status === "published")
        .map(({ project, name }) => keyOf(project, name)),
    );
    const isPicked = (skill: ListedSkill) => {
      const key = keyOf(skill.project, skill.name);
      const version = required.get(key);
      if (version === undefined)
        return skill.status === "published" && isFor(skill, ai);
      return (
        published.has(key) &&
        (version === null
          ? skill.status === "published"
          : skill.version === version)
      );
    };
    // 兩個專案選用同一個共用技能：同一隻 AI 只收一份
    const picked = new Map<string, ListedSkill>();
    for (const skill of candidates)
      if (!picked.has(skill.id) && isPicked(skill)) picked.set(skill.id, skill);
    const ofAi = async (table: typeof allows | typeof installs) =>
      new Set(
        (
          await orm
            .select({ id: table.skill_id })
            .from(table)
            .where(eq(table.ai_id, ai.id))
        ).map(({ id }) => id),
      );
    const allowed = await ofAi(allows);
    const installed = await ofAi(installs);
    return [...picked.values()].map((skill) =>
      itemOf(skill, {
        required: required.has(keyOf(skill.project, skill.name)),
        allowed: !skill.has_scripts || allowed.has(skill.id),
        installed: installed.has(skill.id),
      }),
    );
  }

  // ---------- 同步狀態 ----------
  async function syncRow(aiId: string) {
    const [row] = await orm.select().from(syncs).where(eq(syncs.ai_id, aiId));
    return row as Sync | undefined; // 沒有列就是 undefined，陣列型別看不出來
  }
  async function claimsOf(aiIds: string[]) {
    const rows = await orm
      .select()
      .from(app_settings)
      .where(anyOf(app_settings.key, aiIds.map(claimKey)));
    const values = new Map(rows.map(({ key, value }) => [key, value]));
    return (aiId: string) => readClaim(values.get(claimKey(aiId)));
  }
  const claimOf = async (aiId: string) => (await claimsOf([aiId]))(aiId);
  const isSame = (item: SkillItem, installed: Install) =>
    installed.name === item.name &&
    (installed.project === item.project ||
      (!!item.shared && installed.project === SHARED));
  /** latest ✓ 最新／new ● 有新版（已裝舊版或沒裝）／fix ⚠ 要處理（指定發給的在共用區、同步工具太舊） */
  function itemState(item: SkillItem, mine: Install[], toolOld: boolean) {
    const current = mine.find(({ skill_id }) => skill_id === item.skillId);
    if (!current) {
      const previous = mine.find((installed) => isSame(item, installed));
      return {
        ...item,
        state: "new",
        installedVersion: previous?.version || null,
        why: !item.install
          ? "含腳本，等你允許"
          : previous
            ? `已裝第 ${previous.version} 版，有第 ${item.version} 版`
            : "還沒裝",
      };
    }
    if (item.own && current.place === "shared")
      return {
        ...item,
        state: "fix",
        why: "指定發給的技能裝在共用區（同資料夾別的 AI 也會載入），按同步會修好",
      };
    if (toolOld)
      return { ...item, state: "fix", why: "同步工具太舊，按同步會先更新" };
    return { ...item, state: "latest", why: "" };
  }
  /** 每隻 AI × 每個技能的狀態，和同步進度 */
  async function syncView(ais: Person[]) {
    if (!ais.length) return [];
    const ids = ais.map(({ id }) => id);
    const now = Date.now();
    const installed: Install[] = await orm
      .select({
        ai_id: installs.ai_id,
        skill_id: installs.skill_id,
        place: installs.place,
        project: skills.project,
        name: skills.name,
        version: skills.version,
      })
      .from(installs)
      .innerJoin(skills, eq(skills.id, installs.skill_id))
      .where(anyOf(installs.ai_id, ids));
    const rows = new Map(
      (await orm.select().from(syncs).where(anyOf(syncs.ai_id, ids))).map(
        (row) => [row.ai_id, row],
      ),
    );
    const claimFor = await claimsOf(ids);
    const views = [];
    for (const ai of ais) {
      const sync = rows.get(ai.id);
      const claim = claimFor(ai.id);
      const mine = installed.filter(({ ai_id }) => ai_id === ai.id);
      // 同步過、但工具不是平台這一版（舊腳本不回報＝太舊）
      const toolOld =
        !!setupSha &&
        (mine.length > 0 || !!sync?.finished_at) &&
        sync?.setup_sha !== setupSha;
      const items = (await skillsFor(ai)).map((item) =>
        itemState(item, mine, toolOld),
      );
      const projects = liveProjects(ai);
      const gone = mine.filter(
        (old) => !items.some((item) => isSame(item, old)),
      );
      const removed = [...new Set(gone.map(({ name }) => name))];
      const standby = !!ai.standby_at && now - ai.standby_at <= STANDBY_MS;
      views.push({
        aiId: ai.id,
        name: ai.name,
        roleKey: ai.role_key || "",
        projects,
        // 同步清單按專案分段用
        removedItems: [
          ...new Map(
            gone.map(({ project, name }) => [
              `${project}|${name}`,
              {
                project: project === SHARED ? projects[0] || project : project,
                name,
              },
            ]),
          ).values(),
        ],
        standby,
        // Token 過期的叫不醒，網頁另外標「重發後才會同步」
        tokenExpired: !!ai.token_expires_at && ai.token_expires_at <= now,
        tool: sync?.tool || null,
        toolOld,
        needs:
          items.some(({ state }) => state !== "latest") || removed.length > 0,
        waitingAllow: items.filter(({ install }) => !install).length,
        skills: items,
        removed,
        sync: {
          state: stateOf(sync, standby, now, claim.at),
          requestedAt: sync?.requested_at || null,
          startedAt: sync?.started_at || null,
          finishedAt: sync?.finished_at || null,
          lastLine: (sync && !sync.ok && sync.last_line) || "",
          warn: (sync?.ok && sync.last_line) || "",
          scope: claim.scope,
        },
      });
    }
    return views;
  }

  // ---------- 叫醒 ----------
  /** 每隻一則私訊，發送者是主人。帶上次回報的 --tool、同步工具的 SHA-256（舊腳本由 AI 先比對、重下載） */
  async function wake(
    owner: Person,
    ai: Person,
    base: string,
    scope: string | null,
  ) {
    const last = await syncRow(ai.id);
    const at = nextAt(await claimOf(ai.id), last);
    const tool = last && toolIn({ tool: last.tool });
    const command = [
      `node .aigile/watcher/aigile-setup.mjs --agent ${agentOf(ai)} --base ${base} --skills-only`,
      ...(scope ? [` --project "${scope}"`] : []), // 只裝、更新、移除這個專案的，別的專案的照舊不動
      tool
        ? ` --tool ${tool}`
        : "（第一次要加 --tool <claude|codex|antigravity|copilot|other>）",
    ].join("");
    const check = setupSha
      ? `跑之前先核對 .aigile/watcher/aigile-setup.mjs 的 SHA-256 是 ${setupSha}；不同或沒有這個檔，先從 ${base}/aigile-setup.mjs 重新下載、核對相符再跑。`
      : "";
    await writeDm({
      human: owner,
      ai,
      from: owner.id,
      project: scope || liveProjects(ai)[0] || null,
      requestId: `skillsync_${ai.id}_${crypto.randomUUID()}`,
      text: `[技能同步] 請在你的工作資料夾跑一次：${command}。${check}結果腳本會自己回報平台，成功不用回我；腳本沒辦法回報（例如連不到平台）才把最後幾行回給我。`,
    });
    const request = { requested_at: at, requested_by: owner.id };
    await orm
      .insert(syncs)
      .values({ ai_id: ai.id, ...request })
      .onConflictDoUpdate({ target: syncs.ai_id, set: request });
  }
  /**
   * 三個同步入口（全部同步／同步這個專案／允許並同步）共用。同一隻 AI 一次只同步一個範圍（「全部」也算一個）：
   * 還在等叫醒或同步中的是別的範圍就 409；離線、沒回應的可以改送
   */
  async function startSync(
    c: Context<ApiEnv>,
    ais: Person[],
    scope: string | null,
    allowed: Allow[] = [],
  ) {
    const me = c.get("me");
    const busy = (await syncView(ais)).find(
      ({ sync }) =>
        ["waiting", "running"].includes(sync.state) && sync.scope !== scope,
    );
    if (busy)
      throw new ApiError(
        409,
        "SYNC_BUSY",
        !busy.sync.scope
          ? `${busy.name} 正在同步全部專案的技能，等它結束再同步這個專案`
          : scope
            ? `${busy.name} 正在同步另一個專案的技能，等它結束再同步這個專案`
            : `${busy.name} 正在同步某個專案的技能，等它結束再全部同步`,
      );
    for (const ai of ais) {
      const at = nextAt(await claimOf(ai.id), await syncRow(ai.id));
      const value = [scope || "*", crypto.randomUUID(), at].join("\n");
      await orm
        .insert(app_settings)
        .values({ key: claimKey(ai.id), value })
        .onConflictDoUpdate({ target: app_settings.key, set: { value } });
    }
    for (const { aiId, skillId } of allowed) await allow(aiId, skillId, me);
    const people = await peopleMap(c.get("ctx"));
    for (const ai of ais)
      await wake(people.get(me.id) ?? me, ai, c.env.base, scope);
  }
  async function allow(aiId: string, skillId: string, by: Person) {
    await orm
      .insert(allows)
      .values({ ai_id: aiId, skill_id: skillId, by_id: by.id, at: nowIso() })
      .onConflictDoNothing();
  }
  const myActiveAis = async (c: Context<ApiEnv>) => {
    const me = c.get("me");
    return [...(await peopleMap(c.get("ctx"))).values()].filter(
      (person) =>
        person.kind === "ai" &&
        person.owner_id === me.id &&
        person.status === "active" &&
        workspaceOf(person) === workspaceOf(me),
    );
  };
  function aiOnly(c: Context<ApiEnv>) {
    const me = c.get("me");
    if (me.kind !== "ai")
      throw new ApiError(403, "FORBIDDEN", "技能是給 AI 的");
    return me;
  }
  /** 回報的範圍跟目前叫醒的不同：是先前那次晚到的，不改同步進度（免得算成這次的結果） */
  const isStale = (claim: Claim, { project }: Record<string, unknown>) =>
    (typeof project === "string" ? project : null) !== claim.scope;
  /** 同步工具回報的進度；沒帶工具就沿用上次的 */
  async function report(
    aiId: string,
    tool: string | null,
    progress: Partial<Sync>,
  ) {
    const now = { ...progress, ...(tool ? { tool } : {}) };
    await orm
      .insert(syncs)
      .values({ ai_id: aiId, ...now })
      .onConflictDoUpdate({ target: syncs.ai_id, set: now });
  }

  const isAllow = (value: unknown): value is Allow =>
    typeof value === "object" &&
    value !== null &&
    "aiId" in value &&
    typeof value.aiId === "string" &&
    "skillId" in value &&
    typeof value.skillId === "string";
  const isText = (value: unknown) => typeof value === "string";

  const routes = new Hono<ApiEnv>()
    .get("/api/me/skills", async (c) => {
      const me = aiOnly(c);
      // projects：這隻 AI 實際所在的專案。同步工具判斷共用區的技能是不是別的專案的，不能只看技能清單——同專案但沒配到技能的也算自己專案
      return c.json({
        items: await skillsFor(me),
        projects: liveProjects(me),
      });
    })
    .get("/api/me/skills/:id/files", async (c) => {
      const me = aiOnly(c);
      const id = c.req.param("id");
      const item = (await skillsFor(me)).find(({ skillId }) => skillId === id);
      if (!item)
        throw new ApiError(
          404,
          "NOT_FOUND",
          "找不到這個技能（可能已下架、不給你的角色或你不在這個專案）",
        );
      if (!item.install)
        throw new ApiError(
          403,
          "NOT_ALLOWED",
          "含腳本的技能要主人在「我的 AI › 技能」允許才能安裝",
        );
      return c.json({
        name: item.name,
        sha256: item.sha256,
        kind: item.kind,
        files: await filesOf({ id, name: item.name }),
      });
    })
    // 同步清單：主人名下每隻 AI 的技能狀態與同步進度（網頁開著清單時每幾秒讀一次）。?ids=a,b 只看這幾隻
    .get("/api/skill-sync", async (c) => {
      requireHuman(c.get("me"));
      const ids = (new URL(c.req.url).searchParams.get("ids") || "")
        .split(",")
        .filter(Boolean);
      const ais = await myActiveAis(c);
      return c.json({
        items: await syncView(
          ids.length ? ais.filter(({ id }) => ids.includes(id)) : ais,
        ),
      });
    })
    // 全部同步，或只同步一個專案（project）：一次允許含腳本的（allow），再每隻私訊叫醒
    .post("/api/skill-sync", async (c) => {
      requireHuman(c.get("me"));
      const body = await readJson(c.req.raw);
      const { aiIds, allow: allowed = [] } = body;
      if (
        !Array.isArray(aiIds) ||
        !aiIds.length ||
        aiIds.length > 50 ||
        !aiIds.every(isText)
      )
        throw invalid("aiIds 需為 1～50 個 AI 的 participantId");
      if (
        !Array.isArray(allowed) ||
        allowed.length > 500 ||
        !allowed.every(isAllow)
      )
        throw invalid("allow 需為 [{ aiId, skillId }]");
      const wanted = new Set(aiIds);
      const mine = new Map(
        (await myActiveAis(c)).map((ai): [unknown, Person] => [ai.id, ai]),
      );
      const ais = [...wanted].flatMap((id) => mine.get(id) ?? []);
      if (ais.length !== wanted.size)
        throw new ApiError(
          404,
          "NOT_FOUND",
          "找不到這個 AI（不是你的，或已停用）",
        );
      const scope = body.project ?? null;
      if (
        scope !== null &&
        (typeof scope !== "string" ||
          !PROJECTS.includes(scope) ||
          !SCOPE.test(scope))
      )
        throw invalid("project 需為專案代號");
      if (scope && ais.some((ai) => !projectsOf(ai).includes(scope)))
        throw invalid("有 AI 不在這個專案");
      for (const { aiId, skillId } of allowed) {
        const ai = ais.find(({ id }) => id === aiId);
        const found =
          ai &&
          (await skillsFor(ai)).some(
            (item) =>
              item.skillId === skillId &&
              item.hasScripts &&
              (!scope || item.project === scope),
          );
        if (!found) throw invalid(`允許的技能不在這次同步的 AI 裡：${skillId}`);
      }
      await startSync(c, ais, scope, allowed);
      return c.json({ items: await syncView(ais) });
    })
    // 同步工具回報：開始（running）、失敗（failed＋最後一行；平台私訊主人一則）
    .post("/api/me/skills/sync-status", async (c) => {
      const me = aiOnly(c);
      const body = await readJson(c.req.raw);
      const { state, lastLine } = body;
      if (state !== "running" && state !== "failed")
        throw invalid("state 需為 running 或 failed");
      const claim = await claimOf(me.id);
      const at = nextAt(claim, await syncRow(me.id));
      const stale = isStale(claim, body);
      const tool = toolIn(body);
      const sha = shaIn(body);
      const version = sha ? { setup_sha: sha } : {};
      if (state === "running") {
        if (stale) return c.json({ ok: true, stale: true });
        await report(me.id, tool, { started_at: at, ...version });
        return c.json({ ok: true });
      }
      let line =
        String(lastLine || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 300) || "（沒有訊息）";
      try {
        await assertNoSecret(line);
      } catch {
        line = "（最後一行含 Token 或接入連結，平台沒有存）";
      }
      if (!stale)
        await report(me.id, tool, {
          finished_at: at,
          ok: 0,
          last_line: line,
          ...version,
        });
      const owner = (await peopleMap(c.get("ctx"))).get(me.owner_id ?? "");
      if (owner?.status === "active")
        await writeDm({
          human: owner,
          ai: me,
          from: "system",
          project: liveProjects(me)[0] || null,
          requestId: `skillfail_${me.id}_${at}`,
          text: `⚠ ${me.name} 同步技能失敗：${line}。同步清單：${syncLink(c.env.base)}`,
        }).catch(() => {});
      return c.json({ ok: true });
    })
    // 同步完回報裝了哪些。project：只同步了這個專案 → 只換掉這個專案的已裝紀錄，別的專案的照舊
    .post("/api/me/skills/installed", async (c) => {
      const me = aiOnly(c);
      const body = await readJson(c.req.raw);
      const { skillIds, sharedOthers } = body;
      if (
        !Array.isArray(skillIds) ||
        skillIds.length > 200 ||
        !skillIds.every(isText)
      )
        throw invalid("skillIds 需為字串陣列");
      const places = new Map<string, unknown>(
        Object.entries(
          typeof body.places === "object" && body.places ? body.places : {},
        ),
      );
      const scope = body.project ?? null;
      // 叫醒後被移出那個專案：這次回報過期，不動任何已裝紀錄（不能當成全部，會清掉別的專案的）
      if (
        scope !== null &&
        (typeof scope !== "string" || !projectsOf(me).includes(scope))
      )
        throw new ApiError(
          409,
          "SYNC_SCOPE_GONE",
          "你已經不在這個專案，這次同步的結果沒有記下；請主人重新按同步",
        );
      const usable = new Set(
        (await skillsFor(me))
          .filter(({ project }) => !scope || project === scope)
          .map(({ skillId }) => skillId),
      );
      const claim = await claimOf(me.id);
      const at = nextAt(claim, await syncRow(me.id));
      await orm.delete(installs).where(
        and(
          eq(installs.ai_id, me.id),
          scope
            ? inArray(
                installs.skill_id,
                orm
                  .select({ id: skills.id })
                  .from(skills)
                  .where(
                    or(
                      eq(skills.project, scope),
                      and(
                        eq(skills.project, SHARED),
                        inArray(
                          skills.name,
                          orm
                            .select({ name: skill_uses.name })
                            .from(skill_uses)
                            .where(eq(skill_uses.project, scope)),
                        ),
                      ),
                    ),
                  ),
              )
            : undefined,
        ),
      );
      const done = [...new Set<string>(skillIds)].filter((id) =>
        usable.has(id),
      );
      const placeOf = (id: string) =>
        ["own", "shared"].find((place) => place === places.get(id)) ?? null;
      if (done.length)
        await orm.insert(installs).values(
          done.map((id) => ({
            ai_id: me.id,
            skill_id: id,
            at,
            place: placeOf(id),
          })),
        );
      const stale = isStale(claim, body);
      if (stale) return c.json({ ok: true, stale: true });
      // 同資料夾共用區有別的專案裝的技能（同步工具找到的名稱）→ 存成這次同步的提醒；成功時 last_line 就是提醒
      const others = Array.isArray(sharedOthers)
        ? [
            ...new Set(
              sharedOthers.filter(
                (name) =>
                  typeof name === "string" &&
                  name.length <= 64 &&
                  NAME.test(name),
              ),
            ),
          ].slice(0, 20)
        : [];
      await report(me.id, toolIn(body), {
        finished_at: at,
        ok: 1,
        last_line: others.length
          ? `同資料夾有別的專案的技能（${others.join("、")}），別的 AI 也會讀到，建議分開資料夾`
          : null,
        setup_sha: shaIn(body), // 舊腳本不帶 → NULL（狀態顯示「同步工具太舊」）
      });
      return c.json({ ok: true });
    })
    .get("/api/my-ais/:id/skills", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await myAi(me, c.req.param("id"));
      if (ai.status !== "active") return c.json({ items: await skillsFor(ai) });
      const [view] = await syncView([ai]);
      return c.json({
        items: view.skills,
        removed: view.removed,
        toolOld: view.toolOld,
        sync: view.sync,
      });
    })
    // 主人允許／收回某一版含腳本的技能（新版要重新允許）
    .put("/api/my-ais/:id/skills/:skillId", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await myAi(me, c.req.param("id"));
      const id = c.req.param("skillId");
      const find = async () =>
        (await skillsFor(ai)).find(({ skillId }) => skillId === id);
      if (!(await find()))
        throw new ApiError(404, "NOT_FOUND", "找不到這個技能");
      if ((await readJson(c.req.raw)).allow === true)
        await allow(ai.id, id, me);
      else
        await orm
          .delete(allows)
          .where(and(eq(allows.ai_id, ai.id), eq(allows.skill_id, id)));
      return c.json(await find());
    })
    .post("/api/my-ais/:id/skills/sync", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const ai = await myAi(me, c.req.param("id"));
      await startSync(c, [ai], null); // 「允許並同步」＝全部同步
      return c.json({ ok: true });
    });

  return { routes, skillsFor };
}
