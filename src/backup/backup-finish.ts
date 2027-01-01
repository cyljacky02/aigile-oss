// 匯入的收尾：接回母卡和發布卡、取消過時的建案申請、把你的登入交給備份裡的管理員，最後結束這個回合
import { and, eq, gte, isNotNull, lt, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import type {
  ApiEnv,
  People,
  Person,
  RequestScope,
  Statement,
} from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import type { BackupDb, BackupRounds, CurrentRound } from "./backup-round.ts";
import { CARD_POINTERS } from "./backup-tables.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  account_notices,
  app_settings,
  audit_log,
  cards,
  credentials,
  devices,
  directory_identities,
  docs,
  file_audit,
  files,
  messages,
  participants,
  project_creation_requests as requests,
  projects,
  workspace_members,
  workspaces,
} from "../db/schema.ts";

/** 你的登入：密碼、裝置、登入通知、公司帳號 */
const LOGIN_TABLES = [
  credentials,
  devices,
  account_notices,
  directory_identities,
];

interface Deps {
  orm: Orm;
  db: BackupDb;
  readJson(req: Request): Promise<Record<string, unknown>>;
  randId(prefix: string): string;
  nowIso(): string;
  rounds: BackupRounds;
  /** 這些人裡的管理員；沒有人類是 null */
  adminOf(people: People): Person | null;
  peopleMap(ctx: RequestScope): Promise<People>;
  afterRestore(): Promise<void>;
}

