// 角色技能庫：專案成員上傳技能包（資料夾含 SKILL.md），AI 由主人手動同步（skill-sync.ts）、依工具裝到對的資料夾。
// 規則：
//   - 只有說明文件的直接上架；含腳本的：負責人／管理員上傳的直接上架，其他成員上傳的要負責人／管理員核准（看全文與差異）
//   - 每個 AI 的主人允許「這一版」才安裝含腳本的包
//   - 技能只發給該專案、指定的 AI（所有 AI／指定角色／指定 AI）；新版或下架由平台私訊主人（每位主人一則）
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  lt,
  ne,
  notInArray,
} from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
} from "../api.ts";
import { anyOf } from "../db/client.ts";
import {
  skill_allows as allows,
  skill_installs as installs,
  skill_uses as uses,
  skills,
} from "../db/schema.ts";
import { ROLES } from "../access/roles.ts";
import {
  canonical,
  encTarget,
  readPackage,
  SHARED,
  targetOf,
  type SkillPackage,
} from "./skill-package.ts";
import {
  listed,
  LIVE,
  packOf,
  skillCatalog,
  type CatalogDeps,
  type ListedSkill,
  type Scope,
  type Shown,
} from "./skill-catalog.ts";
import { skillSync, syncLink, type SyncDeps } from "./skill-sync.ts";
import {
  SKILL_TEMPLATES,
  TEMPLATE_CATEGORIES,
  templateIn,
  templateMarkOf,
} from "./skill-templates.ts";

const MAX_BODY_BYTES = 7 * 1024 * 1024; // 一般 API 上限 256 KB；技能放寬（技能包文字 5 MB，加上 JSON 跳脫）
interface Deps extends CatalogDeps, Omit<SyncDeps, keyof CatalogDeps> {
  readJson(req: Request, max?: number): Promise<Record<string, unknown>>;
  randId(prefix: string): string;
  sha256(text: string): Promise<string>;
  /** roIn 用的是快取，先載入 */
  loadReadOnly(): Promise<unknown>;
}

const scriptsNote = (skill: ListedSkill) =>
  skill.has_scripts ? `含腳本 ${skill.has_scripts} 個，要你允許才會安裝` : "";

