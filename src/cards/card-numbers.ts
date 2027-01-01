// 卡號：對外是專案代號加號碼（MAIN-12），資料庫裡是流水號。
// 舊的寫法都還找得到：C-xxx、專案改代號以前的、卡片搬到別的專案以前的
import { and, eq } from "drizzle-orm";
import { anyOf, type Orm } from "../db/client.ts";
import { app_settings, cards } from "../db/schema.ts";
import type { ProjectRows } from "../projects/project-rows.ts";

/** C-101 是第 1 張 */
const OFFSET = 100;
type Numbered = Pick<typeof cards.$inferSelect, "seq" | "project" | "proj_no">;
interface Deps {
  orm: Orm;
  projects: Pick<ProjectRows, "PROJECTS" | "codes" | "load">;
}

export function cardNumbers({ orm, projects }: Deps) {
  /** 專案還沒有代號時是 null */
  function keyOf(card: Omit<Numbered, "seq"> | null | undefined) {
    const code = card && projects.codes().current[card.project];
    return code && card.proj_no ? `${code}-${card.proj_no}` : null;
  }
  /** 給人看的：沒有專案代號才用 C-xxx */
  const shownOf = (card: Numbered) => keyOf(card) || `C-${card.seq + OFFSET}`;

  function projectOf(code: string) {
    const { current, former } = projects.codes();
    const now = Object.keys(current).find((id) => current[id] === code);
    // 封存的專案，只認現在的代號
    return now ?? projects.PROJECTS.find((id) => id === former[code]);
  }
  /** MAIN-12 → 流水號；找不到、不是這種寫法都是 null */
  async function seqByKey(id: string) {
    const parts = /^([A-Za-z]{2,5})-(\d+)$/.exec(String(id || "").trim());
    if (!parts) return null;
    await projects.load();
    const project = projectOf(parts[1].toUpperCase());
    if (!project) return null;
    const number = Number(parts[2]);
    const [card] = await orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(and(eq(cards.project, project), eq(cards.proj_no, number)));
    if (card) return card.seq;
    const [moved] = await orm
      .select({ seq: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, `cardmoved:${project}:${number}`));
    return moved ? Number(moved.seq) : null;
  }
  /** 每一種寫法都收 */
  async function seqOf(id: string) {
    const old = /^C-(\d+)$/i.exec(String(id || "").trim());
    return old ? Number(old[1]) - OFFSET : seqByKey(id);
  }
  /** 原本存的卡號 → 現在的卡號和狀態；找不到的不在裡面 */
  async function infosOf(ids: (string | null | undefined)[]) {
    const seqs = new Map<string, number>();
    for (const id of new Set(ids)) {
      const seq = id ? await seqOf(id) : null;
      if (id && seq !== null && Number.isSafeInteger(seq) && seq >= 1)
        seqs.set(id, seq);
    }
    if (!seqs.size)
      return new Map<string, { status: string; cardId: string }>();
    await projects.load();
    const rows = await orm
      .select()
      .from(cards)
      .where(anyOf(cards.seq, [...new Set(seqs.values())]));
    const bySeq = new Map(rows.map((card) => [card.seq, card]));
    return new Map(
      [...seqs].flatMap(([id, seq]) => {
        const card = bySeq.get(seq);
        return card
          ? [[id, { status: card.status, cardId: shownOf(card) }] as const]
          : [];
      }),
    );
  }
  return { keyOf, shownOf, seqByKey, seqOf, infosOf };
}
export type CardNumbers = ReturnType<typeof cardNumbers>;
