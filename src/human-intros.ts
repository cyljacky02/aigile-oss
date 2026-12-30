// 成員介紹：每個人的業務、專長、決定範圍、聯絡方式，和在各專案的角色與分工。AI 只能建議，由本人決定要不要採用
import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
  type Viewer,
} from "./api.ts";
import { anyOf, type Orm } from "./db/client.ts";
import {
  app_settings as settings,
  human_intro_fields as fields,
  human_intro_notices as changeNotices,
  human_intro_profile_notices as profileNotices,
  human_intro_suggestions as suggestions,
  messages,
  notifications,
} from "./db/schema.ts";

/** 不分專案的欄位；responsibility 是各專案自己的分工 */
const GLOBAL_FIELDS = ["business", "skills", "decisions", "contact"];
const VALUE_MAX = 200;
const SUMMARY_MAX = 150;

type Roles = Record<string, ByProject<string> | undefined>;

interface Deps {
  orm: Orm;
  /** 只給 projEvent 用，它還是 SQL 文字 */
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Viewer): void;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  projectsOf: { (person: Person): string[]; joined(person: Person): string[] };
  peopleMap(ctx: RequestScope): Promise<People>;
  adminOf: { is(people: People, person: Person): boolean };
  loadLeaders(force: true): Promise<ByProject<string[]>>;
  loadProjectRoles(force: true): Promise<Roles>;
  readRole(value: unknown): string;
  projEvent(
    project: string,
    actor: string,
    text: string,
    at: string,
  ): Statement;
  invalidatePeople(): void;
}

const pendingFor = (person: string) =>
  and(eq(suggestions.participant_id, person), isNull(suggestions.resolved_at));
const length = (value: string) => Array.from(value).length;

/** 一項修改：專案的分工（projects 裡的專案），或不分專案的欄位 */
function readEdit(edit: unknown, projects: string[]) {
  const { project = "", field, value }: Record<string, unknown> = Object(edit);
  const known =
    typeof project === "string" &&
    typeof field === "string" &&
    (project
      ? projects.includes(project) && field === "responsibility"
      : GLOBAL_FIELDS.includes(field));
  if (!known) throw invalid("Invalid intro field");
  if (typeof value !== "string" || length(value) > VALUE_MAX)
    throw invalid("Maximum 200 characters per field");
  return { project, field, value: value.trim() };
}

