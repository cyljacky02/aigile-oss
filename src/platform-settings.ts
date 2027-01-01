// 平台設定：訊息附件保存多久、刪掉的東西幾天內能復原。只有平台管理員能看、能改
import { Hono } from "hono";
import { ApiError, type ApiEnv, type Person, type ReadJson } from "./api.ts";
import type { AdminWrites } from "./access/admin-writes.ts";
import { saveSetting } from "./app-settings.ts";
import { asStatement, type Orm } from "./db/client.ts";
import type { fileTtl } from "./files/file-ttl.ts";
import { readDays, type RecoveryPolicy } from "./access/recovery-policy.ts";

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  platformAdmin(me: Person): boolean;
  /** 重要設定要先重新確認身分 */
  requireReauth(me: Person): Promise<unknown>;
  ttl: Pick<
    ReturnType<typeof fileTtl>,
    "readPlatform" | "setPlatform" | "platformChange" | "platformView"
  >;
  writes: Pick<AdminWrites, "adminWrite" | "event">;
  policy: Pick<RecoveryPolicy, "defaultDays">;
}

export function platformSettings({
  orm,
  readJson,
  nowIso,
  platformAdmin,
  requireReauth,
  ttl,
  writes,
  policy,
}: Deps) {
  function requirePlatformAdmin(me: Person) {
    if (!platformAdmin(me))
      throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能管理平台設定");
  }
  const view = async (
    fileTtl: Awaited<ReturnType<typeof ttl.readPlatform>>,
  ) => ({
    fileTtl: ttl.platformView(fileTtl, true),
    recoveryDays: await policy.defaultDays(),
  });

  return new Hono<ApiEnv>()
    .get("/api/platform/settings", async (c) => {
      requirePlatformAdmin(c.get("me"));
      return c.json(await view(await ttl.readPlatform()));
    })
    .put("/api/platform/settings", async (c) => {
      const me = c.get("me");
      requirePlatformAdmin(me);
      const { fileTtlHours, recoveryDays } = await readJson(c.req.raw);
      if (recoveryDays === undefined)
        return c.json(await view(await ttl.setPlatform(me, fileTtlHours)));
      readDays(recoveryDays);
      await requireReauth(me);
      const current = await ttl.readPlatform();
      const next =
        fileTtlHours === undefined
          ? null
          : ttl.platformChange(me, fileTtlHours, current);
      const audit = writes.event(
        me,
        "platform.recovery_policy",
        "default",
        null,
        { recoveryDays },
        nowIso(),
        "default",
      );
      const changes = [saveSetting(orm, "recovery_days", String(recoveryDays))];
      if (next)
        changes.push(saveSetting(orm, "file_ttl", JSON.stringify(next)));
      await writes.adminWrite(me, audit, changes.map(asStatement), {
        platform: true,
      });
      return c.json(await view(next ? { ...next, set: true } : current));
    });
}
