// 決策卡：只有指定的決策者（人類）能決定；要求補充會把球丟回提案人；決策者和提案人可以暫緩、恢復
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { CardTools } from "./card-tools.ts";
import type { Orm } from "../db/client.ts";
import { cards } from "../db/schema.ts";

/** 決定時固定可用，不能當選項的名稱 */
export const BUILTIN_RESULTS = ["不同意", "要求補充"];
const MAX_NOTE = 500;
const MAX_BLOCKER = 300;
/** 暫緩沒有自己的狀態：沿用「受阻」，阻塞原因用這個開頭 */
const DEFERRED = "暫緩（";

type Card = typeof cards.$inferSelect;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  invalidatePeople(): void;
  tools: Pick<
    CardTools,
    "load" | "view" | "save" | "notify" | "afterStatus" | "readFiles"
  >;
}

export function optionsOf({ options }: Pick<Card, "options">): string[] {
  try {
    return JSON.parse(options || "[]");
  } catch {
    return [];
  }
}
export const isDeferred = (card: Card) =>
  card.type === "決策" &&
  card.status === "受阻" &&
  !card.decision_result &&
  card.blocker.startsWith(DEFERRED);
const proposerOf = (card: Card) => card.proposer_id || card.created_by;
function assertVersion(card: Card, version: unknown) {
  if (version !== undefined && Number(version) !== card.version)
    throw new ApiError(
      409,
      "CONFLICT",
      "這張卡片剛被別人修改過，請重新讀取後再試。",
    );
}
function assertParty(me: Person, card: Card) {
  if (card.type !== "決策") throw invalid("只有決策卡片能暫緩或恢復");
  if (![card.decider_id, card.proposer_id, card.created_by].includes(me.id))
    throw new ApiError(
      403,
      "NOT_PARTY",
      "只有這張決策卡的決策者或提案人能暫緩或恢復。",
    );
}

export function cardDecisions({
  orm,
  readJson,
  guard,
  nowIso,
  peopleMap,
  invalidatePeople,
  tools: { load, view, save, notify, afterStatus, readFiles },
}: Deps) {
  async function saved(c: Context<ApiEnv>, { seq }: Card, people: People) {
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return c.json(view(card, people));
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/cards/:id/decide", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readJson(c.req.raw);
      const card = await load(c.req.param("id"));
      if (card.type !== "決策") throw invalid("這不是決策卡片");
      if (card.decision_result)
        throw new ApiError(409, "DECIDED", "這張決策卡片已經決定了。");
      if (card.status !== "待確認")
        throw new ApiError(
          409,
          "NOT_PENDING",
          "決策卡片要在「待確認」才能決定。",
        );
      if (me.kind !== "human" || me.id !== card.decider_id)
        throw new ApiError(
          403,
          "NOT_DECIDER",
          "只有這張卡片指定的決策者能做決定。",
        );
      assertVersion(card, body.version);
      const result = String(body.result ?? "").trim();
      const options = optionsOf(card);
      const allowed = [
        ...(options.length ? options : ["同意"]),
        ...BUILTIN_RESULTS,
      ];
      if (!allowed.includes(result))
        throw invalid(`result 需為：${allowed.join("、")}`);
      const note = String(body.note ?? "").trim();
      if (note.length > MAX_NOTE) throw invalid(`說明上限 ${MAX_NOTE} 字`);
      if (result === "不同意" && !note) throw invalid("不同意請寫原因");
      if (result === "要求補充" && !note) throw invalid("要求補充請寫要補什麼");
      const files = await readFiles(me, body); // 附圖跟著通知發出；先驗過再改卡片
      const people = await peopleMap(ctx);
      const at = nowIso();
      if (result === "要求補充") {
        const proposer = people.get(card.proposer_id ?? "");
        const back =
          proposer?.status === "active" ? proposer.id : card.created_by;
        await save(
          card,
          { wait_for_id: back },
          [`要求補充：${note}`, `等誰改為 ${people.get(back)?.name}`],
          me,
          at,
        );
        invalidatePeople();
        await notify(
          ctx,
          me,
          card,
          [back],
          `要求補充：${note}`,
          "decide",
          files,
        );
        return saved(c, card, people);
      }
      await save(
        card,
        {
          status: "已完成",
          wait_for_id: null,
          decision_result: result,
          decision_by: me.id,
          decision_at: at,
          decision_note: note,
          done_by: me.id,
          done_at: at,
        },
        [`決定：${result}${note ? `（${note}）` : ""}`, "狀態 待確認 → 已完成"],
        me,
        at,
      );
      invalidatePeople();
      await notify(
        ctx,
        me,
        card,
        [proposerOf(card)],
        `決定「${result}」${note ? "：" + note : ""}`,
        "decide",
        files,
      );
      await afterStatus(ctx, me, card, card.status, "已完成");
      return saved(c, card, people);
    })
    // 暫緩的決策卡離開待處理清單，恢復後回到「待確認」
    .post("/api/cards/:id/defer", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const body = await readJson(c.req.raw);
      const card = await load(c.req.param("id"));
      assertParty(me, card);
      if (card.decision_result)
        throw new ApiError(
          409,
          "DECIDED",
          "這張決策卡片已經決定了，不能暫緩。",
        );
      if (card.status !== "待確認")
        throw new ApiError(
          409,
          "NOT_PENDING",
          "決策卡片要在「待確認」才能暫緩。",
        );
      assertVersion(card, body.version);
      const people = await peopleMap(ctx);
      const reason = String(body.reason ?? "").trim();
      const blocker = `${DEFERRED}${people.get(me.id)?.name || me.name}）${reason ? "：" + reason : ""}`;
      if (blocker.length > MAX_BLOCKER)
        throw invalid(`暫緩原因太長（整句上限 ${MAX_BLOCKER} 字）`);
      const files = await readFiles(me, body);
      await save(
        card,
        { status: "受阻", blocker, wait_for_id: card.decider_id },
        ["狀態 待確認 → 受阻", blocker],
        me,
        nowIso(),
      );
      invalidatePeople();
      await notify(
        ctx,
        me,
        card,
        [proposerOf(card), card.decider_id],
        blocker,
        "defer",
        files,
      );
      return saved(c, card, people);
    })
    .post("/api/cards/:id/resume", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const card = await load(c.req.param("id"));
      assertParty(me, card);
      if (!isDeferred(card))
        throw new ApiError(
          409,
          "NOT_DEFERRED",
          "這張決策卡片目前不是暫緩狀態。",
        );
      await save(
        card,
        { status: "待確認", blocker: "", wait_for_id: card.decider_id },
        ["狀態 受阻 → 待確認", "恢復（結束暫緩）"],
        me,
        nowIso(),
      );
      invalidatePeople();
      await notify(
        ctx,
        me,
        card,
        [proposerOf(card), card.decider_id],
        "已恢復，回到待確認",
        "resume",
      );
      return saved(c, card, await peopleMap(ctx));
    });

  return { routes };
}
