// 外面的系統回報結果：不用登入，網址裡的簽章就是憑證。簽章不對不碰資料庫，也不說哪裡不對
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { ApiError, type ApiEnv, invalid } from "../../api.ts";
import { failureOf } from "../../db/client.ts";
import { cards } from "../../db/schema.ts";
import type { FlowConnectionStore } from "./flow-connection-store.ts";
import { deliveryMask } from "./flow-delivery-mask.ts";
import type { DeliveryStore } from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { readText } from "./flow-payload.ts";
import type { FlowRunRecords, Run } from "./flow-run-records.ts";
import type { FlowRunResults } from "./flow-run-results.ts";
import { keepSoFar } from "../../request-transaction.ts";

export const MAX_REPORT_BYTES = 8192;
const MAX_NOTE = 500;
const LINK = /^https:\/\/[^\s"'<>]{1,500}$/;

const signatureOf = (sign: FlowOutsideDeps["sign"], run: string) =>
  sign(`flow-callback|${run}`);
/** 回報網址的路徑 */
export const callbackPath = async (
  sign: FlowOutsideDeps["sign"],
  run: string,
) => `/api/flow-callback/${run}/${await signatureOf(sign, run)}`;
/** 每個字都比，花的時間不會透露對到第幾個 */
function isSameSignature(expected: string, given: string) {
  let different = 0;
  for (let i = 0; i < expected.length; i++)
    different |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return different === 0;
}
/** 已經結束的：同樣的結果再回報一次算成功，不一樣的不收 */
export function answerFinished({ state }: Run, ok: boolean) {
  if (state !== "ok" && state !== "failed") return null;
  if ((state === "ok") === ok) return { ok: true, repeated: true };
  throw new ApiError(409, "CLOSED", "這一筆已經結案");
}
const notFound = () => new ApiError(404, "NOT_FOUND", "找不到");

export function flowCallbacks({
  orm,
  sign,
  readJson,
  ready,
  cardKey,
  store,
  records,
  results,
  deliveries,
}: Pick<FlowOutsideDeps, "orm" | "sign" | "readJson" | "ready" | "cardKey"> & {
  store: FlowConnectionStore;
  records: FlowRunRecords;
  results: FlowRunResults;
  deliveries: DeliveryStore;
}) {
  async function assertSigned(run: string, signature: string) {
    if (
      !/^run_[A-Za-z0-9_-]{6,64}$/.test(run) ||
      !/^[0-9a-f]{64}$/.test(signature)
    )
      throw notFound();
    if (!isSameSignature(await signatureOf(sign, run), signature))
      throw notFound();
  }
  /** 等外面觸發的：過了期限、已經退回重來的，舊網址作廢 */
  async function assertStillWaiting(run: Run) {
    if ((run.next_at ?? 0) <= Date.now()) {
      await results.finish(run, "failed", "期限到了，外面沒有打進來");
      keepSoFar();
      throw new ApiError(409, "CLOSED", "回報網址已過期");
    }
    await ready();
    const context = await records.contextOf(run);
    if (context && (await records.isCurrent(context, run))) return;
    await results.finish(run, "failed", "這一步已經重來，舊的網址不算");
    keepSoFar();
    throw new ApiError(409, "CLOSED", "這一筆已經結案");
  }
  /** 紀錄寫不進去不影響回報 */
  async function keepRecord(run: Run, ok: boolean, note: string) {
    const [card] = await orm
      .select()
      .from(cards)
      .where(eq(cards.seq, run.card_seq));
    const { conns } = await store.read(run.project);
    const connection =
      run.kind === "api" ? conns.find(({ id }) => id === run.ref) : null;
    const delivery = {
      id: `in_${run.id}`,
      project: run.project,
      conn_id: connection?.id,
      conn_name: connection?.name,
      kind: "inbound",
      event: "callback",
      card_seq: run.card_seq,
      card_key: card && cardKey(card),
      state: ok ? "ok" : "failed",
      tries: 1,
      created_at: Date.now(),
    };
    await deliveries
      .record(delivery, {
        ok,
        request: { body: { ok, note } },
        ...(ok ? {} : { error: note || "對方回報失敗" }),
      })
      .catch((error: unknown) =>
        console.error("flow callback history failed:", failureOf(error)),
      );
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/flow-callback/:runId/:sig",
    async (c) => {
      const id = c.req.param("runId");
      const signature = c.req.param("sig");
      await assertSigned(id, signature);
      const body = await readJson(c.req.raw, MAX_REPORT_BYTES);
      const { ok, retryable, note: given, link: address } = body ?? {};
      if (
        typeof ok !== "boolean" ||
        (retryable !== undefined && typeof retryable !== "boolean")
      )
        throw invalid("ok、retryable 需為 true／false");
      const run = await records.findRun(id);
      if (!run || !["api", "trigger"].includes(run.kind)) throw notFound();
      const finished = answerFinished(run, ok);
      if (finished) return c.json(finished);
      if (!["sending", "waiting"].includes(run.state))
        throw new ApiError(409, "NOT_WAITING", "現在沒有在等回報");
      if (run.kind === "trigger") await assertStillWaiting(run);
      // 對方可能把整個網址寫回來：簽章不留
      const note = deliveryMask([signature]).text(readText(given, MAX_NOTE));
      const text = (address || "") as string;
      const link = LINK.test(text) && !text.includes(signature) ? text : null;
      const isFinished = ok
        ? await results.finish(run, "ok", note, { link })
        : await results.fail(run, note || "對方回報失敗", retryable === false);
      if (isFinished) await keepRecord(run, ok, note);
      return c.json({ ok: true });
    },
  );
  return { routes };
}
