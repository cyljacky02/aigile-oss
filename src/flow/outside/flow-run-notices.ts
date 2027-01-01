// 流程要通知人、要人決定的時候，平台代發訊息。借卡片負責人的名義；步驟名、原因是人寫的，只當資料
import type { Person } from "../../api.ts";
import type { Target } from "./flow-connection-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import type { Card } from "./flow-run-records.ts";
import type { NewStep } from "../flow-types.ts";
import { failureOf } from "../../db/client.ts";

interface Notice {
  text: string;
  requestId: string;
  /** 要第一位回覆 */
  needsReply?: boolean;
}

export function flowRunNotices({
  ready,
  peopleMap,
  projectsOf,
  isReadOnly,
  isManager,
  roleNamesIn,
  createMessage,
  cardKey,
}: Pick<
  FlowOutsideDeps,
  | "ready"
  | "peopleMap"
  | "projectsOf"
  | "isReadOnly"
  | "isManager"
  | "roleNamesIn"
  | "createMessage"
  | "cardKey"
>) {
  const canTakePart = (person: Person, project: string) =>
    person.status === "active" &&
    projectsOf(person).includes(project) &&
    !isReadOnly(person, project);
  /** 這個對象現在是哪些人：指定的人、角色，其他都當成專案負責人 */
  async function resolve({ project }: Card, { kind, id }: Target) {
    const people = [...(await peopleMap({})).values()].filter((person) =>
      canTakePart(person, project),
    );
    if (kind === "person") return people.filter((person) => person.id === id);
    if (kind === "role")
      return people.filter((person) =>
        roleNamesIn(person, project).includes(id as string),
      );
    const managers: Person[] = [];
    for (const person of people)
      if (person.kind === "human" && (await isManager({}, person, project)))
        managers.push(person);
    return managers;
  }
  /** 代發的不能是收件人自己；沒有合適的人就不發，回傳 false */
  async function send(
    { owner_id, project }: Card,
    recipients: Person[],
    { text, requestId, needsReply }: Notice,
  ) {
    await ready();
    const people = await peopleMap({});
    const recipientIds = recipients.map(({ id }) => id);
    const author = [owner_id, ...people.keys()]
      .map((id) => people.get(id as string))
      .find(
        (person) =>
          person &&
          canTakePart(person, project) &&
          !recipientIds.includes(person.id),
      );
    if (!author) return false;
    await createMessage({}, author, {
      project,
      text,
      recipientIds,
      replyFrom: needsReply ? recipientIds.slice(0, 1) : [],
      requestId,
    });
    return true;
  }
  /** 自動步驟失敗，請人決定。設定的對象裡沒有人類就找專案負責人；發不出去不影響流程 */
  async function askToDecide(card: Card, step: NewStep, why: string) {
    try {
      const chosen = await resolve(card, step.auto?.fail as Target);
      const humans = chosen.filter(({ kind }) => kind === "human");
      const recipients = humans.length
        ? humans
        : await resolve(card, { kind: "lead" });
      if (!recipients.length) return;
      await send(card, recipients, {
        text: `[需確認] ${cardKey(card)}「${step.name}」自動步驟失敗，要你決定。\n原因：${why}\n選項：\n- 再跑一次\n- 放行（寫原因）\n- 整張停掉（寫原因）\n（到卡片上按）`,
        requestId: `flowauto_${card.seq}_${step.id}_${Date.now()}`,
        needsReply: true,
      });
    } catch (error) {
      console.error("flow ext notice failed:", failureOf(error));
    }
  }
  return { resolve, send, askToDecide };
}
export type FlowRunNotices = ReturnType<typeof flowRunNotices>;
