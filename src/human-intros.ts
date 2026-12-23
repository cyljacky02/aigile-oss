// 成員介紹：每個人的業務、專長、決定範圍、聯絡方式，和在各專案的角色與分工。AI 只能建議，由本人決定要不要採用
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
  type RequestScope,
  type Row,
  type Statement,
  type Viewer,
} from "./api.ts";

/** 不分專案的欄位；responsibility 是各專案自己的分工 */
const GLOBAL_FIELDS = ["business", "skills", "decisions", "contact"];
const VALUE_MAX = 200;
const SUMMARY_MAX = 150;

type People = Map<string, Person>;
type Leaders = Record<string, string[] | undefined>;
type Roles = Record<string, Record<string, string | undefined> | undefined>;

interface Deps {
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Viewer): void;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  projectsOf: { (person: Person): string[]; joined(person: Person): string[] };
  peopleMap(ctx: RequestScope): Promise<People>;
  adminOf: { is(people: People, person: Person): boolean };
  loadLeaders(force: true): Promise<Leaders>;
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

const UPSERT =
  "ON CONFLICT(participant_id, project, field) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at";
const PENDING = "participant_id = ? AND resolved_at IS NULL";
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
  const saveField = (
    person: string,
    { project, field, value }: ReturnType<typeof readEdit>,
    by: string,
    at: string,
  ): Statement => [
    `INSERT INTO human_intro_fields (participant_id, project, field, value, updated_by, updated_at) VALUES (?,?,?,?,?,?) ${UPSERT}`,
    [person, project, field, value, by, at],
  ];
  const notification = (
    id: string,
    recipient: string,
    message: string,
    reasons: string[],
    at: string,
  ): Statement => [
    "INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES (?,?,?,?,?)",
    [id, recipient, message, JSON.stringify(reasons), at],
  ];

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
    const fields = await db.all<
      Row<
        "human_intro_fields",
        "project" | "field" | "value" | "updated_by" | "updated_at"
      >
    >(
      "SELECT project, field, value, updated_by, updated_at FROM human_intro_fields WHERE participant_id = ? ORDER BY updated_at DESC",
      target.id,
    );
    // 建議只有本人看得到
    const suggestions = self
      ? await db.all<
          Row<
            "human_intro_suggestions",
            "id" | "project" | "field" | "value" | "reason" | "proposed_by"
          >
        >(
          `SELECT id, project, field, value, reason, proposed_by FROM human_intro_suggestions WHERE ${PENDING} ORDER BY created_at`,
          target.id,
        )
      : [];
    return c.json({
      fields: fields.filter(visible).map((row) => ({
        ...row,
        updatedByName: people.get(row.updated_by)?.name || "",
      })),
      projects,
      writable,
      canEdit,
      suggestions: suggestions.filter(visible).map((row) => ({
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
    const writes: Statement[] = [];
    const seen = new Set<string>();
    for (const raw of edits) {
      const edit = readEdit(raw, []); // 專案的分工要從專案頁改
      if (seen.has(edit.field)) throw invalid("Duplicate field");
      seen.add(edit.field);
      await assertWritable(me, null);
      writes.push(saveField(target.id, edit, me.id, at));
    }
    if (!self && writes.length) {
      const id = randId("notif");
      writes.push(
        notification(id, target.id, randId("intro"), ["profileIntro"], at),
        [
          "INSERT INTO human_intro_profile_notices (notification_id, author_id) VALUES (?,?)",
          [id, me.id],
        ],
      );
    }
    if (writes.length) await db.batch(writes);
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
      const rows = await db.all<
        Row<
          "human_intro_fields",
          "participant_id" | "value" | "updated_by" | "updated_at"
        >
      >(
        "SELECT participant_id, value, updated_by, updated_at FROM human_intro_fields WHERE project = ? AND field = 'responsibility'",
        project,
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
      const leads = (await loadLeaders(true))[project]?.includes(me.id);
      if (
        target?.kind !== "human" ||
        target.status !== "active" ||
        !projectsOf(target).includes(project) ||
        !(
          adminOf.is(people, me) ||
          (projectsOf(me).includes(project) && (self || leads))
        )
      )
        throw forbidden("Cannot edit this project");
      await assertWritable(me, project);
      const body = await readJson(c.req.raw);
      if (typeof body.role !== "string") throw invalid("Role required");
      const role = readRole(body.role);
      await loadProjectRoles(true); // 沒有這筆設定時會先建立
      const setting = await db.get<Row<"app_settings", "value">>(
        "SELECT value FROM app_settings WHERE key = 'project_roles'",
      );
      if (!setting) throw new Error("project_roles is missing");
      const roles: Roles = JSON.parse(setting.value);
      const roleBefore = roles[target.id]?.[project] ?? "";
      const row = await db.get<Row<"human_intro_fields", "value">>(
        "SELECT value FROM human_intro_fields WHERE participant_id = ? AND project = ? AND field = 'responsibility'",
        target.id,
        project,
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
      const writes: Statement[] = [];
      if (roleChanged) {
        const next = {
          ...roles,
          [target.id]: { ...roles[target.id], [project]: role },
        };
        writes.push(
          // 同時有人改過角色：value 變成 NULL，違反 NOT NULL，整批取消
          [
            "UPDATE app_settings SET value = CASE WHEN value = ? THEN ? ELSE NULL END WHERE key = 'project_roles'",
            [setting.value, JSON.stringify(next)],
          ],
          projEvent(
            project,
            me.id,
            `${me.name} 更新 ${target.name} 的專案角色：${role}`,
            at,
          ),
        );
      }
      writes.push(saveField(target.id, edit, me.id, at));
      if (!self) {
        const id = randId("msg");
        writes.push(
          [
            "INSERT INTO messages (id, author_id, text, project, created_at) VALUES (?,?,?,?,?)",
            [
              id,
              me.id,
              `[通知] 已更新 ${target.name} 的專案角色與分工`,
              project,
              at,
            ],
          ],
          notification(
            randId("notif"),
            target.id,
            id,
            ["mention", "memberRole"],
            at,
          ),
          [
            "INSERT INTO human_intro_notices (message_id, new_role, new_responsibility) VALUES (?,?,?)",
            [id, roleChanged ? role : null, valueChanged ? edit.value : null],
          ],
        );
      }
      try {
        await db.batch(writes);
      } catch (error) {
        if (roleChanged && /not.null/i.test(String(error)))
          throw new ApiError(
            409,
            "CONFLICT",
            "Project roles changed. Reopen and retry.",
          );
        throw error;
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
      await db.run(
        "INSERT INTO human_intro_suggestions (id, participant_id, proposed_by, project, field, value, reason, created_at) VALUES (?,?,?,?,?,?,?,?)",
        id,
        target.id,
        me.id,
        project,
        field,
        value,
        reason.trim(),
        nowIso(),
      );
      return c.json({ id });
    })
    .post("/api/me/intro/suggestions/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { resolution } = await readJson(c.req.raw);
      if (resolution !== "accept" && resolution !== "reject")
        throw invalid("Invalid resolution");
      const id = c.req.param("id");
      const suggestion = await db.get<
        Row<"human_intro_suggestions", "project">
      >(
        `SELECT project FROM human_intro_suggestions WHERE id = ? AND ${PENDING}`,
        id,
        me.id,
      );
      if (
        !suggestion ||
        (suggestion.project && !projectsOf(me).includes(suggestion.project))
      )
        throw invalid("Suggestion unavailable");
      await assertWritable(me, suggestion.project || null);
      const at = nowIso();
      const writes: Statement[] = [
        [
          `UPDATE human_intro_suggestions SET resolved_at = ?, resolution = ? WHERE id = ? AND ${PENDING}`,
          [at, resolution, id, me.id],
        ],
      ];
      // 先套用再標成已處理；同時按兩次，第二次兩句都不會有作用
      if (resolution === "accept")
        writes.unshift([
          `INSERT INTO human_intro_fields (participant_id, project, field, value, updated_by, updated_at)
          SELECT participant_id, project, field, value, ?, ? FROM human_intro_suggestions WHERE id = ? AND ${PENDING} ${UPSERT}`,
          [me.id, at, id, me.id],
        ]);
      await db.batch(writes);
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
    const rows = await db.all<
      Row<"human_intro_fields", "participant_id" | "value">
    >(
      `SELECT participant_id, value FROM human_intro_fields
      WHERE participant_id IN (SELECT value FROM json_each(?)) AND (project = '' OR project = ?) AND value <> ''
      ORDER BY project DESC, CASE field WHEN 'business' THEN 1 WHEN 'skills' THEN 2 WHEN 'decisions' THEN 3 ELSE 4 END`,
      JSON.stringify([...visible.keys()]),
      project || "",
    );
    for (const { participant_id: id, value } of rows) {
      const joined = [visible.get(id), value].filter(Boolean).join(" · ");
      visible.set(id, Array.from(joined).slice(0, SUMMARY_MAX).join(""));
    }
    return visible;
  }

  return { routes, summaries };
}
