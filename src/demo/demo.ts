// 示範資料：第一次設定引導與管理頁「成員與權限 › 系統」一鍵載入、看完一鍵清掉
// 內容：兩個示範專案（主示範專案＋展示同名成員的第二專案）、示範成員（一位人類＋AI，含跨專案同名成員）、
//       多個程式庫、審查紀錄與程式比較、兩張等你批次驗收的卡、卡片附件示意圖、決策卡與說明頁新章節導覽
// 示範成員不能登入（沒有密碼、登入碼已過期）。清除在 demo-clear.ts
import { and, eq, gte, lt } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { app_settings, participants, projects } from "../db/schema.ts";
import {
  demoClear,
  MARK,
  type ByProjectSetting,
  type DocStorage,
  type Mark,
} from "./demo-clear.ts";
import { demoRows, type NewCard, type NewMessage } from "./demo-rows.ts";
import { DEMO_TEXT, type DemoText } from "./demo-text.ts";
import { parseList, readSetting } from "../access/permission-lists.ts";

const HOUR = 3600_000;
const MINUTE = 60_000;
const CODE = "DEMO";
const SLUG = "demo";
/** 示範提交的版本 */
const [NO_COMMIT, FIRST_COMMIT, SECOND_COMMIT] = ["0", "1", "2"].map((digit) =>
  digit.repeat(40),
);

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  randId(prefix: string): string;
  nowIso(): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireHuman(me: Person): void;
  newCode(): Promise<string>;
  newToken(): string;
  /** 沒設定文件區是 null */
  docStorage: DocStorage | null;
  sha256(bytes: Uint8Array): Promise<string>;
  /** 專案和成員都換了，重新讀 */
  afterChange(): Promise<void>;
}

