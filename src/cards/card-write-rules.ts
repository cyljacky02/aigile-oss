// 每支寫入卡片的 API 先過這關：內容沒有密鑰、他在這個專案不是唯讀、不會把唯讀的人設成負責人
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { CardNumbers } from "./card-numbers.ts";
import type { Orm } from "../db/client.ts";
import { cards } from "../db/schema.ts";

/** 內容裡會指定人的欄位：負責人、交接對象、決策者 */
const PEOPLE_FIELDS = ["ownerId", "toId", "deciderId"];

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  numbers: Pick<CardNumbers, "seqOf">;
  assertNoSecret(text: string): Promise<void>;
  /** 沒有專案：在任何專案唯讀都不行 */
  assertWritable(me: Person, project: string | null): Promise<void>;
  isReadOnlyIn(person: Person, project: string): boolean;
  peopleMap(ctx: RequestScope): Promise<People>;
  PROJECTS: string[];
  joinedProjects(me: Person): string[];
  nameOf(project: string): string;
}

export function cardWriteRules({
  orm,
  readJson,
  numbers,
  assertNoSecret,
  assertWritable,
  isReadOnlyIn,
  peopleMap,
  PROJECTS,
  joinedProjects,
  nameOf,
}: Deps) {
  const isProject = (value: unknown): value is string =>
    PROJECTS.includes(value as string);

  /** 每一種寫法都跟讀卡片時認得一樣。專案卡號找不到，在這裡就說 */
  async function seqOf(id: string) {
    const seq = await numbers.seqOf(id);
    if (seq === null && /^[A-Za-z]{2,5}-\d+$/.test(id))
      throw new ApiError(404, "NOT_FOUND", `找不到卡片 ${id}`);
    return seq;
  }
  /** 找不到這張卡是 undefined */
  async function cardProject(seq: number | null) {
    if (!Number.isSafeInteger(seq)) return undefined;
    const [card] = await orm
      .select({ project: cards.project })
      .from(cards)
      .where(eq(cards.seq, seq as number));
    return card?.project;
  }
  /** 建卡、提建議寫在哪個專案。建卡沒說的話，只加入一個專案就是它 */
  function newProject(me: Person, given: unknown, isCard: boolean) {
    if (isProject(given)) return given;
    const joined = isCard ? joinedProjects(me) : [];
    return joined.length === 1 ? joined[0] : null;
  }

  return async function assertAllowed(c: Context<ApiEnv>) {
    const me = c.get("me");
    const { method, path, raw } = c.req;
    const id = c.req.param("id");
    const seq = id ? await seqOf(id) : null;
    if (method === "GET") return;

    // 讀一份副本，原本的留給 handler。壞掉或太大的內容由 handler 說
    const body = await readJson(raw.clone()).catch(
      (): Record<string, unknown> => ({}),
    );
    await assertNoSecret(JSON.stringify(body));
    const project = path.startsWith("/api/cards/")
      ? await cardProject(seq)
      : newProject(me, body.project, path === "/api/cards");
    if (project === undefined) return; // 找不到的、一次改好幾張的，由 handler 檢查

    await assertWritable(me, project);
    const target = body.project;
    if (target !== project && isProject(target))
      await assertWritable(me, target); // 搬過去的專案
    if (!project) return;
    const people = await peopleMap(c.get("ctx"));
    for (const field of PEOPLE_FIELDS) {
      const id = body[field];
      const person = id ? people.get(String(id)) : undefined;
      if (person && isReadOnlyIn(person, project))
        throw new ApiError(
          400,
          "READ_ONLY_MEMBER",
          `${person.name} 在「${nameOf(project)}」是唯讀，不能當負責人、交接對象或決策者。`,
        );
    }
  };
}
