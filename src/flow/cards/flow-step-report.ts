// 交這一步要交的東西：版本、測試、連結、圖片……程式比較由腳本上傳，不能在這裡交
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Statement,
  type Viewer,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { anyOf, asStatement, type Orm } from "../../db/client.ts";
import { docs } from "../../db/schema.ts";
import { addEvent, addLog, personLog } from "./flow-card-writes.ts";
import type { CheckState } from "../flow-condition-types.ts";
import { notReadyText } from "../state/flow-guide.ts";
import { isSha, resetsOf } from "../state/flow-progress.ts";
import {
  countReportImages,
  isReportImage,
  MAX_REPORT_DOCS,
} from "../state/flow-report-images.ts";
import { skillUse, skillUseWrites } from "../flow-skills.ts";
import {
  conditionOf,
  readText,
  type FlowStepOpen,
  type OpenStep,
} from "./flow-step-open.ts";

const MAX_ITEMS = 20;
const DOC_ID = /^doc_[A-Za-z0-9_-]{1,64}$/;

interface Doc {
  docId: string;
  name: string;
  ext: string;
}
interface Handed {
  ref: string;
  key: string;
  label?: string;
  value: string;
  docs?: Doc[];
}
interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  open: Pick<FlowStepOpen, "start" | "openStep">;
  after(card: Card, ctx: object, me: Viewer): Promise<object>;
  /** 專案文件要在同一個專案、看得到 */
  assertQuotable(me: Viewer, ids: string[], project: string): Promise<unknown>;
}
type Input = Record<string, unknown> | null | undefined;

