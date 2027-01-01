// 頭像圖片：人直接換自己和自己 AI 的；AI 只能提案，所屬的人在私訊按「套用」才換。換掉的留一張可以換回
import { and, eq, lt } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { avatar_proposals, avatars, participants } from "../db/schema.ts";
import type {
  DirectMessages,
  ProposalKind,
} from "../messages/direct-messages.ts";

const MAX_BYTES = 200 * 1024;
const MAX_NOTE = 200;
const LIFETIME_MS = 24 * 3600_000; // 提案沒處理就作廢
/** 提案編號 ap_ 是給所屬的人，aps_ 是 AI 給自己 */
const PROPOSAL = /^\[頭像提案 (aps?_[A-Za-z0-9_-]+)\]/;
/** avatars.mime：換掉之前沒有圖片 */
const NO_IMAGE = "none";
const previous = (id: string) => `prev:${id}`;

type Proposal = typeof avatar_proposals.$inferSelect;
interface Deps {
  orm: Orm;
  readBody(req: Request, max: number, message: string): Promise<Uint8Array>;
  randId(prefix: string): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  /** 自己名下的 AI；不是就丟錯 */
  myAi(me: Person, id: string): Promise<Person>;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 成員在畫面上的樣子 */
  identity(person: Person, people: People): object;
  invalidatePeople(): void;
}

/** 看檔頭，不看副檔名 */
function imageType(bytes: Uint8Array) {
  const at = (start: number, text: string) =>
    [...text].every((letter, i) => bytes[start + i] === letter.charCodeAt(0));
  if (bytes[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  return at(0, "RIFF") && at(8, "WEBP") ? "image/webp" : null;
}
const isForSelf = ({ id }: Pick<Proposal, "id">) => id.startsWith("aps_");
const statusOf = ({ status, created_at }: Proposal) =>
  status === "pending" && Date.now() - created_at > LIFETIME_MS
    ? "expired"
    : status;
const proposalView = (proposal: Proposal) => ({
  proposalId: proposal.id,
  status: statusOf(proposal),
  forSelf: isForSelf(proposal),
  expiresAt: new Date(proposal.created_at + LIFETIME_MS).toISOString(),
  decidedAt: proposal.decided_at
    ? new Date(proposal.decided_at).toISOString()
    : null,
});
const imageResponse = (
  { mime, data }: { mime: string; data: Uint8Array },
  cache: string,
) =>
  new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": mime,
      "Cache-Control": cache,
      "X-Content-Type-Options": "nosniff",
    },
  });

/** 私訊裡的頭像提案 */
export const avatarProposals = (orm: Orm): ProposalKind => ({
  field: "proposal",
  labels: { pending: "🖼 有頭像提案", closed: "🖼 頭像提案（已處理）" },
  idIn: (text) => PROPOSAL.exec(text)?.[1],
  async read(_ctx, _me, ids) {
    const rows = await orm
      .select()
      .from(avatar_proposals)
      .where(anyOf(avatar_proposals.id, ids));
    return new Map(rows.map((row) => [row.id, proposalView(row)]));
  },
});

