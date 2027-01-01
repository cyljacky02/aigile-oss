// 卡片的讀取、存檔、新增、紀錄。誰能看、版本、專案卡號都在這裡管
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { ApiError, type Db, type Person, type Statement } from "../api.ts";
import * as cardState from "./card-state.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  app_settings,
  card_attachments,
  card_log,
  cards,
  docs,
  projects,
} from "../db/schema.ts";

type Card = typeof cards.$inferSelect;
export type NewCard = typeof cards.$inferInsert;
/** 新卡的流程；manual：人選了不走流程 */
export interface FlowLock {
  manual: boolean;
  statement: Statement;
}
const NOTE_LOG = "紀錄"; // card_log.via：卡上的人類紀錄
/** 在專案裡拿下一個號。移走的卡用過的號不回收：pnomax:<專案> 記著用過的最大號 */
const takeNumber = (orm: Orm, uid: string) =>
  orm
    .update(cards)
    .set({
      proj_no: sql`greatest(
        (select max(c.proj_no) from cards c where c.project = ${cards.project}),
        (select cast(value as bigint) from app_settings where key = 'pnomax:' || ${cards.project}),
        0) + 1`,
    })
    .where(and(eq(cards.uid, uid), isNull(cards.proj_no)));

export const notFound = () => new ApiError(404, "NOT_FOUND", "找不到這張卡片");
export const conflict = (
  message = "這張卡片剛被別人修改過，請重新讀取後再試。",
) => new ApiError(409, "CONFLICT", message);
export const viaOf = (me: Pick<Person, "kind">) =>
  me.kind === "human" ? "網頁" : "API";

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  workspaceOf(person: Person): string;
  /** 看得到的私人專案 */
  accessList(me: Person): string[];
  isolatedFrom(me: Person): boolean;
  projectsOf(person: Person): string[];
  cardSeqByKey(key: string): Promise<number | null>;
  createFlowLock(
    project: string,
    type: string,
    chosen: unknown,
    me: Person,
    uid: string,
    at: string,
  ): Promise<FlowLock | null>;
}

export function cardStore({
  orm,
  db,
  nowIso,
  workspaceOf,
  accessList,
  isolatedFrom,
  projectsOf,
  cardSeqByKey,
  createFlowLock,
}: Deps) {
  // ---------- 讀 ----------
  /** 專案沒刪；有給 me 就還要在同一個工作區、看得到（私人專案） */
  const isReadable = (me?: Person) =>
    notExists(
      orm
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.id, cards.project),
            or(
              isNotNull(projects.deleted_at),
              ...(me
                ? [
                    ne(projects.workspace_id, workspaceOf(me)),
                    and(
                      eq(projects.visibility, "private"),
                      sql`${projects.id} <> all(${sql.param(accessList(me))})`,
                    ),
                  ]
                : []),
            ),
          ),
        ),
    );
  /** 卡號（MAIN-12、舊的 C-xxx）→ 流水號；不是卡號是 null */
  async function seqOf(id: string) {
    const old = /^\s*C-(\d+)\s*$/i.exec(id);
    const seq = old ? Number(old[1]) - 100 : await cardSeqByKey(id);
    return seq !== null && Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }
  async function find(seq: number | null, me?: Person): Promise<Card> {
    const [card] =
      seq === null
        ? []
        : await orm
            .select()
            .from(cards)
            .where(and(eq(cards.seq, seq), isReadable(me)));
    if (!card) throw notFound();
    if (me && isolatedFrom(me) && !projectsOf(me).includes(card.project ?? ""))
      throw new ApiError(
        403,
        "CARD_FORBIDDEN",
        "這張卡屬於其他專案，你沒有權限查看。", // 不寫專案名
      );
    return card;
  }
  /** 用卡號找；有給 me 的話，看不到的當成找不到 */
  const load = async (id: string, me?: Person) => find(await seqOf(id), me);
  /** 重新讀一次：動作做完之後的樣子 */
  const reload = ({ seq }: Pick<Card, "seq">) => find(seq);

  // ---------- 寫 ----------
  async function log(
    { seq }: Pick<Card, "seq">,
    me: Person,
    texts: string[],
    at = nowIso(),
  ) {
    if (!texts.length) return;
    await orm.insert(card_log).values(
      texts.map((text) => ({
        card_seq: seq,
        at,
        by_id: me.id,
        via: viaOf(me),
        text,
      })),
    );
  }
  /** 版本相符才存，並寫紀錄；同時有人改過就丟錯 */
  async function save(
    card: Card,
    sets: Partial<Card>,
    logs: string[],
    me: Person,
    at: string,
  ) {
    const [changed] = await db.batch([cardState.edit(orm, card, sets, at)]);
    if (!changed) throw conflict();
    await log(card, me, logs, at);
  }
  /** 刪掉卡上的人類紀錄和它們的附件 */
  async function dropNotes({ seq }: Card, me: Person, at: string) {
    const removed = await orm
      .delete(card_attachments)
      .where(
        and(
          eq(card_attachments.card_seq, seq),
          isNotNull(card_attachments.note_id),
        ),
      )
      .returning({ docId: card_attachments.doc_id });
    if (removed.length)
      await orm
        .update(docs)
        .set({ deleted_at: at, deleted_by: me.id })
        .where(
          and(
            sql`${docs.deleted_at} is null`,
            inArray(
              docs.id,
              removed.map(({ docId }) => docId),
            ),
          ),
        );
    await orm
      .delete(card_log)
      .where(and(eq(card_log.card_seq, seq), eq(card_log.via, NOTE_LOG)));
  }
  /** 換專案之後：拿新號；舊號留作別名（舊訊息照樣查得到），而且不回收 */
  async function renumber(before: Card) {
    const { seq, uid, project, proj_no } = before;
    if (proj_no) {
      const { value } = app_settings;
      await orm
        .insert(app_settings)
        .values({ key: `cardmoved:${project}:${proj_no}`, value: `${seq}` })
        .onConflictDoUpdate({
          target: app_settings.key,
          set: { value: sql`excluded.value` },
        });
      await orm
        .insert(app_settings)
        .values({ key: `pnomax:${project}`, value: `${proj_no}` })
        .onConflictDoUpdate({
          target: app_settings.key,
          set: {
            value: sql`greatest(excluded.value::bigint, ${value}::bigint)::text`,
          },
        });
    }
    await takeNumber(orm, uid);
  }
  /** 新增卡片、給專案卡號、套流程。silent：流程自己會通知 */
  async function add(row: NewCard & { uid: string }, flow: FlowLock | null) {
    await db.batch([
      cardState.insert(orm, row),
      asStatement(takeNumber(orm, row.uid)),
      ...(flow ? [flow.statement] : []),
    ]);
    const [card] = await orm.select().from(cards).where(eq(cards.uid, row.uid));
    return { card, silent: !!flow?.manual };
  }
  /** 新增卡片，流程用專案的預設 */
  const addCard = async (
    row: NewCard & { uid: string; project: string; type: string },
    me: Person,
  ) =>
    add(
      row,
      await createFlowLock(
        row.project,
        row.type,
        undefined,
        me,
        row.uid,
        row.created_at ?? nowIso(),
      ),
    );

  return {
    isReadable,
    load,
    reload,
    log,
    save,
    dropNotes,
    renumber,
    add,
    addCard,
  };
}
export type CardStore = ReturnType<typeof cardStore>;