export function flowStepReport({
  orm,
  db,
  nowIso,
  open: { start, openStep },
  after,
  assertQuotable,
}: Deps) {
  /** 每一項可以附專案文件，下一步在卡片上直接看得到縮圖 */
  async function readDocs(me: Viewer, card: Card, items: Input[]) {
    const given = items.flatMap((item): unknown[] => {
      const ids = item?.docIds;
      if (ids === undefined) return [];
      return Array.isArray(ids) ? ids : [null];
    });
    const isDocId = (id: unknown): id is string =>
      typeof id === "string" && DOC_ID.test(id);
    const ids = [...new Set(given)];
    if (!ids.every(isDocId))
      throw invalid("docIds 要是專案文件區的 docId 陣列（doc_ 開頭）");
    if (ids.length > MAX_REPORT_DOCS) throw invalid("附的文件全部最多 4 個");
    if (!ids.length) return new Map<string, Doc>();
    await assertQuotable(me, ids, card.project);
    const rows = await orm
      .select({ docId: docs.id, name: docs.name, ext: docs.ext })
      .from(docs)
      .where(anyOf(docs.id, ids));
    return new Map(rows.map((doc) => [doc.docId, doc]));
  }
  function readItem(
    input: Input,
    { items }: CheckState,
    found: Map<string, Doc>,
  ): Handed {
    const item = items.findLast(({ ref }) => ref === input?.key);
    if (!input || !item)
      throw invalid(
        `key 要是這個條件的項目：${items.map(({ ref }) => ref).join("、")}`,
      );
    const { ref, key, label, minImages: need = 1 } = item;
    if (key === "diff")
      throw invalid(
        "diff（程式比較）不用回報：在程式庫跑審查腳本 --upload-only，帶 cardId，版本要跟交的 SHA 一樣",
      );
    const text = readText(input.value);
    const ids = Array.isArray(input.docIds) ? (input.docIds as string[]) : [];
    const attached = [...new Set(ids)].flatMap((id) => found.get(id) ?? []);
    if (attached.length && key === "sha") throw invalid("sha 不能附文件");
    if (key === "image") {
      const missing = Math.max(0, need - countReportImages(attached));
      if (missing || !attached.every(isReportImage))
        throw invalid(
          `圖片／截圖至少要 ${need} 張，目前還缺 ${missing} 張。只收本專案的 PNG 或 JPG；請先用 aigile_doc_upload 上傳，再帶 docIds，移除其他格式的文件。`,
        );
    }
    if (!text && !attached.length)
      throw invalid("value 要是 1～500 字（或帶 docIds 附文件）");
    const value = key === "sha" ? text.toLowerCase() : text;
    if (key === "sha" && !isSha(value))
      throw invalid("sha 要是 40 碼的 commit SHA");
    return {
      ref,
      key,
      ...(key === "written" ? { label } : {}),
      value,
      ...(attached.length ? { docs: attached } : {}),
    };
  }

  /** 用了哪些技能，跟交的東西一起存 */
  async function receiptOf(
    me: Viewer,
    card: Card,
    { step, loaded: { v2 } }: OpenStep,
    at: string,
    skills: unknown,
  ): Promise<Statement[]> {
    const used = await skillUse(orm, card.project, step.skills, me, skills);
    const since = resetsOf(v2.events).seq.get(step.id) || 0;
    return skillUseWrites(orm, card, step, me, at, used, v2.events, since);
  }
  async function save(
    me: Viewer,
    card: Card,
    opened: OpenStep,
    conditionId: string,
    items: Handed[],
    summary: string,
    skills: unknown,
  ) {
    const { step } = opened;
    const at = nowIso();
    await db.batch([
      ...items.map((value) =>
        asStatement(
          addEvent(orm, card.seq, {
            stepId: step.id,
            conditionId,
            ev: "report",
            value,
            by: me.id,
            at,
          }),
        ),
      ),
      ...(await receiptOf(me, card, opened, at, skills)),
    ]);
    const text = `流程「${step.name}」回報 ${summary}`;
    await addLog(orm, personLog(card.seq, nowIso(), me, text));
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/cards/:id/steps/:stepId/report",
    async (c) => {
      const { me, ctx, card, body } = await start(c);
      const opened = await openStep(ctx, me, card, c.req.param("stepId"));
      const { step, current, steps } = opened;
      const { status, phase } = current;
      const isPending = status === "pending";
      const notYet = () =>
        new ApiError(409, "STEP_NOT_READY", notReadyText(steps, step.id));
      const forbidden = (message: string) =>
        new ApiError(403, "FORBIDDEN", message);
      const condition = conditionOf(current, body.conditionId);

      // 沒有「要交 版本」的保護步驟，版本直接交在平台保護上
      if (condition?.type === "protect") {
        if (!condition.canReportSha)
          throw isPending
            ? notYet()
            : forbidden(
                "現在不能在這裡交版本：只有做這一步的人能交，而且要在同意和標完成之前；步驟有「要交 版本」的交在那個條件",
              );
        const given = body.items;
        const [item] =
          Array.isArray(given) && given.length === 1
            ? (given as Input[])
            : [null];
        const value = String(item?.value || "")
          .trim()
          .toLowerCase();
        if (item?.key !== "sha" || !isSha(value))
          throw invalid(
            '平台保護只收一筆版本：items [{ key: "sha", value: 40 碼的 commit SHA }]',
          );
        const handed = { ref: "sha", key: "sha", value };
        const summary = `sha ${value.slice(0, 7)}`;
        await save(me, card, opened, "sys", [handed], summary, body.skills);
        return c.json(await after(card, ctx, me));
      }
      if (condition?.type !== "check")
        throw invalid(
          "conditionId 要是這一步「做完要過」裡的交出檢查（type: check）",
        );
      if (!condition.canReport) {
        if (isPending) throw notYet();
        const isOver = phase === "done" || phase === "pass";
        throw new ApiError(
          isOver ? 409 : 403,
          isOver ? "STEP_CLOSED" : "FORBIDDEN",
          isOver
            ? "這一步已標完成，要改先退回"
            : "只有卡片負責人、這一步的負責人或專案負責人能回報",
        );
      }
      const { items } = body;
      if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS)
        throw invalid("items 要是 1～20 筆 { key, value }");
      const given = items as Input[];
      const found = await readDocs(me, card, given);
      const handed = given.map((item) => readItem(item, condition, found));
      const summary = handed
        .map(({ ref, key, value, docs: attached }) => {
          const sha = key === "sha" ? ` ${value.slice(0, 7)}` : "";
          const count = attached ? `（附 ${attached.length} 個文件）` : "";
          return ref + sha + count;
        })
        .join("、");
      await save(me, card, opened, condition.id, handed, summary, body.skills);
      return c.json(await after(card, ctx, me));
    },
  );
  return { routes };
}
