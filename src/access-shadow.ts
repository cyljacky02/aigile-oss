// 新舊權限並行比對：授權列（access-grants.ts）跟著現行欄位更新，再比每個人能做什麼。只記錄差異，不影響權限
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type ByProject,
  type Person,
  type Statement,
} from "./api.ts";
import {
  projectAccess,
  type Access,
  type GrantedActor,
  type PolicyProject,
} from "./access-policy.ts";
import { asStatement, openOrm } from "./db/client.ts";
import {
  access_grants as granted,
  app_settings,
  participants,
  projects,
  workspace_members,
} from "./db/schema.ts";
import { returnsRows } from "./guarded-writes.ts";
import { grantKey, projectGrants } from "./access-grants.ts";
import { LEADERS, parseList, READ_ONLY } from "./permission-lists.ts";

const LEGACY = "legacy";
const KEYS = [LEADERS, READ_ONLY];
const ACTIONS = ["discover", "read", "write", "manage"] as const;
/** 每列 6 個參數；一句的參數有上限（65,535） */
const INSERT_ROWS = 500;
const BATCH = 500;
const MAX_SAMPLES = 20;

type Sql = Statement[0];
/** node/db-pg.ts，或包在它外面的保護 */
interface Database {
  get(text: Sql, ...args: unknown[]): Promise<unknown>;
  all(text: Sql, ...args: unknown[]): Promise<unknown[]>;
  run(text: Sql, ...args: unknown[]): Promise<{ changes: number }>;
  query(config: Sql, values?: unknown[]): Promise<unknown>;
  batch(statements: Statement[], options?: object): Promise<unknown[]>;
}
type DifferenceType = "policy" | "projection" | "staleLegacy";
interface Difference {
  actorId: string;
  kind: string;
  project: string;
  action: string;
  legacy: boolean;
  grants: boolean;
}
type Sample = Difference & { type: DifferenceType; at: string };
/** 現行判斷：這個人、他工作區的專案、每個專案能做什麼 */
interface LegacyView {
  me: Person;
  projects: PolicyProject[];
  decide(project: PolicyProject): Partial<Access>;
}

/** 這句寫入會不會改到授權的來源資料（心跳、改名這類不算） */
export function touchesAccess(statement: Sql, args: unknown[] = []) {
  const text = typeof statement === "string" ? statement : statement.text;
  const written = text.replaceAll('"', ""); // Drizzle 的名稱有引號
  if (
    /^\s*(INSERT|DELETE)\b[\s\S]*?\b(INTO|FROM)\s+(participants|workspace_members|projects)\b/i.test(
      written,
    ) ||
    /^\s*UPDATE\s+(workspace_members|projects)\s+SET\b[\s\S]*\b(role|deleted_at|purged_at|workspace_id)\s*=/i.test(
      written,
    ) ||
    /^\s*UPDATE\s+participants\s+SET\b[\s\S]*?\b(projects|is_admin|platform_role|status|workspace_id|workspace_removed_at)\s*=/i.test(
      written.split(/\bWHERE\b/i)[0],
    )
  )
    return true;
  if (!/^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\bapp_settings\b/i.test(written))
    return false;
  return (
    /^\s*DELETE FROM app_settings\s*$/i.test(written) ||
    KEYS.some((key) => written.includes(`'${key}'`) || args.includes(key))
  );
}

