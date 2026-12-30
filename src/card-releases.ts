// 上線版本：標題是版本號的卡可以標成「版本卡」，其他卡排進某一版
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type Viewer,
} from "./api.ts";
import { anyOf, type Orm } from "./db/client.ts";
import { card_log, cards } from "./db/schema.ts";

/** 標題開頭的版本號：v1.2.0、2.0.0-rc.1 */
export const versionTitle =
  /^v?(\d+\.\d+\.\d+(?:-[a-z\d]+(?:[.-][a-z\d]+)*)?)(?:\s|$)/i;
const TYPES = ["工作", "阻塞"];
const DONE = ["已完成", "已封存"];
const CANCELLED = "已取消"; // 舊資料可能有

type Card = typeof cards.$inferSelect;
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  projectsOf(person: Person): string[];
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  /** 所有下層的卡（card-parents.ts） */
  descendants(card: Card): PromiseLike<Card[]>;
  /** cards.js 的卡片共用函式，那一塊搬到 TypeScript 時一起整理 */
  tools: {
    keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
    /** 用卡號找；看不到的當成找不到 */
    load(id: string, me: Person): Promise<Card>;
    requireEdit(me: Person, card: Card): void;
  };
}

const conflict = (message: string) =>
  new ApiError(409, "CARD_RELEASE_CONFLICT", message);

