// 請別人代為同意：每個人排自己的代理期間，和看代理人按過什麼
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
} from "../../api.ts";
import { isSetting } from "../../app-settings.ts";
import type { Orm } from "../../db/client.ts";
import { app_settings, card_step_events, cards } from "../../db/schema.ts";
import {
  ends,
  isOver,
  ownerOf,
  PREFIX,
  readDelegations,
  readRows,
  starts,
  stateOf,
  type Delegation,
  type DelegationRow,
} from "./flow-delegation-rows.ts";
import { approvalEvent } from "./flow-seats.ts";
import type { FlowPeople } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

const MAX_TRIES = 3;

interface Deps extends Pick<FlowPeople, "peopleMap" | "projectsOf" | "roIn"> {
  orm: Orm;
  readJson: ReadJson;
  requireHuman(me: Person): void;
  createMessage: SendMessage;
  randId(prefix: string): string;
}

export function flowDelegation({
  orm,
  readJson,
  requireHuman,
  peopleMap,
  projectsOf,
  roIn,
  createMessage,
  randId,
}: Deps) {
  const writableProjects = (person: Person) =>
    projectsOf(person).filter((project) => !roIn(person, project));
  const sharedProjects = (one: Person, other: Person) =>
    writableProjects(one).filter((project) =>
      writableProjects(other).includes(project),
    );
  const readMine = async ({ id }: Person) => {
    const [row] = await orm
      .select()
      .from(app_settings)
      .where(eq(app_settings.key, PREFIX + id));
    return row?.value;
  };
  const display = (row: Delegation, people: People, now: number) => ({
    ...row,
    toName: people.get(row.toId)?.name || "",
    status: stateOf(row, now),
    active: stateOf(row, now) === "active",
  });

  /** 代理人替他按過的，新的在前 */
  async function history(me: Person, id: string | null = null) {
    const escaped = me.id.replace(/[!%_]/g, (mark) => `!${mark}`);
    const events = await orm
      .select({
        value: card_step_events.value,
        at: card_step_events.at,
        project: cards.project,
        proj_no: cards.proj_no,
        title: cards.title,
      })
      .from(card_step_events)
      .innerJoin(cards, eq(cards.seq, card_step_events.card_seq))
      .where(
        and(
          inArray(card_step_events.ev, ["approve", "confirm", "choose"]),
          sql`${card_step_events.value} ilike ${`%"onBehalf":"${escaped}"%`} escape '!'`,
        ),
      )
      .orderBy(desc(card_step_events.seq));
    return events.flatMap(({ value, at, project, proj_no, title }) => {
      const { onBehalf, delegationId, sha } = approvalEvent(value);
      if (onBehalf !== me.id || !delegationId) return [];
      if (id && delegationId !== id) return [];
      if (!projectsOf(me).includes(project)) return [];
      return [
        {
          delegationId,
          project,
          cardNumber: proj_no,
          title,
          at,
          ...(sha ? { sha } : {}),
        },
      ];
    });
  }

  /** 別人請他代理、現在有效的 */
  function incomingOf(
    me: Person,
    row: DelegationRow,
    people: People,
    now: number,
  ) {
    const owner = people.get(ownerOf(row));
    if (owner?.kind !== "human" || owner.status !== "active") return [];
    const shared = sharedProjects(me, owner);
    return readDelegations(row.value)
      .filter(
        (item) =>
          item.toId === me.id &&
          stateOf(item, now) === "active" &&
          (item.project ? shared.includes(item.project) : shared.length),
      )
      .map((item) => ({
        ...display(item, people, now),
        ownerId: owner.id,
        ownerName: owner.name,
      }));
  }

  /** 檢查要排的這一段，回傳要記的內容和通知發在哪個專案 */
  function readPeriod(
    me: Person,
    to: Person | undefined,
    body: Record<string, unknown>,
    now: number,
  ) {
    const project =
      typeof body.project === "string" ? body.project.trim() || null : null;
    const scope = body.scope ?? "all";
    const from = body.from || new Date(now).toISOString();
    const { until } = body;
    if (to?.kind !== "human" || to.status !== "active" || to.id === me.id)
      throw invalid("代理只能選另一位在職的人類成員");
    const shared = sharedProjects(me, to);
    const notifyIn = project || shared[0];
    if (!notifyIn || !shared.includes(notifyIn))
      throw invalid("代理人必須是所選專案可操作的成員");
    if (scope !== "all" && scope !== "standard")
      throw invalid("請選擇代理的同意範圍");
    if (typeof from !== "string" || !Number.isFinite(Date.parse(from)))
      throw invalid("開始時間格式不正確");
    if (typeof until !== "string" || !Number.isFinite(Date.parse(until)))
      throw invalid("結束時間必填");
    if (Date.parse(from) >= Date.parse(until) || Date.parse(until) <= now)
      throw invalid("結束時間要晚於開始時間及現在");
    return { to, project, scope, from, until, notifyIn };
  }
  type Period = ReturnType<typeof readPeriod>;

  /** 排新的一段，或改還沒結束的。生效中的只能改結束時間 */
  function nextRecord(
    found: Delegation | undefined,
    { to, project, scope, from, until }: Period,
    now: number,
  ): Delegation {
    const state = found ? stateOf(found, now) : null;
    const locked = (message: string) =>
      new ApiError(409, "DELEGATION_LOCKED", message);
    if (isOver(state)) throw locked("已結束的代理請另排新的一段");
    if (
      found &&
      state === "active" &&
      (found.toId !== to.id ||
        found.project !== project ||
        found.scope !== scope ||
        (found.from && Date.parse(found.from) !== Date.parse(from)))
    )
      throw locked("生效中的代理只能改結束時間");
    return {
      id: found?.id || randId("delegation"),
      toId: to.id,
      from: state === "active" ? found?.from : new Date(from).toISOString(),
      until: new Date(until).toISOString(),
      project,
      scope,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /** 沒有被別人先改才存 */
  async function save(me: Person, previous: string | undefined, value: string) {
    const key = PREFIX + me.id;
    const saved =
      previous === undefined
        ? await orm
            .insert(app_settings)
            .values({ key, value })
            .onConflictDoNothing({ target: app_settings.key })
            .returning()
        : await orm
            .update(app_settings)
            .set({ value })
            .where(isSetting(key, previous))
            .returning();
    return saved.length > 0;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/me/delegation", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const now = Date.now();
      const [people, rows] = await Promise.all([
        peopleMap(c.get("ctx")),
        readRows(orm),
      ]);
      const humans = [...people.values()].flatMap((person) => {
        const { id, kind, status, name, role } = person;
        if (kind !== "human" || status !== "active" || id === me.id) return [];
        const shared = sharedProjects(me, person);
        return shared.length
          ? [{ participantId: id, name, role, projects: shared }]
          : [];
      });
      const isMine = (row: DelegationRow) => ownerOf(row) === me.id;
      const delegations = rows
        .filter(isMine)
        .flatMap(({ value }) => readDelegations(value))
        .sort((one, other) => starts(other) - starts(one) || 0)
        .map((row): ReturnType<typeof display> & { approvalCount?: number } =>
          display(row, people, now),
        );
      const incoming = rows
        .filter((row) => !isMine(row))
        .flatMap((row) => incomingOf(me, row, people, now));
      const ended = delegations.filter(({ status }) => isOver(status));
      if (ended.length) {
        const pressed = await history(me);
        for (const row of ended)
          row.approvalCount = pressed.filter(
            ({ delegationId }) => delegationId === row.id,
          ).length;
      }
      return c.json({
        delegations,
        delegation:
          delegations.find(({ active }) => active) ||
          delegations.find(({ status }) => status === "scheduled") ||
          null,
        incoming,
        humans,
        projects: writableProjects(me),
      });
    })
    .get("/api/me/delegation/:id/history", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const id = c.req.param("id");
      const record = readDelegations(await readMine(me)).find(
        (row) => row.id === id,
      );
      if (!record) throw new ApiError(404, "NOT_FOUND", "找不到這段代理");
      return c.json({ items: await history(me, record.id) });
    })
    .put("/api/me/delegation", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      requireHuman(me);
      const body = (await readJson(c.req.raw)) ?? {};
      const id = typeof body.id === "string" ? body.id : null;
      const toId = typeof body.toId === "string" ? body.toId.trim() : "";
      const isEnding = body.end === true || body.toId === null;
      if (!isEnding && !toId) throw invalid("請選擇代理人");
      const people = await peopleMap(ctx);
      const now = Date.now();
      const at = new Date(now).toISOString();
      const period = isEnding
        ? null
        : readPeriod(me, people.get(toId), body, now);

      for (let tries = 0; tries < MAX_TRIES; tries++) {
        const previous = await readMine(me);
        const rows = readDelegations(previous);
        const inState = (state: string) =>
          rows.find((row) => stateOf(row, now) === state);
        const found =
          rows.find((row) => row.id === id) ||
          (!id && isEnding
            ? inState("active") || inState("scheduled")
            : undefined);
        if (id && !found)
          throw new ApiError(404, "NOT_FOUND", "找不到這段代理");
        if (!period && (!found || isOver(stateOf(found, now))))
          return c.json({ delegation: null });
        const record = period
          ? nextRecord(found, period, now)
          : { ...found, endedAt: at, updatedAt: at };
        const others = rows.filter((row) => row !== found);
        const overlaps = (row: Delegation, added: Delegation) =>
          !row.endedAt &&
          starts(row) < ends(added) &&
          starts(added) < ends(row);
        if (period && others.some((row) => overlaps(row, record as Delegation)))
          throw new ApiError(
            409,
            "DELEGATION_OVERLAP",
            "代理期間重疊，請先結束舊的代理或改選時間",
          );
        if (!(await save(me, previous, JSON.stringify([...others, record]))))
          continue;
        if (!period) return c.json({ delegation: null });
        const added = record as Delegation;
        await createMessage(ctx, me, {
          project: period.notifyIn,
          text: `[通知] ${me.name} 請你代為同意，代理期間 ${added.from} 至 ${added.until}。`,
          recipientIds: [period.to.id],
          replyFrom: [],
          requestId: `${added.id}_${now}`,
        }).catch(() => null); // 代理已經存好，通知沒送到不算失敗
        return c.json({ delegation: display(added, people, now) });
      }
      throw new ApiError(
        409,
        "DELEGATION_CHANGED",
        "代理清單剛更新，請重新整理再試",
      );
    });
  return { routes };
}