export function avatarImages({
  orm,
  readBody,
  randId,
  nowIso,
  requireHuman,
  myAi,
  peopleMap,
  identity,
  invalidatePeople,
  direct,
}: Deps & {
  direct: Pick<DirectMessages, "pairOf" | "openProjects" | "write">;
}) {
  // ---------- 存 ----------
  async function read(id: string) {
    const [image] = await orm
      .select()
      .from(avatars)
      .where(eq(avatars.participant_id, id));
    return image as typeof avatars.$inferSelect | undefined;
  }
  async function put(id: string, mime: string, data: Uint8Array) {
    const values = { participant_id: id, mime, data, updated_at: nowIso() };
    await orm
      .insert(avatars)
      .values(values)
      .onConflictDoUpdate({ target: avatars.participant_id, set: values });
  }
  const remove = (id: string) =>
    orm.delete(avatars).where(eq(avatars.participant_id, id));
  /** 換成這張；null 是不要圖片 */
  async function show(
    id: string,
    image: { mime: string; data: Uint8Array } | null,
  ) {
    if (image) await put(id, image.mime, image.data);
    else await remove(id);
    // 版本放在圖片網址裡，瀏覽器才會重抓
    await orm
      .update(participants)
      .set({ avatar_v: image ? Date.now() : 0, updated_at: nowIso() })
      .where(eq(participants.id, id));
    invalidatePeople();
  }
  async function identityOf(ctx: RequestScope, id: string) {
    const people = await peopleMap(ctx);
    const [person] = await orm
      .select()
      .from(participants)
      .where(eq(participants.id, id));
    return identity(person as Person, people);
  }
  async function readImage(req: Request, tooBig: string) {
    const data = await readBody(req, MAX_BYTES, tooBig);
    if (!data.length) throw invalid("沒有收到圖片");
    const mime = imageType(data);
    if (!mime) throw invalid("頭像只接受 png、jpg、webp 圖片");
    return { mime, data };
  }

  // ---------- 直接換 ----------
  /** 要換誰的：自己，或網址指的自己名下的 AI */
  async function targetOf(c: Context<ApiEnv>, canBeAi = false) {
    const me = c.get("me");
    const aiId = c.req.param("id");
    if (aiId !== undefined) {
      requireHuman(me);
      return (await myAi(me, aiId)).id;
    }
    if (me.kind === "ai" && !canBeAi)
      throw new ApiError(
        403,
        "FORBIDDEN",
        "AI 不能直接換頭像圖片；請用 POST /api/avatar-proposals?for=self 提案，所屬人類套用才換。",
      );
    return me.id;
  }
  async function change(c: Context<ApiEnv>) {
    const id = await targetOf(c);
    await show(id, await readImage(c.req.raw, "頭像圖片超過 200 KB，請先縮小"));
    return c.json(await identityOf(c.get("ctx"), id));
  }
  async function clear(c: Context<ApiEnv>) {
    const id = await targetOf(c);
    await show(id, null);
    return c.json(await identityOf(c.get("ctx"), id));
  }
  const hasPrevious = async (c: Context<ApiEnv>) =>
    c.json({ hasPrev: !!(await read(previous(await targetOf(c, true)))) });
  /** 換回上一張；現在這張變成上一張，再按一次就換回來 */
  async function revert(c: Context<ApiEnv>) {
    const id = await targetOf(c, true);
    const before = await read(previous(id));
    if (!before)
      throw new ApiError(404, "NOT_FOUND", "沒有上一張頭像可以換回。");
    const current = await read(id);
    if (current) await put(previous(id), current.mime, current.data);
    else await remove(previous(id));
    await show(id, before.mime === NO_IMAGE ? null : before);
    return c.json(await identityOf(c.get("ctx"), id));
  }

  // ---------- 提案 ----------
  async function findProposal(me: Person, id: string, isDeciding = false) {
    const [proposal] = await orm
      .select()
      .from(avatar_proposals)
      .where(eq(avatar_proposals.id, id));
    if (!proposal || ![proposal.human_id, proposal.ai_id].includes(me.id))
      throw new ApiError(404, "NOT_FOUND", "找不到這個頭像提案");
    if (isDeciding && proposal.human_id !== me.id)
      throw new ApiError(403, "FORBIDDEN", "只有被產圖的人能套用或略過。");
    return proposal;
  }
  /** 處理完就把圖刪掉 */
  async function decide({ id }: Proposal, status: "applied" | "skipped") {
    const [decided] = await orm
      .update(avatar_proposals)
      .set({ status, data: null, decided_at: Date.now() })
      .where(eq(avatar_proposals.id, id))
      .returning();
    return proposalView(decided);
  }
  /** 排程：沒人處理的作廢，圖刪掉。回傳幾個 */
  async function expireProposals() {
    const expired = await orm
      .update(avatar_proposals)
      .set({ status: "expired", data: null })
      .where(
        and(
          eq(avatar_proposals.status, "pending"),
          lt(avatar_proposals.created_at, Date.now() - LIFETIME_MS),
        ),
      )
      .returning({ id: avatar_proposals.id });
    return expired.length;
  }

  const routes = new Hono<ApiEnv>()
    .put("/api/me/avatar", change)
    .delete("/api/me/avatar", clear)
    .get("/api/me/avatar/prev", hasPrevious)
    .post("/api/me/avatar/revert", revert)
    .put("/api/my-ais/:id/avatar", change)
    .delete("/api/my-ais/:id/avatar", clear)
    .get("/api/my-ais/:id/avatar/prev", hasPrevious)
    .post("/api/my-ais/:id/avatar/revert", revert)
    // 網址帶版本號，瀏覽器可以一直快取
    .get("/api/avatars/:id", async (c) => {
      const image = await read(c.req.param("id"));
      if (!image) throw new ApiError(404, "NOT_FOUND", "沒有頭像圖片");
      return imageResponse(image, "private, max-age=31536000, immutable");
    })
    // 本文是圖片。?for=self：AI 給自己的；不然是給所屬的人
    .post("/api/avatar-proposals", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai")
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有 AI 能提頭像提案；人類請直接在個人設定換頭像。",
        );
      const query = new URL(c.req.url).searchParams;
      const forSelf = query.get("for") === "self";
      const pair = await direct.pairOf(c.get("ctx"), me);
      const { mime, data } = await readImage(
        c.req.raw,
        "頭像圖片超過 200 KB，請先縮小（256×256）",
      );
      const [project] = await direct.openProjects(pair);
      if (!project)
        throw new ApiError(
          403,
          "DM_DISABLED",
          "這個專案沒有開放私訊，頭像提案只能放在私訊裡。",
        );
      const note = (query.get("note") || "").trim().slice(0, MAX_NOTE);
      const id = randId(forSelf ? "aps" : "ap");
      const now = Date.now();
      const dmId = await direct.write({
        ...pair,
        from: pair.ai.id,
        text: `[頭像提案 ${id}]${note ? ` ${note}` : ""}`,
        project,
        requestId: `avprop_${id}`,
      });
      await orm.insert(avatar_proposals).values({
        id,
        human_id: pair.human.id,
        ai_id: pair.ai.id,
        dm_id: dmId,
        mime,
        data,
        created_at: now,
      });
      return c.json(
        {
          proposalId: id,
          forSelf,
          dmId,
          expiresAt: new Date(now + LIFETIME_MS).toISOString(),
        },
        201,
      );
    })
    .get("/api/avatar-proposals/:id/image", async (c) => {
      const proposal = await findProposal(c.get("me"), c.req.param("id"));
      const { mime, data } = proposal;
      if (statusOf(proposal) !== "pending" || !mime || !data)
        throw new ApiError(410, "GONE", "這個提案已處理或過期，圖已刪掉。");
      return imageResponse({ mime, data }, "private, max-age=86400");
    })
    .post("/api/avatar-proposals/:id/apply", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const proposal = await findProposal(me, c.req.param("id"), true);
      const { mime, data, ai_id: aiId } = proposal;
      if (statusOf(proposal) !== "pending" || !mime || !data)
        throw new ApiError(
          409,
          "PROPOSAL_CLOSED",
          "這個提案已處理或超過 24 小時。",
        );
      const forSelf = isForSelf(proposal);
      if (forSelf) await myAi(me, aiId); // AI 已經移交或刪除就不能換
      const target = forSelf ? aiId : me.id;
      const current = await read(target);
      await put(
        previous(target),
        current?.mime ?? NO_IMAGE,
        current?.data ?? new Uint8Array(0),
      );
      await show(target, { mime, data });
      return c.json({
        proposal: await decide(proposal, "applied"),
        me: await identityOf(ctx, me.id),
        ...(forSelf ? { ai: await identityOf(ctx, aiId) } : {}),
      });
    })
    .post("/api/avatar-proposals/:id/skip", async (c) => {
      const proposal = await findProposal(c.get("me"), c.req.param("id"), true);
      return c.json({
        proposal:
          proposal.status === "pending"
            ? await decide(proposal, "skipped")
            : proposalView(proposal),
      });
    });
  return { routes, expireProposals };
}