/** 回傳的 db 會記下授權的來源有沒有改過，其他模組都要用它 */
export function createAccessShadow({
  db,
  onDifference = () => {},
}: {
  db: Database;
  onDifference?(item: Sample): void;
}) {
  const orm = openOrm(db);
  let isDirty = true;
  let running: Promise<number> = Promise.resolve(0);
  const stats = {
    since: new Date().toISOString(),
    checks: 0,
    decisions: 0,
    reconciled: 0,
    differences: { policy: 0, projection: 0, staleLegacy: 0 },
    samples: [] as Sample[],
  };
  /** 寫入完成後才標記：先標記的話，別的請求可能拿寫入前的資料投影完又清掉標記 */
  async function watched<Result>(
    statements: Statement[],
    work: () => Promise<Result>,
  ) {
    try {
      return await work();
    } finally {
      if (statements.some(([text, args]) => touchesAccess(text, args)))
        isDirty = true;
    }
  }
  /** 讀取的裡面，只有用 RETURNING 的是寫入 */
  const writesIn = (text: Sql, args: unknown[]): Statement[] =>
    returnsRows(text) ? [[text, args]] : [];
  const observed: Database = Object.assign(Object.create(db) as Database, {
    run: (text: Sql, ...args: unknown[]) =>
      watched([[text, args]], () => db.run(text, ...args)),
    query: (config: Sql, values?: unknown[]) =>
      watched([[config, values ?? []]], () => db.query(config, values)),
    batch: (statements: Statement[], options?: object) =>
      watched(statements, () => db.batch(statements, options)),
    get: (text: Sql, ...args: unknown[]) =>
      watched(writesIn(text, args), () => db.get(text, ...args)),
    all: (text: Sql, ...args: unknown[]) =>
      watched(writesIn(text, args), () => db.all(text, ...args)),
  });

  async function readExpected() {
    const [people, memberships, kept, settings] = await Promise.all([
      orm
        .select({
          id: participants.id,
          kind: participants.kind,
          status: participants.status,
          workspace_id: participants.workspace_id,
          workspace_removed_at: participants.workspace_removed_at,
          is_admin: participants.is_admin,
          platform_role: participants.platform_role,
          projects: participants.projects,
        })
        .from(participants),
      orm
        .select({
          workspace_id: workspace_members.workspace_id,
          participant_id: workspace_members.participant_id,
          role: workspace_members.role,
        })
        .from(workspace_members),
      orm
        .select({ id: projects.id })
        .from(projects)
        .where(isNull(projects.deleted_at)),
      orm.select().from(app_settings).where(inArray(app_settings.key, KEYS)),
    ]);
    const saved = (name: string) =>
      parseList<ByProject<string[]>>(
        settings.find(({ key }) => key === name)?.value,
      );
    return projectGrants({
      participants: people,
      memberships,
      projects: kept,
      leaders: saved(LEADERS),
      readOnly: saved(READ_ONLY),
    });
  }
  async function reconcileNow() {
    isDirty = false;
    try {
      const wanted = await readExpected();
      const at = new Date().toISOString();
      const statements: Statement[] = [];
      const current = await orm
        .select()
        .from(granted)
        .where(eq(granted.source, LEGACY));
      for (const row of current) {
        const key = grantKey(row);
        const next = wanted.get(key);
        wanted.delete(key);
        const isRow = and(
          eq(granted.subject_id, row.subject_id),
          eq(granted.resource_type, row.resource_type),
          eq(granted.resource_id, row.resource_id),
          eq(granted.source, LEGACY),
        );
        if (!next)
          statements.push(asStatement(orm.delete(granted).where(isRow)));
        else if (next.role !== row.role)
          statements.push(
            asStatement(
              orm
                .update(granted)
                .set({ role: next.role, granted_at: at })
                .where(isRow),
            ),
          );
      }
      const missing = [...wanted.values()];
      for (let i = 0; i < missing.length; i += INSERT_ROWS)
        statements.push(
          asStatement(
            orm
              .insert(granted)
              .values(
                missing
                  .slice(i, i + INSERT_ROWS)
                  .map((row) => ({ ...row, source: LEGACY, granted_at: at })),
              )
              .onConflictDoUpdate({
                target: [
                  granted.subject_id,
                  granted.resource_type,
                  granted.resource_id,
                  granted.source,
                ],
                set: {
                  role: sql`excluded.role`,
                  granted_at: sql`excluded.granted_at`,
                },
              }),
          ),
        );
      for (let i = 0; i < statements.length; i += BATCH)
        await db.batch(statements.slice(i, i + BATCH));
      stats.reconciled += statements.length;
      return statements.length;
    } catch (error) {
      isDirty = true;
      throw error;
    }
  }
  /** 同一份程式一次只跑一個，避免較舊的投影蓋掉較新的 */
  const reconcile = (force = false) =>
    (running = running
      .catch(() => 0)
      .then(() => (force || isDirty ? reconcileNow() : 0)));

  async function readActor(me: Person): Promise<GrantedActor> {
    const ids = [me.id];
    if (me.kind === "ai" && me.owner_id) ids.push(me.owner_id);
    const rows = await orm
      .select()
      .from(granted)
      .where(inArray(granted.subject_id, ids));
    return {
      kind: me.kind,
      grants: rows.filter((row) => row.subject_id === me.id),
      ownerGrants: rows.filter((row) => row.subject_id !== me.id),
    };
  }
  async function readDifferences(view: LegacyView): Promise<Difference[]> {
    const actor = await readActor(view.me);
    return view.projects.flatMap((project) => {
      const before = view.decide(project);
      const after = projectAccess(actor, project);
      stats.decisions += ACTIONS.length;
      return ACTIONS.filter((action) => !!before[action] !== after[action]).map(
        (action) => ({
          actorId: view.me.id,
          kind: view.me.kind,
          project: project.id,
          action,
          legacy: !!before[action],
          grants: after[action],
        }),
      );
    });
  }
  /** readLegacy(true)：跳過快取重讀 */
  async function compare(readLegacy: (fresh: boolean) => Promise<LegacyView>) {
    await reconcile();
    const view = await readLegacy(false);
    stats.checks++;
    let found = await readDifferences(view);
    if (!found.length) return;
    // 有差異才重讀，分辨是舊快取過期、投影漏跟，還是規則真的不同
    let type: DifferenceType = "staleLegacy";
    const fresh = await readDifferences(await readLegacy(true));
    if (fresh.length) {
      found = fresh;
      type = "projection";
      await reconcile(true);
      const settled = await readDifferences(await readLegacy(true));
      if (settled.length) {
        found = settled;
        type = "policy";
      }
    }
    stats.differences[type] += found.length;
    for (const item of found) {
      const sample = { type, at: new Date().toISOString(), ...item };
      stats.samples = [...stats.samples, sample].slice(-MAX_SAMPLES);
      onDifference(sample);
    }
  }
  return { db: observed, compare, reconcile, stats };
}

interface ReportDeps {
  /** 沒開比對是 null */
  shadow: Pick<ReturnType<typeof createAccessShadow>, "stats"> | null;
  requireHuman(me: Person): void;
  isPlatformAdmin(me: Person): boolean;
}
export const accessReport = ({
  shadow,
  requireHuman,
  isPlatformAdmin,
}: ReportDeps) =>
  new Hono<ApiEnv>().get("/api/platform/access-shadow", (c) => {
    const me = c.get("me");
    requireHuman(me);
    if (!isPlatformAdmin(me))
      throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能查看權限比對");
    return c.json(
      shadow ? { enabled: true, ...shadow.stats } : { enabled: false },
    );
  });
