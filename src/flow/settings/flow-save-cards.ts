// 存了新版流程之後，已經在走的卡：只改名稱、誰做的直接換上；其他照舊版走，通知負責人有新版
import { and, eq, exists, lt, notInArray } from "drizzle-orm";
import type { Person, RequestScope, Statement } from "../../api.ts";
import { hasSetting } from "../../app-settings.ts";
import { anyOf, asStatement, insertIf, type Orm } from "../../db/client.ts";
import { card_flows, card_log, cards } from "../../db/schema.ts";
import { hasV2 } from "../flow-rules.ts";
import { compatibleFlowSettings, flowKey } from "../flow-select.ts";
import type { Flow, FlowDefinition, FlowPeople } from "../flow-types.ts";
import type { SendMessage } from "../../messages/message-send.ts";

const CLOSED = ["已完成", "已封存"];
const MAX_LOG = 500;
/** 一則通知最多列幾張卡 */
const MAX_LISTED = 10;

export interface SaveCardsDeps extends Pick<FlowPeople, "peopleMap"> {
  orm: Orm;
  cardKey(
    card: Pick<typeof cards.$inferSelect, "project" | "proj_no">,
  ): string | null;
  createMessage: SendMessage;
}

/** 存之前就有、這次有改的新版流程 */
function changedFlows(before: FlowDefinition, after: FlowDefinition) {
  const old = new Map(before.flows.map((flow) => [flow.id, flow]));
  return after.flows.flatMap((flow) => {
    const previous = old.get(flow.id);
    return hasV2(flow) &&
      previous &&
      JSON.stringify(previous) !== JSON.stringify(flow)
      ? [{ flow, previous }]
      : [];
  });
}
function parseSnapshot(text: string) {
  try {
    return JSON.parse(text) as Flow | null;
  } catch {
    return null;
  }
}

export function flowSaveCards({
  orm,
  peopleMap,
  cardKey,
  createMessage,
}: SaveCardsDeps) {
  /** 可以直接換上新設定的卡。跟流程放同一批寫：流程沒存成、卡片剛被改過，就都不動。value：流程要存的內容 */
  async function updates(
    me: Person,
    at: string,
    before: FlowDefinition,
    after: FlowDefinition,
    value: string,
  ): Promise<Statement[]> {
    const { project, revision } = after;
    const isSaved = hasSetting(orm, flowKey(project), value);
    const statements: Statement[] = [];
    for (const { flow, previous } of changedFlows(before, after)) {
      if (!compatibleFlowSettings(previous, flow)) continue;
      const snapshot = JSON.stringify(flow);
      const rows = await orm
        .select({
          card: card_flows.card_seq,
          revision: card_flows.revision,
          snapshot: card_flows.snapshot,
        })
        .from(card_flows)
        .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
        .where(
          and(
            eq(cards.project, project),
            notInArray(cards.status, CLOSED),
            eq(card_flows.flow_id, flow.id),
            lt(card_flows.revision, revision),
          ),
        );
      for (const row of rows) {
        // 比卡片鎖的那一版：更早的版本可能還差了別的，不能一起帶進去
        const locked = parseSnapshot(row.snapshot);
        if (!locked || !compatibleFlowSettings(locked, flow)) continue;
        const isCard = and(
          eq(card_flows.card_seq, row.card),
          eq(card_flows.flow_id, flow.id),
        );
        const isOpen = orm
          .select({ seq: cards.seq })
          .from(cards)
          .where(
            and(
              eq(cards.seq, row.card),
              eq(cards.project, project),
              notInArray(cards.status, CLOSED),
            ),
          );
        const isUpdated = orm
          .select({ card: card_flows.card_seq })
          .from(card_flows)
          .where(
            and(
              isCard,
              eq(card_flows.revision, revision),
              eq(card_flows.snapshot, snapshot),
            ),
          );
        statements.push(
          asStatement(
            orm
              .update(card_flows)
              .set({ snapshot, revision })
              .where(
                and(
                  isCard,
                  eq(card_flows.revision, row.revision),
                  eq(card_flows.snapshot, row.snapshot),
                  isSaved,
                  exists(isOpen),
                ),
              ),
          ),
          asStatement(
            insertIf(
              orm,
              card_log,
              {
                card_seq: row.card,
                at,
                by_id: me.id,
                via: "系統",
                text: `流程套用 v${revision} 設定（${flow.name}）`.slice(
                  0,
                  MAX_LOG,
                ),
              },
              and(exists(isUpdated), isSaved),
            ),
          ),
        );
      }
    }
    return statements;
  }

  /** 還照舊版走的卡，告訴負責人有新版：一位一則，列他的卡 */
  async function notifyOwners(
    ctx: RequestScope,
    me: Person,
    before: FlowDefinition,
    after: FlowDefinition,
  ) {
    const { project, revision } = after;
    const names = new Map(
      changedFlows(before, after).map(({ flow }) => [flow.id, flow.name]),
    );
    if (!names.size) return;
    const rows = await orm
      .select({
        project: cards.project,
        proj_no: cards.proj_no,
        owner: cards.owner_id,
        flow: card_flows.flow_id,
      })
      .from(card_flows)
      .innerJoin(cards, eq(cards.seq, card_flows.card_seq))
      .where(
        and(
          eq(cards.project, project),
          notInArray(cards.status, CLOSED),
          lt(card_flows.revision, revision),
          anyOf(card_flows.flow_id, [...names.keys()]),
        ),
      );
    const people = await peopleMap(ctx);
    const byOwner = Map.groupBy(rows, ({ owner }) => owner);
    for (const [owner, list] of byOwner) {
      if (!owner || owner === me.id) continue;
      if (people.get(owner)?.status !== "active") continue;
      const keys = list.map(cardKey).filter(Boolean);
      const flows = [...new Set(list.map(({ flow }) => names.get(flow)))]
        .filter(Boolean)
        .map((name) => `「${name}」`)
        .join("、");
      const rest = keys.length > MAX_LISTED ? ` 等 ${keys.length} 張` : "";
      await createMessage(ctx, me, {
        project,
        recipientIds: [owner],
        replyFrom: [],
        requestId: `workflow_newer_${project}_${revision}_${owner}`,
        text: `[通知] 流程${flows}有新版 v${revision}：你負責的 ${keys.slice(0, MAX_LISTED).join("、")}${rest} 還照舊版走。舊版照樣能標完成、走完；要改走新版請專案負責人在卡片流程框按「換到新版…」，選的那一步和後面都重走。`,
      });
    }
  }
  return { updates, notifyOwners };
}
