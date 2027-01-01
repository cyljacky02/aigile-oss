// 刪掉的東西幾天內能復原，和成員能不能刪自己的訊息。工作區沒設就跟著平台
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AdminWrites } from "./admin-writes.ts";
import {
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { app_settings, workspaces } from "../db/schema.ts";

const DAY = 86_400_000;
const DEFAULT_DAYS = 30;
const PATH = "/api/workspace/delete-policy";

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireReauth(me: Person): Promise<unknown>;
  workspaceOf(me: Person): string;
  writes: Pick<AdminWrites, "adminWrite" | "event">;
}

/** 0 是刪了就清掉 */
export function readDays(value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 365
  )
    throw invalid("復原期需為 0～365 天");
  return value;
}

export function recoveryPolicy({
  orm,
  readJson,
  nowIso,
  requireAdmin,
  requireReauth,
  workspaceOf,
  writes,
}: Deps) {
  async function defaultDays() {
    const [row] = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, "recovery_days"));
    return row ? Number(row.value) : DEFAULT_DAYS;
  }
  async function policyFor(workspace: string) {
    const [defaultRecoveryDays, [row]] = await Promise.all([
      defaultDays(),
      orm.select().from(workspaces).where(eq(workspaces.id, workspace)),
    ]);
    // recovery_days 是舊欄位：30 是沒改過
    const older =
      row?.recovery_days === DEFAULT_DAYS ? null : row?.recovery_days;
    const workspaceRecoveryDays = row?.recovery_days_override ?? older ?? null;
    return {
      recoveryDays: workspaceRecoveryDays ?? defaultRecoveryDays,
      defaultRecoveryDays,
      workspaceRecoveryDays,
      deleteOwnMessages: row?.delete_own_messages ?? "members",
    };
  }
  /** 現在刪的話，什麼時候清掉 */
  async function timing(workspace: string) {
    const { recoveryDays: days } = await policyFor(workspace);
    const at = nowIso();
    const purgeAt = new Date(Date.parse(at) + days * DAY).toISOString();
    return { at, days, purgeAt };
  }

  const routes = new Hono<ApiEnv>()
    .get(PATH, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "查看復原政策");
      return c.json(await policyFor(workspaceOf(me)));
    })
    .put(PATH, async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "修改復原政策");
      await requireReauth(me);
      const workspace = workspaceOf(me);
      const { recoveryDays, deleteOwnMessages } = await readJson(c.req.raw);
      if (recoveryDays === undefined && deleteOwnMessages === undefined)
        throw invalid("請指定復原期或訊息刪除權限");
      const change = (set: Partial<typeof workspaces.$inferInsert>) =>
        asStatement(
          orm.update(workspaces).set(set).where(eq(workspaces.id, workspace)),
        );
      const changes: Statement[] = [];
      if (recoveryDays !== undefined)
        changes.push(
          change({
            recovery_days: DEFAULT_DAYS,
            // null 是跟著平台
            recovery_days_override:
              recoveryDays === null ? null : readDays(recoveryDays),
          }),
        );
      if (deleteOwnMessages !== undefined) {
        if (deleteOwnMessages !== "admins" && deleteOwnMessages !== "members")
          throw invalid("刪除權限需為 admins 或 members");
        changes.push(change({ delete_own_messages: deleteOwnMessages }));
      }
      const entry = writes.event(
        me,
        "workspace.recovery_policy",
        workspace,
        null,
        { recoveryDays, deleteOwnMessages },
      );
      await writes.adminWrite(me, entry, changes);
      return c.json(await policyFor(workspace));
    });
  return { routes, defaultDays, policyFor, timing };
}
export type RecoveryPolicy = ReturnType<typeof recoveryPolicy>;