export function memberIntros({
  orm,
  db,
  readJson,
  randId,
  nowIso,
  requireHuman,
  assertWritable,
  projectsOf,
  peopleMap,
  adminOf,
  loadLeaders,
  loadProjectRoles,
  readRole,
  projEvent,
  invalidatePeople,
}: Deps) {
  const forbidden = (message: string) =>
    new ApiError(403, "FORBIDDEN", message);
  async function saveField(
    person: string,
    { project, field, value }: ReturnType<typeof readEdit>,
    by: string,
    at: string,
  ) {
    const next = { value, updated_by: by, updated_at: at };
    await orm
      .insert(fields)
      .values({ participant_id: person, project, field, ...next })
      .onConflictDoUpdate({
        target: [fields.participant_id, fields.project, fields.field],
        set: next,
      });
  }
  async function notify(
    recipient: string,
    message: string,
    reasons: string[],
    at: string,
  ) {
    const id = randId("notif");
    await orm.insert(notifications).values({
      id,
      recipient_id: recipient,
      message_id: message,
      reasons: JSON.stringify(reasons),
      created_at: at,
    });
    return id;
  }

  /** 看誰的介紹（沒帶 id＝自己）、看得到哪些專案、能改哪些 */
  async function access(c: Context<ApiEnv>) {
    const me = c.get("me");
    const people = await peopleMap(c.get("ctx"));
    const id = c.req.param("id");
    const target = id ? people.get(id) : me;
    const self = target?.id === me.id;
    const admin = adminOf.is(people, me);
    const projects = target
      ? projectsOf
          .joined(target)
          .filter((p) => self || admin || projectsOf(me).includes(p))
      : [];
    if (target?.kind !== "human" || (!self && !admin && !projects.length))
      throw new ApiError(404, "NOT_FOUND", "Introduction unavailable");
    const leaders = await loadLeaders(true);
    const human = me.kind === "human";
    return {
      people,
      target,
      self,
      projects,
      writable: human
        ? projects.filter((p) => self || admin || leaders[p]?.includes(me.id))
        : [],
      canEdit: human && (self || admin),
    };
  }

  async function profile(c: Context<ApiEnv>) {
    const { people, target, self, projects, writable, canEdit } =
      await access(c);
    const visible = (row: { project: string }) =>
      !row.project || projects.includes(row.project);
    const written = await orm
      .select({
        project: fields.project,
        field: fields.field,
        value: fields.value,
        updated_by: fields.updated_by,
        updated_at: fields.updated_at,
      })
      .from(fields)
      .where(eq(fields.participant_id, target.id))
      .orderBy(desc(fields.updated_at));
    // 建議只有本人看得到
    const proposed = self
      ? await orm
          .select({
            id: suggestions.id,
            project: suggestions.project,
            field: suggestions.field,
            value: suggestions.value,
            reason: suggestions.reason,
            proposed_by: suggestions.proposed_by,
          })
          .from(suggestions)
          .where(pendingFor(target.id))
          .orderBy(asc(suggestions.created_at))
      : [];
    return c.json({
      fields: written.filter(visible).map((row) => ({
        ...row,
        updatedByName: people.get(row.updated_by)?.name || "",
      })),
      projects,
      writable,
      canEdit,
      suggestions: proposed.filter(visible).map((row) => ({
        ...row,
        proposerName: people.get(row.proposed_by)?.name || "AI",
      })),
      untrusted_content: [
        "fields.value",
        "suggestions.value",
        "suggestions.reason",
        "suggestions.proposerName",
      ],
    });
  }

  async function update(c: Context<ApiEnv>) {
    const me = c.get("me");
    requireHuman(me);
    const { target, self, writable, canEdit } = await access(c);
    if (!canEdit) throw forbidden("Cannot edit introduction");
    const { edits } = await readJson(c.req.raw);
    if (
      !Array.isArray(edits) ||
      edits.length > writable.length + GLOBAL_FIELDS.length
    )
      throw invalid("Invalid intro fields");
    const at = nowIso();
    const changes: ReturnType<typeof readEdit>[] = [];
    for (const raw of edits) {
      const edit = readEdit(raw, []); // 專案的分工要從專案頁改
      if (changes.some((other) => other.field === edit.field))
        throw invalid("Duplicate field");
      await assertWritable(me, null);
      changes.push(edit);
    }
    for (const edit of changes) await saveField(target.id, edit, me.id, at);
    if (!self && changes.length)
      await orm.insert(profileNotices).values({
        notification_id: await notify(
          target.id,
          randId("intro"),
          ["profileIntro"],
          at,
        ),
        author_id: me.id,
      });
    return profile(c);
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:project/member-intros", async (c) => {
      const me = c.get("me");
      const project = c.req.param("project");
      const people = await peopleMap(c.get("ctx"));
      const admin = adminOf.is(people, me);
      if (!admin && !projectsOf(me).includes(project))
        throw forbidden("Project membership required");
      const leaders = (await loadLeaders(true))[project];
      const roles = await loadProjectRoles(true);
      const rows = await orm
        .select({
          participant_id: fields.participant_id,
          value: fields.value,
          updated_by: fields.updated_by,
          updated_at: fields.updated_at,
        })
        .from(fields)
        .where(
          and(eq(fields.project, project), eq(fields.field, "responsibility")),
        );
      const details = new Map(rows.map((row) => [row.participant_id, row]));
      const members = [...people.values()]
        .filter(
          (person) =>
            person.kind === "human" &&
            person.status === "active" &&
            projectsOf(person).includes(project),
        )
        .map((person) => {
          const row = details.get(person.id);
          return {
            id: person.id,
            name: person.name,
            kind: person.kind,
            role: roles[person.id]?.[project] ?? "",
            responsibility: row?.value || "",
            updatedAt: row?.updated_at,
            updatedBy: row && people.get(row.updated_by)?.name,
            updatedByOther: !!row && row.updated_by !== person.id,
            canEdit:
              me.kind === "human" &&
              (admin || person.id === me.id || leaders?.includes(me.id)),
          };
        });
      return c.json({
        members,
        leaderNames: (leaders ?? []).flatMap(
          (id) => members.find((member) => member.id === id)?.name || [],
        ),
        untrusted_content: [
          "leaderNames",
          "members.name",
          "members.role",
          "members.responsibility",
          "members.updatedBy",
        ],
      });
    })
    // 改某人在這個專案的角色和分工
    .patch("/api/projects/:project/member-intros/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { project, id: targetId } = c.req.param();
      const people = await peopleMap(c.get("ctx"));
      const target = people.get(targetId);
      const self = targetId === me.id;
      const leaders = await loadLeaders(true);
      if (
        target?.kind !== "human" ||
        target.status !== "active" ||
        !projectsOf(target).includes(project) ||
        !(
          adminOf.is(people, me) ||
          (projectsOf(me).includes(project) &&
            (self || leaders[project]?.includes(me.id)))
        )
      )
        throw forbidden("Cannot edit this project");
      await assertWritable(me, project);
      const body = await readJson(c.req.raw);
      if (typeof body.role !== "string") throw invalid("Role required");
      const role = readRole(body.role);
      await loadProjectRoles(true); // 沒有這筆設定時會先建立
      const [setting] = await orm
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, "project_roles"));
      if (!setting) throw new ApiError(500, "INTERNAL", "讀不到專案角色設定");
      const roles: Roles = JSON.parse(setting.value);
      const roleBefore = roles[target.id]?.[project] ?? "";
      const [row] = await orm
        .select({ value: fields.value })
        .from(fields)
        .where(
          and(
            eq(fields.participant_id, target.id),
            eq(fields.project, project),
            eq(fields.field, "responsibility"),
          ),
        );
      const valueBefore = row?.value || "";
      const edit = readEdit(
        {
          project,
          field: "responsibility",
          value:
            body.responsibility === undefined
              ? valueBefore
              : body.responsibility,
        },
        [project],
      );
      const roleChanged = roleBefore !== role;
      const valueChanged = valueBefore !== edit.value;
      if (!roleChanged && !valueChanged) return c.json({ ok: true });

      const at = nowIso();
      if (roleChanged) {
        const next = {
          ...roles,
          [target.id]: { ...roles[target.id], [project]: role },
        };
        // 要在其他寫入之前：同時有人改過角色就整個不做
        const { rowCount } = await orm
          .update(settings)
          .set({ value: JSON.stringify(next) })
          .where(
            and(
              eq(settings.key, "project_roles"),
              eq(settings.value, setting.value),
            ),
          );
        if (!rowCount)
          throw new ApiError(
            409,
            "CONFLICT",
            "Project roles changed. Reopen and retry.",
          );
        const [event, args] = projEvent(
          project,
          me.id,
          `${me.name} 更新 ${target.name} 的專案角色：${role}`,
          at,
        );
        await db.run(event, ...args);
      }
      await saveField(target.id, edit, me.id, at);
      if (!self) {
        const id = randId("msg");
        await orm.insert(messages).values({
          id,
          author_id: me.id,
          text: `[通知] 已更新 ${target.name} 的專案角色與分工`,
          project,
          created_at: at,
        });
        await notify(target.id, id, ["mention", "memberRole"], at);
        await orm.insert(changeNotices).values({
          message_id: id,
          new_role: roleChanged ? role : null,
          new_responsibility: valueChanged ? edit.value : null,
        });
      }
      await loadProjectRoles(true);
      invalidatePeople();
      return c.json({ ok: true });
    })
    .get("/api/me/intro", profile)
    .patch("/api/me/intro", update)
    .get("/api/participants/:id/intro", profile)
    .patch("/api/participants/:id/intro", update)
    .post("/api/participants/:id/intro/suggestions", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai") throw invalid("AI only");
      const { target, projects } = await access(c);
      const body = await readJson(c.req.raw);
      const { project, field, value } = readEdit(body, projects);
      const reason = body.reason ?? "";
      if (typeof reason !== "string" || length(reason) > VALUE_MAX)
        throw invalid("Maximum 200 characters for suggestion reason");
      await assertWritable(me, project || null);
      const id = randId("intro");
      await orm.insert(suggestions).values({
        id,
        participant_id: target.id,
        proposed_by: me.id,
        project,
        field,
        value,
        reason: reason.trim(),
        created_at: nowIso(),
      });
      return c.json({ id });
    })
    .post("/api/me/intro/suggestions/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { resolution } = await readJson(c.req.raw);
      if (resolution !== "accept" && resolution !== "reject")
        throw invalid("Invalid resolution");
      const id = c.req.param("id");
      const mine = and(eq(suggestions.id, id), pendingFor(me.id));
      const [suggestion] = await orm
        .select({
          project: suggestions.project,
          field: suggestions.field,
          value: suggestions.value,
        })
        .from(suggestions)
        .where(mine);
      if (
        !suggestion ||
        (suggestion.project && !projectsOf(me).includes(suggestion.project))
      )
        throw invalid("Suggestion unavailable");
      await assertWritable(me, suggestion.project || null);
      const at = nowIso();
      if (resolution === "accept")
        await saveField(me.id, suggestion, me.id, at);
      await orm
        .update(suggestions)
        .set({ resolved_at: at, resolution })
        .where(mine);
      return c.json({ ok: true });
    });

  /** 團隊頁的一行介紹：看得到的每個人一筆，沒寫的是空字串 */
  async function summaries(me: Viewer, people: People, project?: string) {
    const mine = projectsOf(me);
    const admin = adminOf.is(people, me);
    const visible = new Map<string, string>();
    for (const person of people.values()) {
      if (person.kind !== "human") continue;
      const shared = projectsOf(person).filter(
        (id) => admin || mine.includes(id),
      );
      if (
        (admin || person.id === me.id || shared.length) &&
        (!project || shared.includes(project))
      )
        visible.set(person.id, "");
    }
    if (!visible.size) return visible;
    const rows = await orm
      .select({ participant_id: fields.participant_id, value: fields.value })
      .from(fields)
      .where(
        and(
          anyOf(fields.participant_id, [...visible.keys()]),
          or(eq(fields.project, ""), eq(fields.project, project || "")),
          ne(fields.value, ""),
        ),
      )
      .orderBy(
        desc(fields.project),
        sql`CASE ${fields.field} WHEN 'business' THEN 1 WHEN 'skills' THEN 2 WHEN 'decisions' THEN 3 ELSE 4 END`,
      );
    for (const { participant_id: id, value } of rows) {
      const joined = [visible.get(id), value].filter(Boolean).join(" · ");
      visible.set(id, Array.from(joined).slice(0, SUMMARY_MAX).join(""));
    }
    return visible;
  }

  return { routes, summaries };
}
