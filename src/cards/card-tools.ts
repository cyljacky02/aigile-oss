// 卡片各部分共用的函式，由 cards.ts 組好傳進去
import type { ApiError, People, Person, RequestScope } from "../api.ts";
import type { TextField } from "./card-fields.ts";
import type { cards, files } from "../db/schema.ts";

type Card = typeof cards.$inferSelect;
type StoredFile = typeof files.$inferSelect;
/** 背景工作沒有請求，傳空的 */
type Scope = Partial<RequestScope>;

export interface CardTools {
  /** 對外的卡號：專案卡號，沒有才用 C-xxx */
  keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  /** 去掉標題開頭的 [專案] */
  plainTitle(title: string): string;
  view(card: Card, people: People): object;
  personRef(people: People, id: string | null | undefined): object | null;
  /** 誰在什麼時候做的 */
  markOf(people: People, by: string, at: string): object | null;
  /** 用卡號找；有給 me 的話，看不到的當成找不到 */
  load(id: string, me?: Person): Promise<Card>;
  /** 讀一個文字欄位並檢查長度；沒帶是 undefined */
  readText(
    body: Record<string, unknown>,
    field: TextField,
    options?: { required?: boolean },
  ): string | undefined;
  readType(value: unknown): string;
  readStatus(value: unknown): string;
  /** 有效的成員 id；沒填是 null */
  readPerson(people: People, id: unknown, label: string): string | null;
  /** 要附的檔案（先上傳好的 fileIds）；沒帶是 null */
  readFiles(
    me: Person,
    body: Record<string, unknown>,
  ): Promise<StoredFile[] | null>;
  /** 附了檔案的訊息內文 */
  withFiles(text: string, files: StoredFile[]): string;
  canEdit(me: Person, card: Card): boolean;
  requireEdit(me: Person, card: Card): void;
  /** 人類紀錄的負責人、等誰只能是人類 */
  humansOnly(people: People, ids: (string | null)[]): void;
  noteReadOnly(): ApiError;
  /** 狀態由流程算的卡 */
  isFlowManaged(card: Card): Promise<boolean>;
  /** 流程管狀態的卡不能手動改 */
  assertManualStatus(card: Card, to: string): Promise<void>;
  statusChange(
    card: Card,
    to: string,
    me: Person,
    at: string,
  ): { sets: Partial<Card>; logs: string[] };
  /** 版本相符才存，並寫紀錄 */
  save(
    card: Card,
    sets: Partial<Card>,
    logs: string[],
    me: Person,
    at: string,
  ): Promise<void>;
  /** 新增卡片、給專案卡號、套流程。silent：流程自己會通知 */
  addCard(
    row: Partial<Card>,
    me: Person,
  ): Promise<{ card: Card; silent: boolean }>;
  /** 在群組發一則 [通知]；失敗不影響動作本身 */
  notify(
    ctx: Scope,
    me: Person,
    card: Card,
    ids: (string | null | undefined)[],
    summary: string,
    key: string,
    files?: StoredFile[] | null,
  ): Promise<void>;
  /** 結案或重開之後的連動：通知等它的卡、子卡 */
  afterStatus(
    ctx: Scope,
    me: Person,
    card: Card,
    before: string,
    after: string,
  ): Promise<unknown>;
  /** 現在誰正在做；沒有人認領是空的 */
  claimOf(seq: number): Promise<{ by: string; at: string } | null | undefined>;
}
/** core.ts 的 createMessage；卡片動作用到的部分 */
export type CreateMessage = (
  ctx: Scope,
  me: Person,
  message: {
    text: string;
    requestId: string;
    recipientIds: string[];
    replyFrom?: string[];
    replyToMessageId?: string;
    project?: string | null;
  },
  options?: { fileIds: string[] | null },
) => Promise<{ message: { messageId: string } }>;
