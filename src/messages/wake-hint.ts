// [決策紀錄]／[回覆] 正文點名某位成員要他動手（例「PG：請交接給 QA」），卻沒用 replyFrom 指定他，他不會被叫醒。
// 發文照樣送出，只在回應的 warnings 提醒
import type { People, Person } from "../api.ts";

const NAMES_SOMEONE = /^\s*(?:\[[^\]\n]{0,12}\]\s*)*\[(決策紀錄|回覆)\]/;
const ACT =
  "(?:請|麻煩|交接|接手|接著|動手|開始|負責|處理|修|改|驗|跑|做|補|發)";

interface Labeled {
  name: string | null;
  code?: string | null;
  roleKey?: string | null;
  role?: string | null;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 英數代號（PG、QA、PG_RVVW）前後不能黏著英數字，避免 PGX、APP 之類誤判 */
const word = (label: string) =>
  /^[\w-]+$/.test(label)
    ? `(?<![A-Za-z0-9_])${escape(label)}(?![A-Za-z0-9])`
    : escape(label);
/** 成員可以被怎麼稱呼：名字、代號、角色代號、角色代號_代號、角色名稱。長的在前 */
function labelsOf({ name, code, roleKey, role }: Labeled) {
  const both = roleKey && code ? `${roleKey}_${code}` : "";
  const labels = [name, code, roleKey, both, role]
    .map((label) => String(label || "").trim())
    .filter((label) => label.length >= 2);
  return [...new Set(labels)].sort((a, b) => b.length - a.length);
}
/** 這一行有沒有點名要他動手：「PG：請…」「請 PG …」「@PG …請…」 */
function calls(line: string, label: string) {
  const who = word(label);
  return [
    `(?:^|[\\s，。；、(（\\-•*>])@?${who}\\s*[：:]\\s*\\S*?${ACT}`,
    `(?:請|麻煩)\\s*@?${who}`,
    `@${who}[^\\n]*?${ACT}`,
  ].some((pattern) => new RegExp(pattern).test(line));
}
/** 內文有「@稱呼」 */
function mentions(text: string, label: string) {
  const end = /[A-Za-z0-9_]$/.test(label) ? "(?![A-Za-z0-9_])" : "";
  return new RegExp(`(?:^|[^A-Za-z0-9_])@${escape(label)}${end}`).test(text);
}

/** [交接] 要指定接手的 AI，它才會被叫醒 */
export function handoffWarning(
  text: string,
  asked: string[] | null | undefined,
  people: People,
  sender: string,
  members: Person[],
) {
  if (!/^\s*\[交接\]/.test(text)) return [];
  const asksHuman = asked?.some((id) => people.get(id)?.kind === "human");
  const mentionsAi =
    !asked?.length &&
    text.includes("@") &&
    members.some(
      (person) =>
        person.kind === "ai" &&
        person.status === "active" &&
        person.id !== sender &&
        labelsOf({ ...person, roleKey: person.role_key }).some((label) =>
          mentions(text, label),
        ),
    );
  return asksHuman || mentionsAi
    ? ["交接訊息已送出。請在 replyFrom 指定接手的 AI，讓它收到叫醒通知。"]
    : [];
}
/** members：同專案的成員，不含發文的人；ask：要回覆的人 */
export function wakeHintWarnings(
  text: string,
  members: (Labeled & { id: string })[],
  ask: string[] | null,
) {
  if (!NAMES_SOMEONE.test(text)) return [];
  const lines = text.split("\n");
  const missed = members.filter(
    (member) =>
      !ask?.includes(member.id) &&
      labelsOf(member).some((label) =>
        lines.some((line) => calls(line, label)),
      ),
  );
  if (!missed.length) return [];
  const who = missed.map(({ name, id }) => `${name}（${id}）`).join("、");
  return [
    `正文點名 ${who} 要動手，但沒用 replyFrom 指定，對方不會被叫醒。訊息已送出；要他接著做，請再發一則在 recipientIds 和 replyFrom 帶他的 participantId（一則只能一位，多位分開發）。`,
  ];
}