export function cardReleases({
  orm,
  readJson,
  guard,
  nowIso,
  projectsOf,
  assertWritable,
  descendants,
  tools: { keyOf, load, requireEdit },
}: Deps) {
  const ref = (card: Card) => ({
    cardId: keyOf(card),
    title: card.title,
    status: card.status,
  });
  const releasesIn = (project: string | null) =>
    and(eq(cards.project, project ?? ""), eq(cards.is_release, 1));
  async function releaseOf({ release_card_seq: seq, project }: Card) {
    if (!seq) return null;
    const [release] = await orm
      .select()
      .from(cards)
      .where(and(releasesIn(project), eq(cards.seq, seq)));
    return (release as Card | undefined) ?? null;
  }
  /** 版本卡裡有哪些卡；不是版本卡回 null */
  async function contentsOf({ seq, project, is_release }: Card) {
    if (!is_release) return null;
    const parent = alias(cards, "parent");
    const linked = await orm
      .select({ card: cards, parent })
      .from(cards)
      .leftJoin(
        parent,
        and(
          eq(parent.seq, cards.parent_seq),
          eq(parent.project, cards.project),
          eq(parent.is_release, 0),
        ),
      )
      .where(
        and(eq(cards.release_card_seq, seq), eq(cards.project, project ?? "")),
      )
      .orderBy(desc(cards.seq));
    return {
      total: linked.length,
      completed: linked.filter(({ card }) => DONE.includes(card.status)).length,
      cards: linked.map((row) => ({
        ...ref(row.card),
        parent: row.parent ? ref(row.parent) : null,
      })),
    };
  }
  /** 卡片內容裡的上線版本 */
  async function detail(card: Card) {
    const release = await releaseOf(card);
    return {
      isRelease: card.is_release === 1,
      release: release ? ref(release) : null,
      releaseContents: await contentsOf(card),
    };
  }
  /** 換專案、改類型之前 */
  function assertCanMove(card: Card) {
    if (card.is_release || card.release_card_seq)
      throw conflict("請先解除上線版本或版本卡標記，再變更專案或卡片類型");
  }
  async function assertMayEdit(me: Viewer, card: Card) {
    if (!projectsOf(me).includes(card.project ?? ""))
      throw new ApiError(
        403,
        "PROJECT_FORBIDDEN",
        "只有專案成員可以修改上線版本",
      );
    await assertWritable(me, card.project);
    requireEdit(me, card);
  }
  async function save(
    me: Person,
    list: Card[],
    set: Pick<Partial<Card>, "is_release" | "release_card_seq">,
    text: string,
  ) {
    const at = nowIso();
    await orm.insert(card_log).values(
      list.map(({ seq }) => ({
        card_seq: seq,
        at,
        by_id: me.id,
        via: me.kind === "human" ? "網頁" : "API",
        text,
      })),
    );
    await orm
      .update(cards)
      .set({ ...set, updated_at: at, version: sql`${cards.version} + 1` })
      .where(
        anyOf(
          cards.seq,
          list.map(({ seq }) => seq),
        ),
      );
  }
  /** 標成版本卡，或取消；沒有改變回 false */
  async function mark(me: Person, card: Card, value: unknown) {
    if (typeof value !== "boolean") throw invalid("isRelease 要帶布林值");
    if (
      value &&
      (!versionTitle.test(card.title.trim()) || card.release_card_seq)
    )
      throw invalid("版本卡需要版本號作為標題，且不能已歸屬另一張版本卡");
    if ((card.is_release === 1) === value) return false;
    if (!value) {
      const inside = await orm.$count(
        cards,
        eq(cards.release_card_seq, card.seq),
      );
      if (inside) throw conflict("卡片已變更，或版本仍有卡片，請重新讀取");
    }
    await save(
      me,
      [card],
      { is_release: value ? 1 : 0 },
      value ? "標為版本卡" : "取消版本卡標記",
    );
    return true;
  }
  /** 排進某一版；value＝null 是移除。沒有改變回 false */
  async function assign(me: Person, card: Card, value: unknown) {
    if (card.is_release) throw invalid("版本卡不能歸屬另一張版本卡");
    if (value !== null && (typeof value !== "string" || !value.trim()))
      throw invalid("releaseCardId 要帶版本卡卡號或 null");
    const release = value === null ? null : await load(value, me);
    if (
      release &&
      (release.seq === card.seq ||
        release.project !== card.project ||
        !release.is_release ||
        release.status === CANCELLED)
    )
      throw invalid("請選同專案且未取消的版本卡");
    const seq = release?.seq ?? null;
    if (seq === card.release_card_seq) return false;
    await save(
      me,
      [card],
      { release_card_seq: seq },
      release ? `上線版本改為 ${keyOf(release)}` : "移除上線版本",
    );
    return true;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/cards/:id/release-options", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      if (!projectsOf(me).includes(card.project ?? ""))
        throw new ApiError(404, "NOT_FOUND", "找不到卡片");
      const choices = await orm
        .select()
        .from(cards)
        .where(
          and(
            releasesIn(card.project),
            ne(cards.status, CANCELLED),
            ne(cards.seq, card.seq),
          ),
        )
        .orderBy(desc(cards.seq));
      return c.json({ items: choices.map(ref) });
    })
    .put("/api/cards/:id/release", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      const { version, isRelease, releaseCardId } = await readJson(c.req.raw);
      await assertMayEdit(me, card);
      if (!TYPES.includes(card.type))
        throw invalid("只有工作和阻塞卡可設定上線版本");
      if (version !== card.version) throw conflict("卡片剛被修改，請重新讀取");
      const marking = isRelease !== undefined;
      if (marking === (releaseCardId !== undefined))
        throw invalid("一次只可設定版本卡標記或上線版本");
      const changed = marking
        ? await mark(me, card, isRelease)
        : await assign(me, card, releaseCardId);
      return c.json(await detail(changed ? await load(keyOf(card), me) : card));
    })
    // 母卡排進哪一版，所有下層的卡也排進同一版
    .post("/api/cards/:id/release-group", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      const { version } = await readJson(c.req.raw);
      await assertMayEdit(me, card);
      if (card.version !== version || !card.release_card_seq || card.is_release)
        throw conflict("請重新讀取並確認母卡的上線版本");
      const release = await releaseOf(card);
      if (!release || release.status === CANCELLED)
        throw conflict("這個版本已無法選用");
      const list = (await descendants(card)).filter(
        (row) =>
          row.seq !== card.seq &&
          TYPES.includes(row.type) &&
          !row.is_release &&
          row.status !== CANCELLED &&
          row.release_card_seq !== release.seq,
      );
      for (const row of list) requireEdit(me, row);
      if (list.length)
        await save(
          me,
          list,
          { release_card_seq: release.seq },
          `上線版本改為 ${keyOf(release)}`,
        );
      return c.json({ updated: list.length });
    });

  return { routes, detail, assertCanMove };
}