export function skillLibrary(deps: Deps) {
  const {
    orm,
    readJson,
    randId,
    nowIso,
    sha256,
    peopleMap,
    projectsOf,
    PROJECTS,
    nameOf,
    loadLeaders,
    canDiscover,
    assertNoSecret,
    writeDm,
    requireHuman,
    assertWritable,
    loadReadOnly,
    roIn,
    storage,
  } = deps;
  const catalog = skillCatalog(deps);
  const {
    findSkills,
    named,
    isPublished,
    skillById,
    publishedOf,
    usedIn,
    usesOf,
    useOf,
    isUse,
    filesOf,
    isActiveAi,
    isFor,
    aisFor,
    roleOptions,
    readTarget,
    assertNoClash,
    inProject,
    isAdmin,
    canManage,
    canSee,
    projectIn,
    managedProject,
    view,
    withInstalls,
  } = catalog;

  /** 上架中的大家看得到；待核准／退回的只有管理員與上傳的人看得到 */
  async function sharedView(me: Person, people: People) {
    const admin = isAdmin(me, people);
    const rows: ListedSkill[] = await findSkills(
      eq(skills.project, SHARED),
      notInArray(skills.status, ["superseded", "removed"]),
    ).orderBy(asc(skills.name), desc(skills.version));
    const used = new Map(
      (
        await orm
          .select({ name: uses.name, n: count() })
          .from(uses)
          .groupBy(uses.name)
      ).map(({ name, n }) => [name, n]),
    );
    return {
      items: rows
        .filter(
          ({ status, uploaded_by }) =>
            admin || status === "published" || uploaded_by === me.id,
        )
        .map((skill) => ({
          ...view(skill, people),
          usedBy: used.get(skill.name) || 0, // 幾個專案選用
          canReview:
            skill.status === "pending" && admin && skill.uploaded_by !== me.id,
        })),
      canUpload: me.kind === "human",
      canManage: admin,
    };
  }
  /** 技能分頁一次拿全部；收件匣也用 */
  async function overview(ctx: Scope, me: Person) {
    const people = await peopleMap(ctx);
    const admin = isAdmin(me, people);
    const leaders = await loadLeaders();
    const projects = PROJECTS.filter(
      (id) => canDiscover(me, id) && (admin || inProject(me, id)),
    );
    const common = {
      roles: ROLES.map(({ key }) => key),
      shared: await sharedView(me, people),
    };
    if (!projects.length) return { items: [], projects: [], ...common };
    await loadReadOnly();
    const manages = (project: string) =>
      me.kind === "human" &&
      !roIn(me, project) &&
      (admin || !!leaders[project]?.includes(me.id));
    const own: ListedSkill[] = await findSkills(
      ne(skills.status, "superseded"),
      anyOf(skills.project, projects),
    ).orderBy(desc(skills.uploaded_at));
    const list = [
      ...own.filter(
        ({ project, status, uploaded_by }) =>
          manages(project) || status === "published" || uploaded_by === me.id,
      ),
      ...(await usedIn(projects)),
    ];
    return {
      items: (await withInstalls(list, people)).map((item, i) => ({
        ...item,
        canReview:
          item.status === "pending" &&
          manages(item.project) &&
          list[i].uploaded_by !== me.id,
      })),
      projects: await Promise.all(
        projects.map(async (id) => ({
          id,
          name: nameOf(id),
          count: list.filter(
            ({ project, status }) =>
              project === id && !["removed", "rejected"].includes(status),
          ).length,
          canUpload: me.kind === "human" && inProject(me, id) && !roIn(me, id),
          canManage: manages(id),
          roles: await roleOptions(id),
          ais: [...people.values()]
            .filter((person) => isActiveAi(person, id))
            .map((ai) => ({
              participantId: ai.id,
              name: ai.name,
              roleKey: ai.role_key || "",
              owner: people.get(ai.owner_id ?? "")?.name || "",
              projectCount: projectsOf(ai).length,
            })),
        })),
      ),
      ...common,
    };
  }

  function humanOnly(me: Person) {
    if (me.kind !== "human")
      throw new ApiError(403, "FORBIDDEN", "AI 不能上傳技能，請所屬人類上傳");
  }

  // ---------- 通知主人 ----------
  /**
   * 平台私訊主人（發送者記 system，放在主人與他第一隻 AI 的私訊串；每位主人一則，寫「你有 N 隻 AI」）。
   * ais：只通知這幾隻的主人；沒給就是會收到這個技能的全部
   */
  async function tellOwners(
    ctx: Scope,
    skill: Shown,
    key: string,
    text: (n: number) => string,
    ais?: Person[],
  ) {
    const people = await peopleMap(ctx);
    const byOwner = Map.groupBy(
      ais ?? aisFor(skill, people),
      (ai) => ai.owner_id ?? "",
    );
    for (const [ownerId, theirs] of byOwner) {
      const human = people.get(ownerId);
      if (human?.status !== "active") continue;
      await writeDm({
        human,
        ai: theirs[0],
        from: "system",
        text: text(theirs.length),
        project: skill.project,
        requestId: `skill_${key}_${human.id}`,
      }).catch(() => {});
    }
  }
  const goSync = (base: string) =>
    `前往同步（按「全部同步」一次處理）：${syncLink(base)}`;
  const willRemove = (base: string) =>
    `同步後會從 AI 的技能資料夾移除（按「全部同步」一次處理）：${syncLink(base)}`;
  /** 改了發給誰：新加入的 AI 主人收到「現在也發給」，被拿掉的收到「不再發給」 */
  async function tellTargetChange(
    c: Context<ApiEnv>,
    skill: ListedSkill,
    before: string,
    after: string,
    { name, place = "", key }: { name: string; place?: string; key: string },
  ) {
    const ctx = c.get("ctx");
    const people = await peopleMap(ctx);
    const { project } = skill;
    const had = new Set(aisFor({ project, roles: before }, people));
    const has = new Set(aisFor({ project, roles: after }, people));
    const added = [...has].filter((ai) => !had.has(ai));
    const dropped = [...had].filter((ai) => !has.has(ai));
    const stamp = Date.now();
    if (added.length)
      await tellOwners(
        ctx,
        skill,
        `to_${key}_${stamp}`,
        (n) =>
          `🧩 技能改發給誰：${name}第 ${skill.version} 版${place}現在也發給你的 ${n} 隻 AI${!skill.shared && skill.has_scripts ? `（${scriptsNote(skill)}）` : ""}。${goSync(c.env.base)}`,
        added,
      );
    if (dropped.length)
      await tellOwners(
        ctx,
        skill,
        `tox_${key}_${stamp}`,
        (n) =>
          `🧩 技能改發給誰：${name}${place}不再發給你的 ${n} 隻 AI，${willRemove(c.env.base)}`,
        dropped,
      );
  }

  // ---------- 上架 ----------
  /** 上架這一版，前一版收起，通知主人。by：核准的人 */
  async function publish(
    c: Context<ApiEnv>,
    skill: ListedSkill,
    by: Person | null,
  ) {
    const ctx = c.get("ctx");
    const { project, name } = skill;
    await orm
      .update(skills)
      .set({ status: "superseded" })
      .where(and(named(project, name), isPublished, ne(skills.id, skill.id)));
    const [published]: ListedSkill[] = await orm
      .update(skills)
      .set({
        status: "published",
        ...(by ? { reviewed_by: by.id, reviewed_at: nowIso() } : {}),
      })
      .where(eq(skills.id, skill.id))
      .returning(listed);
    const note = scriptsNote(skill);
    const text = (label: string) => (n: number) =>
      `🧩 技能有新版：${label} 的「${name}」第 ${skill.version} 版${note ? `（${note}）` : ""}，你有 ${n} 隻 AI 會用到。${goSync(c.env.base)}`;
    if (project !== SHARED)
      await tellOwners(ctx, skill, skill.id, text(nameOf(project)));
    // 共用技能新版：每個選用的專案各通知一次（用那個專案選的發給誰）
    else
      for (const use of await usesOf(name))
        await tellOwners(
          ctx,
          use,
          `${skill.id}_${use.project}`,
          text("平台共用"),
        );
    return published;
  }
  /** 存成下一版（待核准） */
  async function addVersion(
    me: Person,
    project: string,
    roles: string,
    about: Pick<
      ListedSkill,
      "name" | "description" | "sha256" | "size" | "has_scripts"
    >,
    { files, pack }: Pick<SkillPackage, "files" | "pack">,
  ) {
    const id = randId("sk");
    let saved = JSON.stringify(files);
    if (pack) {
      if (!storage)
        throw new ApiError(
          503,
          "NO_STORAGE",
          "這個環境沒有檔案儲存，不能上傳技能包",
        );
      const key = `skillpack_${id}`;
      await storage.put(key, new TextEncoder().encode(saved), {
        mime: "application/json",
        name: about.name,
      });
      saved = JSON.stringify({ pack: { key, ...pack } });
    }
    const latest = await latestOf(project, about.name);
    const [skill]: ListedSkill[] = await orm
      .insert(skills)
      .values({
        ...about,
        id,
        project,
        version: (latest?.version ?? 0) + 1,
        files: saved,
        roles,
        status: "pending",
        uploaded_by: me.id,
        uploaded_at: nowIso(),
      })
      .returning(listed);
    return skill;
  }
  /** 新上傳的一版；還沒核准的舊版作廢，不用審兩次 */
  async function addUpload(...version: Parameters<typeof addVersion>) {
    const skill = await addVersion(...version);
    await orm
      .update(skills)
      .set({ status: "superseded" })
      .where(
        and(
          named(skill.project, skill.name),
          eq(skills.status, "pending"),
          ne(skills.id, skill.id),
        ),
      );
    return skill;
  }
  async function latestOf(project: string, name: string) {
    const [latest] = await findSkills(named(project, name))
      .orderBy(desc(skills.version))
      .limit(1);
    return latest as ListedSkill | undefined; // 還沒有任何版本
  }
  /** 讀上傳的內容；平台成員的 Token、接入連結也擋 */
  async function readUpload(body: Record<string, unknown>) {
    const upload = readPackage(body.files);
    for (const { text } of upload.files) await assertNoSecret(text);
    const { name, description, size, scripts } = upload;
    const sha = await sha256(canonical(upload.files));
    return {
      upload,
      about: { name, description, size, sha256: sha, has_scripts: scripts },
    };
  }
  const sameContent = (message: string) =>
    new ApiError(409, "SAME_CONTENT", message);
  /** 收起上架中和待核准的版本 */
  async function takeDown(project: string, name: string, missing: string) {
    const removed = await orm
      .update(skills)
      .set({ status: "removed" })
      .where(and(named(project, name), inArray(skills.status, LIVE)))
      .returning({ id: skills.id });
    if (!removed.length) throw new ApiError(404, "NOT_FOUND", missing);
    return removed.length;
  }

  const sync = skillSync(deps, catalog);

  const LIBRARY = "/api/projects/:id/skills";
  const USE = `${LIBRARY}/shared/:name`;
  /** 專案選用共用技能的四支 API：負責人或管理員才行 */
  async function sharedUse(c: Context<ApiEnv>) {
    const project = await managedProject(
      c,
      "只有這個專案的負責人或群組管理員能選用共用技能",
    );
    const name = c.req.param("name") ?? "";
    return { project, name, skill: await publishedOf(SHARED, name) };
  }
  const notUsed = () =>
    new ApiError(404, "NOT_FOUND", "這個專案沒有選用這個共用技能");
  async function useView(ctx: Scope, project: string, name: string) {
    const [used] = await usedIn([project], name);
    return used ? view(used, await peopleMap(ctx)) : { name, project };
  }

  const routes = new Hono<ApiEnv>()
    // 範本跟著程式走，所有專案共用；套用＝複製成本專案技能（前端帶內容走一般上傳）
    .get("/api/skill-templates", (c) => {
      requireHuman(c.get("me"));
      const lang =
        new URL(c.req.url).searchParams.get("lang") === "en" ? "en" : "zh";
      return c.json({
        lang,
        categories: TEMPLATE_CATEGORIES,
        items: SKILL_TEMPLATES.map((template) => templateIn(template, lang)),
      });
    })
    .get("/api/skills", async (c) =>
      c.json(await overview(c.get("ctx"), c.get("me"))),
    )
    .get(LIBRARY, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = projectIn(c);
      if (!(await canSee(ctx, me, project)))
        throw new ApiError(403, "FORBIDDEN", "你不屬於這個專案");
      const manage = await canManage(ctx, me, project);
      const people = await peopleMap(ctx);
      const own: ListedSkill[] = await findSkills(
        eq(skills.project, project),
        ne(skills.status, "superseded"),
      ).orderBy(asc(skills.name), desc(skills.version));
      const used = await usedIn([project]);
      const usedNames = new Set(used.map(({ name }) => name));
      const available: ListedSkill[] = await findSkills(
        eq(skills.project, SHARED),
        isPublished,
      ).orderBy(asc(skills.name));
      await loadReadOnly();
      return c.json({
        // 一般成員：已上架的＋自己上傳的；負責人／管理員：除了舊版都看得到
        items: await withInstalls(
          [
            ...own.filter(
              ({ status, uploaded_by }) =>
                manage || status === "published" || uploaded_by === me.id,
            ),
            ...used,
          ],
          people,
        ),
        canManage: manage,
        canUpload:
          me.kind === "human" && inProject(me, project) && !roIn(me, project),
        roles: await roleOptions(project),
        // 「從共用區選用」用；used＝這個專案已選用
        sharedAvailable: available.map((skill) => ({
          ...view(skill, people),
          used: usedNames.has(skill.name),
        })),
      });
    })
    .post(LIBRARY, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = projectIn(c);
      humanOnly(me);
      if (!inProject(me, project))
        throw new ApiError(403, "FORBIDDEN", "只有這個專案的成員能上傳技能");
      await assertWritable(me, project);
      const body = await readJson(c.req.raw, MAX_BODY_BYTES);
      const { upload, about } = await readUpload(body);
      const target = await readTarget(ctx, project, body);
      const roles = encTarget(target);
      const latest = await latestOf(project, about.name);
      if (
        latest?.sha256 === about.sha256 &&
        encTarget(targetOf(latest)) === roles
      )
        throw sameContent(
          `「${about.name}」內容跟第 ${latest.version} 版一樣，不用重傳`,
        );
      await assertNoClash(ctx, me, project, about.name, target);
      const skill = await addUpload(me, project, roles, about, upload);
      // 純文字，或負責人／管理員上傳 → 直接上架
      const direct = !upload.scripts || (await canManage(ctx, me, project));
      return c.json(
        view(
          direct ? await publish(c, skill, null) : skill,
          await peopleMap(ctx),
        ),
        201,
      );
    })
    // 平台共用區：任何人類成員都能送；管理員傳的直接上架，其他人送管理員核准（含純文字的）。發給誰由各專案選用時再設
    .post("/api/skills/shared", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      humanOnly(me);
      const { upload, about } = await readUpload(
        await readJson(c.req.raw, MAX_BODY_BYTES),
      );
      const latest = await latestOf(SHARED, about.name);
      if (latest?.sha256 === about.sha256)
        throw sameContent(
          `「${about.name}」內容跟共用區第 ${latest.version} 版一樣，不用重傳`,
        );
      const people = await peopleMap(ctx);
      const skill = await addUpload(me, SHARED, "[]", about, upload);
      return c.json(
        view(
          isAdmin(me, people) ? await publish(c, skill, null) : skill,
          people,
        ),
        201,
      );
    })
    // 各專案的選用記著，但沒有上架版就不發給任何 AI
    .post("/api/skills/shared/:name/remove", async (c) => {
      const ctx = c.get("ctx");
      if (!isAdmin(c.get("me"), await peopleMap(ctx)))
        throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能下架共用技能");
      const name = c.req.param("name");
      const current = await publishedOf(SHARED, name);
      const removed = await takeDown(
        SHARED,
        name,
        "共用區沒有上架中的這個技能",
      );
      if (current)
        for (const use of await usesOf(name))
          await tellOwners(
            ctx,
            use,
            `rm_shared_${name}_${use.project}_${Date.now()}`,
            (n) =>
              `🧩 技能庫下架：平台共用的「${name}」，你有 ${n} 隻 AI 裝過。${willRemove(c.env.base)}`,
          );
      return c.json({ removed });
    })
    .post(`${USE}/use`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { project, name, skill } = await sharedUse(c);
      if (!skill)
        throw new ApiError(404, "NOT_FOUND", "共用區沒有上架中的這個技能");
      const target = await readTarget(ctx, project, await readJson(c.req.raw));
      if (await useOf(project, name))
        throw new ApiError(
          409,
          "ALREADY_USED",
          "這個專案已經選用了，要改發給誰請用「改發給誰」",
        );
      await assertNoClash(ctx, me, project, name, target, { using: true });
      const roles = encTarget(target);
      await orm
        .insert(uses)
        .values({ project, name, roles, by_id: me.id, at: nowIso() });
      const note = scriptsNote(skill);
      await tellOwners(
        ctx,
        { project, roles },
        `use_${skill.id}_${project}_${Date.now()}`,
        (n) =>
          `🧩 技能有新版：平台共用的「${name}」第 ${skill.version} 版（${nameOf(project)} 選用）${note ? `，${note}` : ""}，你有 ${n} 隻 AI 會用到。${goSync(c.env.base)}`,
      );
      return c.json(await useView(ctx, project, name), 201);
    })
    .put(`${USE}/target`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { project, name, skill } = await sharedUse(c);
      const use = await useOf(project, name);
      if (!use) throw notUsed();
      const target = await readTarget(
        ctx,
        project,
        await readJson(c.req.raw),
        targetOf(use).roles,
      );
      await assertNoClash(ctx, me, project, name, target, { using: true });
      const roles = encTarget(target);
      await orm.update(uses).set({ roles }).where(isUse(project, name));
      if (skill)
        await tellTargetChange(
          c,
          { ...skill, project, shared: true },
          use.roles,
          roles,
          {
            name: `平台共用的「${name}」`,
            place: `（${nameOf(project)}）`,
            key: `${skill.id}_${project}`,
          },
        );
      return c.json(await useView(ctx, project, name));
    })
    .post(`${USE}/unuse`, async (c) => {
      const { project, name, skill } = await sharedUse(c);
      const [use] = await orm
        .delete(uses)
        .where(isUse(project, name))
        .returning({ roles: uses.roles });
      if (!use) throw notUsed();
      if (skill)
        await tellOwners(
          c.get("ctx"),
          { project, roles: use.roles },
          `unuse_${skill.id}_${project}_${Date.now()}`,
          (n) =>
            `🧩 技能庫下架：${nameOf(project)} 不再選用平台共用的「${name}」，你有 ${n} 隻 AI 裝過。${willRemove(c.env.base)}`,
        );
      return c.json({ removed: 1 });
    })
    // 複製成這個專案自己的（之後不再跟共用區更新），選用關係拿掉；發給誰沿用
    .post(`${USE}/copy`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const { project, name, skill } = await sharedUse(c);
      const use = await useOf(project, name);
      if (!use) throw notUsed();
      if (!skill)
        throw new ApiError(
          409,
          "NOT_PUBLISHED",
          "共用區已經沒有上架中的這個技能，不能複製",
        );
      await assertNoClash(ctx, me, project, name, targetOf(use), {
        leaving: true,
      });
      const { description, sha256: sha, size, has_scripts } = skill;
      const pack = packOf(skill);
      const copy = await addVersion(
        me,
        project,
        use.roles,
        { name, description, sha256: sha, size, has_scripts },
        { files: await filesOf(skill), pack },
      );
      await orm.delete(uses).where(isUse(project, name));
      return c.json(
        view(await publish(c, copy, me), await peopleMap(ctx)),
        201,
      );
    })
    // 單一版本：全文；附上前一個上架過的版本，網頁算差異
    .get("/api/skills/:id", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const notFound = () => new ApiError(404, "NOT_FOUND", "找不到這個技能");
      const people = await peopleMap(ctx);
      await loadReadOnly();
      const managesIn = async (project: string) =>
        (await canManage(ctx, me, project)) && !roIn(me, project);
      let skill = await skillById(c.req.param("id"));
      if (!skill) throw notFound();
      const { project: home } = skill;
      const shared = home === SHARED;
      if (!(shared ? me.kind === "human" : await canSee(ctx, me, home)))
        throw notFound();
      let manage = shared ? isAdmin(me, people) : await managesIn(home);
      // 從專案技能頁打開共用技能（?project=）：當成那個專案選用的來看——發給誰、能不能管理都照那個專案
      const from = new URL(c.req.url).searchParams.get("project");
      if (
        shared &&
        from &&
        PROJECTS.includes(from) &&
        (await canSee(ctx, me, from))
      ) {
        const [used] = await usedIn([from], skill.name);
        if (used?.id === skill.id) {
          skill = { ...used, template: skill.template };
          manage = await managesIn(from);
        }
      }
      if (
        skill.status !== "published" &&
        !manage &&
        skill.uploaded_by !== me.id
      )
        throw notFound();
      const [previous] = (await findSkills(
        named(home, skill.name),
        inArray(skills.status, ["published", "superseded"]),
        lt(skills.version, skill.version),
      )
        .orderBy(desc(skills.version))
        .limit(1)) as (ListedSkill | undefined)[];
      const { id, has_scripts } = skill;
      const aisWith = async (table: typeof installs | typeof allows) =>
        new Set(
          (
            await orm
              .select({ ai: table.ai_id })
              .from(table)
              .where(eq(table.skill_id, id))
          ).map(({ ai }) => ai),
        );
      const installed = await aisWith(installs);
      const allowed = await aisWith(allows);
      const ais = skill.status === "published" ? aisFor(skill, people) : [];
      return c.json({
        ...view(skill, people),
        files: await filesOf(skill),
        previous: previous
          ? {
              ...view(previous, people),
              files: await filesOf(previous).catch(() => []),
            }
          : null,
        canReview:
          skill.status === "pending" && manage && skill.uploaded_by !== me.id,
        canManage: manage,
        installs: ais.map((ai) => ({
          aiId: ai.id,
          name: ai.name,
          owner: people.get(ai.owner_id ?? "")?.name || "?",
          mine: ai.owner_id === me.id,
          state: installed.has(ai.id)
            ? "installed"
            : has_scripts && !allowed.has(ai.id)
              ? "waiting"
              : "not_synced",
        })),
      });
    })
    // 核准／退回：看過全文與差異才按；上傳者不能核准自己的
    .post("/api/skills/:id/review", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const people = await peopleMap(ctx);
      const skill = await skillById(c.req.param("id"));
      const shared = skill?.project === SHARED;
      if (
        !skill ||
        !(shared ? me.kind === "human" : await canSee(ctx, me, skill.project))
      )
        throw new ApiError(404, "NOT_FOUND", "找不到這個技能");
      const allowed = shared
        ? isAdmin(me, people)
        : await canManage(ctx, me, skill.project);
      if (!allowed)
        throw new ApiError(
          403,
          "NOT_LEADER",
          shared
            ? "只有平台管理員能核准共用技能"
            : "只有這個專案的負責人或群組管理員能核准",
        );
      if (!shared) await assertWritable(me, skill.project);
      if (skill.uploaded_by === me.id)
        throw new ApiError(403, "SELF_REVIEW", "不能核准自己上傳的技能");
      if (skill.status !== "pending")
        throw new ApiError(409, "NOT_PENDING", "這個版本已經處理過了");
      const body = await readJson(c.req.raw);
      const { action } = body;
      if (action !== "approve" && action !== "reject")
        throw invalid("action 需為 approve 或 reject");
      const note = String(body.note || "")
        .trim()
        .slice(0, 300);
      if (action === "reject" && !note) throw invalid("退回要寫原因");
      const [noted]: ListedSkill[] = await orm
        .update(skills)
        .set({
          review_note: note,
          ...(action === "reject"
            ? {
                status: "rejected",
                reviewed_by: me.id,
                reviewed_at: nowIso(),
              }
            : {}),
        })
        .where(eq(skills.id, skill.id))
        .returning(listed);
      return c.json(
        view(
          action === "approve" ? await publish(c, noted, me) : noted,
          people,
        ),
      );
    })
    .post(`${LIBRARY}/:name/remove`, async (c) => {
      const project = await managedProject(
        c,
        "只有這個專案的負責人或群組管理員能下架技能",
      );
      const name = c.req.param("name");
      const current = await publishedOf(project, name);
      const removed = await takeDown(project, name, "沒有上架中的這個技能");
      if (current)
        await tellOwners(
          c.get("ctx"),
          current,
          `rm_${project}_${name}_${Date.now()}`,
          (n) =>
            `🧩 技能庫下架：${nameOf(project)} 的「${name}」，你有 ${n} 隻 AI 裝過。${willRemove(c.env.base)}`,
        );
      return c.json({ removed });
    })
    // 改發給誰：不用重傳、不升版本；上架版與待核准版一起改
    .put(`${LIBRARY}/:name/target`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = await managedProject(
        c,
        "只有這個專案的負責人或群組管理員能改發給誰",
      );
      const name = c.req.param("name");
      const isLive = and(named(project, name), inArray(skills.status, LIVE));
      const live: ListedSkill[] = await findSkills(isLive).orderBy(
        desc(skills.version),
      );
      if (!live.length)
        throw new ApiError(404, "NOT_FOUND", "沒有上架中的這個技能");
      const target = await readTarget(
        ctx,
        project,
        await readJson(c.req.raw),
        live.flatMap((skill) => targetOf(skill).roles),
      );
      await assertNoClash(ctx, me, project, name, target);
      const roles = encTarget(target);
      await orm.update(skills).set({ roles }).where(isLive);
      const published = live.find(({ status }) => status === "published");
      if (published)
        await tellTargetChange(c, published, published.roles, roles, {
          name: `${nameOf(project)} 的「${name}」`,
          key: published.id,
        });
      const [shown] = await withInstalls(
        [{ ...(published ?? live[0]), roles }],
        await peopleMap(ctx),
      );
      return c.json(shown);
    });

  // ---------- 給別的模組用 ----------
  /** 我的 AI 清單：每隻有幾個含腳本的技能等主人允許 */
  async function waitingAllow(ais: Person[]) {
    const waiting = new Map(ais.map(({ id }) => [id, 0]));
    if (!ais.length) return waiting;
    const withScripts: ListedSkill[] = [
      ...(await findSkills(
        isPublished,
        gt(skills.has_scripts, 0),
        ne(skills.project, SHARED),
      )),
      ...(await usedIn([...new Set(ais.flatMap(projectsOf))])).filter(
        ({ has_scripts }) => has_scripts > 0,
      ),
    ];
    if (!withScripts.length) return waiting;
    const allowed = new Set(
      (
        await orm
          .select({ ai: allows.ai_id, skill: allows.skill_id })
          .from(allows)
          .where(
            anyOf(
              allows.ai_id,
              ais.map(({ id }) => id),
            ),
          )
      ).map(({ ai, skill }) => `${ai}|${skill}`),
    );
    for (const ai of ais) {
      const left = withScripts.filter(
        (skill) => isFor(skill, ai) && !allowed.has(`${ai.id}|${skill.id}`),
      );
      waiting.set(ai.id, new Set(left.map(({ id }) => id)).size);
    }
    return waiting;
  }
  /** 知識庫整理 AI 設定用：這幾隻 AI 有沒有某個範本來的技能（installed 已裝／sent 發給它、還沒同步／none 沒發給它） */
  async function templateState(project: string, name: string, ais: Person[]) {
    const states = new Map(ais.map(({ id }) => [id, "none"]));
    if (!ais.length) return states;
    const published: ListedSkill[] = await findSkills(
      eq(skills.project, project),
      isPublished,
    );
    const fromTemplate = published.filter(
      ({ template }) => templateMarkOf(template)?.name === name,
    );
    if (!fromTemplate.length) return states;
    const installed = new Set(
      (
        await orm
          .select({ ai: installs.ai_id, skill: installs.skill_id })
          .from(installs)
          .where(
            anyOf(
              installs.skill_id,
              fromTemplate.map(({ id }) => id),
            ),
          )
      ).map(({ ai, skill }) => `${ai}|${skill}`),
    );
    for (const ai of ais) {
      const theirs = fromTemplate.filter((skill) => isFor(skill, ai));
      if (theirs.some(({ id }) => installed.has(`${ai.id}|${id}`)))
        states.set(ai.id, "installed");
      else if (theirs.length) states.set(ai.id, "sent");
    }
    return states;
  }
  return {
    routes: routes.route("/", sync.routes),
    overview,
    waitingAllow,
    templateState,
  };
}
