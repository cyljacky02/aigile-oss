// 看板上搬卡片：換到同狀態的另一欄、欄內上下排
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type Viewer,
} from "../api.ts";
import type { createCardOrder } from "./card-order.ts";
import { conflict, notFound, type CardStore } from "./card-store.ts";
import type { CardTools } from "./card-tools.ts";
import { CLOSED, NOTE, type CardViews } from "./card-view.ts";
import type { projectBoard } from "./project-board.ts";

interface Deps {
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  projectsOf(person: Person): string[];
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  store: Pick<CardStore, "load">;
  views: Pick<CardViews, "keyOf" | "readColumns">;
  tools: Pick<CardTools, "requireEdit" | "noteReadOnly">;
  board: Pick<ReturnType<typeof projectBoard>, "move">;
  order: ReturnType<typeof createCardOrder>;
}

export function cardBoard({
  readJson,
  guard,
  projectsOf,
  assertWritable,
  store,
  views,
  tools,
  board,
  order,
}: Deps) {
  async function loadMine(id: string, me: Viewer) {
    const card = await store.load(id, me);
    if (!projectsOf(me).includes(card.project ?? "")) throw notFound();
    return card;
  }
  const routes = new Hono<ApiEnv>()
    .put("/api/cards/:id/board-status", async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await loadMine(c.req.param("id"), me);
      tools.requireEdit(me, card);
      if (card.type === NOTE && me.kind !== "human") throw tools.noteReadOnly();
      const id = Number((await readJson(c.req.raw)).statusId);
      if (!Number.isSafeInteger(id) || id < 1)
        throw invalid("statusId 必須是看板欄位 ID");
      return c.json({
        cardId: views.keyOf(card),
        project: card.project,
        status: card.status,
        ...(await board.move(card, id)),
        version: card.version + 1,
      });
    })
    // before／after 擇一：放在那張卡旁邊；都不給就放最上面
    .put("/api/cards/:id/board-order", async (c) => {
      await guard(c);
      const me = c.get("me");
      if (me.kind !== "human")
        throw new ApiError(403, "HUMAN_ONLY", "卡片順序由人決定，AI 只能讀。");
      const card = await loadMine(c.req.param("id"), me);
      await assertWritable(me, card.project);
      const { before, after } = await readJson(c.req.raw);
      if (before && after) throw invalid("before 和 after 只能給一個");
      const beside = before || after;
      const anchor = beside ? await store.load(String(beside), me) : null;
      if (
        anchor &&
        (anchor.seq === card.seq || anchor.project !== card.project)
      )
        throw invalid("要放在同專案的另一張卡旁邊");
      const { columnOf } = await views.readColumns([card]);
      if (CLOSED.includes(columnOf(card)))
        throw new ApiError(
          409,
          "CARD_CLOSED",
          "已完成、已封存的卡照時間排，不能手動調整順序。",
        );
      if (anchor?.status === "已封存")
        throw conflict("旁邊那張卡剛被封存，請再排一次。");
      return c.json({
        cardId: views.keyOf(card),
        project: card.project,
        ...(await order.place(card, anchor, !!before)),
      });
    });
  return { routes };
}