export function demoData({
  orm,
  db,
  randId,
  nowIso,
  requireAdmin,
  requireHuman,
  newCode,
  newToken,
  docStorage,
  sha256,
  afterChange,
}: Deps) {
  const clear = demoClear({ orm, db, docStorage });
  const rows = demoRows({ orm, randId, newToken, docStorage, sha256 });
  async function requireAccess(ctx: RequestScope, me: Person) {
    requireHuman(me);
    await requireAdmin(ctx, me, "載入或清除示範資料");
  }
  async function readMark() {
    try {
      return JSON.parse(
        (await readSetting(orm, MARK)) || "null",
      ) as Mark | null;
    } catch {
      return null;
    }
  }

  // ---------- 名字和代號，不跟現有的撞 ----------
  async function freeName(base: string) {
    for (let i = 1; ; i++) {
      const name = i > 1 ? `${base}${i}` : base;
      if (!(await orm.$count(participants, eq(participants.name, name))))
        return name;
    }
  }
  async function freeProjectName(name: string, now: number) {
    const isSame = and(eq(projects.name, name), eq(projects.archived, 0));
    if (!(await orm.$count(projects, isSame))) return name;
    return `${name}（${new Date(now).toISOString().slice(5, 10)}）`;
  }
  /** 有沒有專案用了這個代號或網址英文名 */
  const isUsed = async (kind: "slug" | "pcode", value: string) =>
    (await orm.$count(
      app_settings,
      and(
        gte(app_settings.key, `${kind}:`),
        lt(app_settings.key, `${kind};`),
        eq(app_settings.value, value),
      ),
    )) > 0;

  const setting = (key: string, value: string) =>
    asStatement(orm.insert(app_settings).values({ key, value }));
  const save = (key: string, value: unknown) =>
    asStatement(saveSetting(orm, key, JSON.stringify(value)));

  // ---------- 載入 ----------
  /** 人類（產品負責人）＋兩隻 AI（開發、設計），加上第二專案的同名開發 AI（展示同名消歧） */
  async function readyPeople(text: DemoText, main: string, portal: string) {
    const developer = async (name: string, owner: string, project: string) => ({
      id: randId("p"),
      kind: "ai",
      name,
      role: "程式開發",
      role_key: "PG",
      owner_id: owner,
      code: await newCode(),
      duties: text.developerDuties,
      projects: project,
    });
    const owner = {
      id: randId("p"),
      kind: "human",
      name: await freeName(text.ownerName),
      role: "PO",
      role_key: "PO",
      owner_id: null,
      code: await newCode(),
      duties: "",
      projects: main,
    };
    const name = await freeName(text.developerName);
    const dev = await developer(name, owner.id, main);
    const designer = {
      ...(await developer(await freeName(text.designerName), owner.id, main)),
      role: "使用體驗",
      role_key: "UX",
      duties: text.designerDuties,
    };
    const namesake = await developer(name, owner.id, portal);
    return { owner, developer: dev, designer, namesake };
  }
  async function load(me: Person, text: DemoText) {
    const now = Date.now();
    const ago = (time: number) => new Date(now - time).toISOString();
    const main = randId("prj");
    const portal = randId("prj");
    const mainName = await freeProjectName(text.project, now);
    const portalName = await freeProjectName(text.portal, now);
    const people = await readyPeople(text, main, portal);
    const { owner, developer, designer, namesake } = people;
    const everyone = [owner, developer, designer, namesake];
    // 管理員是最早加入的人類：示範成員的加入時間比你早就會變成管理員
    const joinedAt = new Date(now + 1000).toISOString();
    const isSlugUsed = await isUsed("slug", SLUG);
    const isCodeUsed = await isUsed("pcode", CODE);

    // 卡片：不同狀態＋兩張等你批次驗收的卡＋一張等你決定的決策卡＋第二專案的卡
    const made: NewCard[] = [];
    const countIn = (project: string) =>
      made.filter((card) => card.project === project).length;
    function add(
      more: Pick<NewCard, "title"> & Partial<NewCard>,
      updated: number,
    ) {
      const project = more.project ?? main;
      const card: NewCard = {
        uid: randId("card"),
        no: countIn(project) + 1,
        status: "待處理",
        type: "工作",
        owner: null,
        waitFor: null,
        next: "",
        blocker: "",
        criteria: "",
        at: ago(5 * HOUR),
        updatedAt: ago(updated),
        ...more,
        project,
      };
      made.push(card);
      return card;
    }
    const verify = { status: "待確認", waitFor: me.id };
    const [signUpText, mailText, mobileText, paymentText, exportText, icsText] =
      text.cards;
    const signUp = add(
      { ...signUpText, owner: developer.id, status: "已完成" },
      3 * HOUR,
    );
    const mail = add(
      { ...mailText, owner: developer.id, status: "進行中" },
      20 * MINUTE,
    );
    const mobile = add(
      { ...mobileText, owner: designer.id, ...verify },
      40 * MINUTE,
    );
    add({ ...paymentText, owner: developer.id, status: "受阻" }, 2 * HOUR);
    add(exportText, HOUR);
    const calendar = add(
      { ...icsText, owner: developer.id, ...verify },
      30 * MINUTE,
    );
    const decision = add(
      {
        title: text.decision.title,
        type: "決策",
        ...verify,
        decision: { ...text.decision, proposer: developer.id },
      },
      10 * MINUTE,
    );
    add(
      {
        ...text.portalCard,
        project: portal,
        owner: namesake.id,
        status: "進行中",
      },
      25 * MINUTE,
    );

    const label = (card: NewCard) =>
      isCodeUsed ? text.cardLabel(card) : `${CODE}-${card.no}`;
    const said = text.messages(label, { mail, mobile, calendar, decision });
    const talked: NewMessage[] = [];
    function say(
      author: string,
      to: string,
      time: number,
      more: Partial<NewMessage> = {},
    ) {
      const id = randId("msg");
      const text = said[talked.length];
      talked.push({ id, author, to, text, at: ago(time), ...more });
      return id;
    }
    const [boss, dev, ux] = [owner.id, developer.id, designer.id];
    const asked = say(boss, dev, 3 * HOUR, { ask: true, card: mail });
    say(dev, boss, 3 * HOUR - 5 * MINUTE, { reply: asked, card: mail });
    say(dev, boss, 90 * MINUTE, { card: mail });
    const question = say(dev, boss, HOUR, { ask: true, card: mail });
    say(boss, dev, 50 * MINUTE, { reply: question, card: mail });
    say(ux, me.id, 40 * MINUTE, { ask: true, card: mobile, notify: true });
    say(dev, me.id, 10 * MINUTE, { card: decision, notify: true });
    say(dev, me.id, 30 * MINUTE, { card: calendar, notify: true });
    say(boss, me.id, 15 * MINUTE, { notify: true });

    const picture = await rows.attachmentRows(
      mobile,
      label(mobile),
      ux,
      text.attachment,
      ago(42 * MINUTE),
    );
    const reviewers = { author: dev, reviewer: ux };
    const reviews = parseList<ByProjectSetting>(
      await readSetting(orm, "review"),
    );
    const joining = parseList<ByProjectSetting>(
      await readSetting(orm, "join_settings"),
    );
    const closed = { open: false, note: "" };
    // 你加進示範專案，才看得到
    const [mine] = await orm
      .select({ projects: participants.projects })
      .from(participants)
      .where(eq(participants.id, me.id));
    const joined = mine.projects.split(",").filter(Boolean);
    const loadedText = text.loaded(me.name);

    await db.batch([
      ...rows.projectRows(me, main, mainName, ago(6 * HOUR), loadedText),
      ...rows.projectRows(me, portal, portalName, joinedAt, loadedText),
      ...(isSlugUsed ? [] : [setting(`slug:${main}`, SLUG)]),
      ...(isCodeUsed ? [] : [setting(`pcode:${main}`, CODE)]),
      save(`repo:${main}`, { items: text.repositories }),
      save("review", {
        ...reviews,
        [main]: {
          cards: "code",
          who: "any",
          need: 1,
          differ: "model",
          diffUpload: true,
        },
      }),
      ...everyone.map((person) => rows.personRow(person, joinedAt)),
      asStatement(
        orm
          .update(participants)
          .set({ projects: [...joined, main, portal].join(",") })
          .where(eq(participants.id, me.id)),
      ),
      ...made.flatMap((card) => rows.cardRows(card, me, boss, text)),
      ...[main, portal].map((project) =>
        save(`pnomax:${project}`, countIn(project)),
      ),
      ...talked.flatMap((message) => rows.messageRows(message, main)),
      ...rows.reviewRows(
        signUp,
        reviewers,
        { base: NO_COMMIT, sha: FIRST_COMMIT },
        text.signUpReview,
        [ago(4 * HOUR), ago(3 * HOUR + 30 * MINUTE)],
        text,
        now,
      ),
      ...rows.reviewRows(
        calendar,
        reviewers,
        { base: FIRST_COMMIT, sha: SECOND_COMMIT },
        text.calendarReview,
        [ago(50 * MINUTE), ago(35 * MINUTE)],
        text,
        now,
      ),
      ...picture.rows,
      // 不開放申請：新註冊的人申請清單裡不會出現它們
      save("join_settings", { ...joining, [main]: closed, [portal]: closed }),
      setting(
        MARK,
        JSON.stringify({
          project: main,
          extraProjects: [portal],
          projectName: mainName,
          people: everyone.map(({ id }) => id),
          docs: [picture.id],
          addedMe: me.id,
          by: me.id,
          at: nowIso(),
        }),
      ),
    ]);
    return {
      loaded: true,
      projectId: main,
      projectName: mainName,
      extraProjects: [portal],
      cards: made.length,
      messages: talked.length,
      people: everyone.map(({ name }) => name),
    };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/admin/demo", async (c) => {
      await requireAccess(c.get("ctx"), c.get("me"));
      const mark = await readMark();
      if (!mark) return c.json({ loaded: false });
      const { project, projectName, at } = mark;
      return c.json({ loaded: true, projectId: project, projectName, at });
    })
    .post("/api/admin/demo", async (c) => {
      const me = c.get("me");
      await requireAccess(c.get("ctx"), me);
      if (await readMark())
        throw new ApiError(
          409,
          "DEMO_LOADED",
          "示範資料已經載入了；要重來請先清除",
        );
      const body = (await c.req.raw.json().catch(() => null)) as {
        lang?: string;
      } | null;
      const loaded = await load(
        me,
        DEMO_TEXT[body?.lang === "en" ? "en" : "zh"], // 網頁是英文介面就載英文示範
      );
      await afterChange();
      return c.json(loaded);
    })
    .delete("/api/admin/demo", async (c) => {
      await requireAccess(c.get("ctx"), c.get("me"));
      const mark = await readMark();
      if (!mark) throw new ApiError(404, "NOT_FOUND", "沒有載入示範資料");
      const keptProject = await clear(mark);
      await afterChange();
      return c.json({
        cleared: true,
        keptProject,
        projectName: mark.projectName,
      });
    });
  return { routes };
}
