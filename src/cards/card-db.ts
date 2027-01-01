// 卡片「有沒有動資料庫」的自動判斷：提交改到遷移檔就勾上；子卡有動，母卡（含部署卡）也算有動。
// 伺服器不連 git，只看卡上附的比較與子卡設定
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { card_log, card_sizes, cards } from "../db/schema.ts";

const MIGRATION_FILE = /(^|\/)migrations\/.+\.sql$/;
const MAX_REASON = 300;

type Card = Pick<typeof cards.$inferSelect, "seq" | "project">;
/** 受影響的母卡（呼叫的人要重算流程）和要一起存的語句 */
interface Marked {
  seqs: number[];
  stmts: Statement[];
}

const log = (orm: Orm, seq: number, at: string, by: string, text: string) =>
  asStatement(
    orm
      .insert(card_log)
      .values({ card_seq: seq, at, by_id: by, via: "系統", text }),
  );

/** 第一張標了「有動資料庫」的下層卡。往下整棵樹要遞迴，所以用 sql */
export async function firstDbChild(orm: Orm, { seq, project }: Card) {
  const isBelow = sql`${cards.seq} in (with recursive family(seq) as (
    select seq from cards where parent_seq = ${seq} and project = ${project}
    union select c.seq from cards c join family f on f.seq = c.parent_seq where c.project = ${project}
  ) select seq from family)`;
  const latest = orm
    .select({ touches: card_sizes.touches_db })
    .from(card_sizes)
    .where(eq(card_sizes.card_seq, cards.seq))
    .orderBy(desc(card_sizes.seq))
    .limit(1);
  const [child] = await orm
    .select({ seq: cards.seq, project: cards.project, proj_no: cards.proj_no })
    .from(cards)
    .where(and(isBelow, sql`(${latest}) = 1`))
    .orderBy(asc(cards.seq))
    .limit(1);
  return child as typeof child | undefined;
}

/** 這張卡剛變成「有動資料庫」：往上每張母卡的紀錄寫依據。順序是近的在前，要遞迴，所以用 sql */
export async function dbAncestors(
  orm: Orm,
  { seq, project }: Card,
  key: string | null,
  by: string,
  at: string,
): Promise<Marked> {
  const { rows }: { rows: { seq: number }[] } = await orm.execute(
    sql`with recursive family(seq) as (
      select parent_seq from cards where seq = ${seq} and project = ${project} and parent_seq is not null
      union
      select c.parent_seq from cards c join family f on f.seq = c.seq where c.parent_seq is not null and c.project = ${project}
    ) select seq from family`,
  );
  const seqs = rows.map((row) => row.seq);
  const text = `子卡 ${key} 有動資料庫，這張照「有動資料庫」走`;
  return { seqs, stmts: seqs.map((parent) => log(orm, parent, at, by, text)) };
}

/** 差異改到遷移檔，而且還沒標過，就勾上 */
export async function markDbFromFiles(
  orm: Orm,
  card: Card,
  key: string | null,
  files: { name: string }[],
  by: string,
  at: string,
): Promise<Marked> {
  const file = files.find(({ name }) => MIGRATION_FILE.test(name));
  if (!file) return { seqs: [], stmts: [] };
  const [current] = await orm
    .select({ size: card_sizes.size, touches_db: card_sizes.touches_db })
    .from(card_sizes)
    .where(eq(card_sizes.card_seq, card.seq))
    .orderBy(desc(card_sizes.seq))
    .limit(1);
  if (current?.touches_db) return { seqs: [], stmts: [] };
  const reason = `提交改到遷移檔 ${file.name}`.slice(0, MAX_REASON);
  const above = await dbAncestors(orm, card, key, by, at);
  const size = orm.insert(card_sizes).values({
    card_seq: card.seq,
    size: current?.size || "major",
    touches_db: 1,
    reason,
    by_id: by,
    at,
  });
  const text = `自動勾「有動資料庫」：${reason}`;
  return {
    seqs: above.seqs,
    stmts: [
      asStatement(size),
      log(orm, card.seq, at, by, text),
      ...above.stmts,
    ],
  };
}