export function backupFinish({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  rounds,
  adminOf,
  peopleMap,
  afterRestore,
}: Deps) {
  /** 還在等的建案申請，跟匯入後的資料對不起來的原因；還算數是 NULL */
  const problem = sql`CASE
    WHEN NOT EXISTS (SELECT 1 FROM ${workspaces} WHERE ${workspaces.id} = ${requests.workspace_id})
      OR NOT EXISTS (SELECT 1 FROM ${participants} WHERE ${participants.id} = ${requests.requester_id} AND ${participants.kind} = 'human')
      THEN 'restore_invalid'
    WHEN NOT EXISTS (SELECT 1 FROM ${workspaces} WHERE ${workspaces.id} = ${requests.workspace_id} AND ${workspaces.create_projects} = 'approval')
      THEN 'policy_changed'
    WHEN EXISTS (SELECT 1 FROM ${participants} WHERE ${participants.id} = ${requests.requester_id} AND ${participants.status} = 'disabled')
      THEN 'account_disabled'
    WHEN NOT EXISTS (SELECT 1 FROM ${participants} WHERE ${participants.id} = ${requests.requester_id} AND ${participants.status} = 'active' AND (
      (${requests.workspace_id} = 'default' AND ${participants.workspace_id} = 'default' AND ${participants.workspace_removed_at} IS NULL)
      OR (${requests.workspace_id} <> 'default' AND EXISTS (SELECT 1 FROM ${workspace_members}
        WHERE ${workspace_members.workspace_id} = ${requests.workspace_id} AND ${workspace_members.participant_id} = ${participants.id} AND ${workspace_members.role} <> 'removed'))))
      THEN 'workspace_member_removed'
    ELSE NULL END`;
  const isOutdated = and(eq(requests.status, "pending"), isNotNull(problem));

  /** 稽核。回合已經換掉的話 action 是 NULL，違反 NOT NULL，整批取消 */
  function record(round: CurrentRound, actor: string, at: string) {
    const cancelled = orm
      .select({ count: sql`COUNT(*)::text` })
      .from(requests)
      .where(isOutdated);
    return orm.insert(audit_log).values({
      workspace_id: "default",
      actor_id: actor,
      action: sql`CASE WHEN ${rounds.isStill(round)} THEN 'backup.restore' ELSE NULL END`,
      target_id: round.id ?? null,
      detail: sql`'{"cancelledRequests":' || (${cancelled}) || '}'`,
      at,
    });
  }
  /** 卡片都匯完了，接回母卡、發布卡；備份裡沒有的就不接。接完刪掉暫存的設定 */
  function linkCards(column: keyof typeof CARD_POINTERS) {
    const kind = CARD_POINTERS[column];
    const target = alias(cards, "target");
    const isMine = eq(
      app_settings.key,
      sql`${`${kind}:`}::text || ${cards.seq}`,
    );
    const itsTarget = orm
      .select({ seq: target.seq })
      .from(target)
      .innerJoin(
        app_settings,
        eq(target.seq, sql`CAST(${app_settings.value} AS BIGINT)`),
      )
      .where(isMine);
    const noted = orm
      .select({ key: app_settings.key })
      .from(app_settings)
      .where(isMine);
    return [
      orm
        .update(cards)
        .set({ [column]: sql`(${itsTarget})` })
        .where(sql`EXISTS (${noted})`),
      orm
        .delete(app_settings)
        .where(
          and(
            gte(app_settings.key, `${kind}:`),
            lt(app_settings.key, `${kind};`),
          ),
        ),
    ];
  }
  /** 附件和它的紀錄，跟著訊息、專案的工作區走 */
  function placeFiles() {
    const orKeep = (...found: SQL[]) =>
      sql`COALESCE(${sql.join(found, sql`, `)})`;
    const ofMessage = orm
      .select({ id: messages.workspace_id })
      .from(messages)
      .where(eq(messages.id, files.message_id));
    const ofFile = orm
      .select({ id: files.workspace_id })
      .from(files)
      .where(eq(files.id, file_audit.file_id));
    const ofDoc = orm
      .select({ id: projects.workspace_id })
      .from(docs)
      .innerJoin(projects, eq(projects.id, docs.project))
      .where(eq(docs.id, file_audit.file_id));
    return [
      orm
        .update(files)
        .set({
          workspace_id: orKeep(sql`(${ofMessage})`, sql`${files.workspace_id}`),
        })
        .where(isNotNull(files.message_id)),
      orm
        .update(file_audit)
        .set({
          workspace_id: orKeep(
            sql`(${ofFile})`,
            sql`(${ofDoc})`,
            sql`${file_audit.workspace_id}`,
          ),
        })
        .where(isNotNull(file_audit.file_id)),
    ];
  }
  /** 你的登入（密碼、裝置、登入碼、登入通知）改掛到備份裡的管理員身上，刪掉暫時的你 */
  const handOver = (me: Person, admin: Person, others: Person[]) => [
    ...LOGIN_TABLES.map((table) =>
      orm
        .update(table as typeof devices)
        .set({ participant_id: admin.id })
        .where(eq(table.participant_id, me.id)),
    ),
    orm.delete(participants).where(eq(participants.id, me.id)),
    orm
      .update(participants)
      .set({ token: me.token, token_expires_at: me.token_expires_at || 0 })
      .where(eq(participants.id, admin.id)),
    orm
      .update(participants)
      .set({ is_admin: 1, platform_role: "admin" })
      .where(eq(participants.id, admin.id)),
    // 在線、待命是舊站的狀態：這個站還沒人見過他們
    orm
      .update(participants)
      .set({ last_seen_at: 0, standby_at: 0 })
      .where(ne(participants.id, admin.id)),
    // 其他人類的登入不在備份裡：成員頁與總覽標「要重設登入」，他重設後就清掉
    ...others.map(({ id }) => saveSetting(orm, `relogin:${id}`, nowIso())),
  ];
  const keepMyself = (me: Person, { name, code }: CurrentRound) =>
    orm
      .update(participants)
      .set({ name, code })
      .where(eq(participants.id, me.id));

  return new Hono<ApiEnv>().post("/api/admin/restore/finish", async (c) => {
    const me = c.get("me");
    const round = await rounds.mine(me);
    rounds.assertSame(round, (await readJson(c.req.raw)).restoreId);
    const humans = (await orm
      .select()
      .from(participants)
      .where(
        and(
          ne(participants.id, me.id),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      )) as Person[];
    const admin = adminOf(new Map(humans.map((human) => [human.id, human])));
    const at = nowIso();
    await db.syncIds(); // 稽核要用新的編號
    const changes = [
      record(round, admin?.id ?? me.id, at),
      orm
        .update(requests)
        .set({ status: "cancelled", decided_reason: problem, decided_at: at })
        .where(isOutdated),
      ...linkCards("parent_seq"),
      ...linkCards("release_card_seq"),
    ];
    const after = [
      saveSetting(orm, "restore_generation", round.id || randId("restore")),
      orm.insert(workspaces).values({ id: "default" }).onConflictDoNothing(),
      ...placeFiles(),
      ...(admin
        ? handOver(
            me,
            admin,
            humans.filter(({ id }) => id !== admin.id),
          )
        : [keepMyself(me, round)]),
    ];
    const statements: Statement[] = [
      rounds.queue(),
      ...changes.map(asStatement),
      rounds.end(),
      ...after.map(asStatement),
    ];
    try {
      await db.batch(statements);
    } catch (error) {
      await rounds.assertCurrent(round);
      throw error;
    }
    await db.syncIds(); // 匯入時明寫了流水號，自動編號要接到最大號後面
    await afterRestore();
    const people = [...(await peopleMap(c.get("ctx"))).values()];
    const countOf = (kind: Person["kind"]) =>
      people.filter((person) => person.kind === kind).length;
    return c.json({
      ok: true,
      admin: admin
        ? { participantId: admin.id, name: admin.name }
        : { participantId: me.id, name: round.name },
      humans: countOf("human"),
      ais: countOf("ai"),
    });
  });
}
