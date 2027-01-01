// 檢查自動步驟（呼叫 API、跑腳本、等外面觸發）和卡片事件的通知
import {
  CONDITION_ID,
  isInput,
  isList,
  isOneOf,
  isText,
  isUnique,
  isWithin,
  readInput,
  readWho,
  type Input,
  type StepRules,
} from "./flow-step-input.ts";
import type { Check, AutoStep, Hook, PassCondition } from "../flow-types.ts";

/** 自動步驟可以要交自己寫的項目或連結，其他都不行 */
const isPlainHandIn = (condition: PassCondition) =>
  condition.type === "check" &&
  condition.items.every(({ key }) => key === "written" || key === "link");

/** hasOthers：有做法或審查條件 */
export function readAuto(
  step: Input,
  pass: PassCondition[],
  hasOthers: boolean,
  rules: StepRules,
): AutoStep {
  const check: Check = rules.check;
  const { ext } = rules;
  const auto = readInput(step.auto, check);
  const { type, timeoutMin, conn, script } = auto;
  check(
    isOneOf(type, ["api", "script", "trigger"]),
    "Automatic step must be api, script or trigger",
  );
  check(
    step.action === "custom" && rules.scope === "card",
    "Commit, push, migration, deployment and other system steps cannot be automatic",
  );
  const needsApproval = isInput(step.approval) && step.approval.required;
  check(
    pass.every(isPlainHandIn) && !hasOthers && !step.review && !needsApproval,
    "An automatic step cannot have checks, approvals, reviews or questions",
  );
  const retry = auto.retry ?? 0;
  check(retry === 0 || retry === 1 || retry === 3, "Retry must be 0, 1 or 3");
  check(isWithin(timeoutMin, 1, 1440), "Timeout must be 1 to 1440 minutes");
  const fail = readWho(auto.fail || { kind: "lead" }, rules);
  check(fail.kind !== "requester", "Pick a person, a role or the project lead");
  const base = { retry, timeoutMin, fail };
  if (type === "api") {
    check(
      typeof conn === "string" && (!ext || ext.conns.has(conn)),
      "Unknown connection",
    );
    const reply = auto.reply ?? "status";
    check(
      isOneOf(reply, ["status", "callback"]),
      "reply must be status or callback",
    );
    return { type, conn, reply, ...base };
  }
  if (type === "trigger") {
    // 要再等一次由人按「再跑一次」，會給新的網址
    check(retry === 0, "An outside trigger cannot retry");
    return { type, ...base };
  }
  check(
    typeof script === "string" && (!ext || ext.scripts.has(script)),
    "Unknown script",
  );
  return { type, script, ...base };
}

function readHookTarget(to: Input, rules: StepRules): Hook["to"] {
  const check: Check = rules.check;
  const { kind, id } = to;
  if (kind === "group") return { kind };
  if (kind === "conn") {
    const { ext } = rules;
    check(
      typeof id === "string" &&
        (!ext || ext.conns.has(id) || ext.keptHookConns?.has(id)),
      "Unknown connection",
    );
    return { kind, id };
  }
  const who = readWho(to, rules);
  check(
    who.kind !== "requester",
    "Pick a person, a role, the project lead, the group or a connection",
  );
  return who;
}
export function readHooks(value: unknown, rules: StepRules): Hook[] {
  const check: Check = rules.check;
  check(isList(value, 0, 10), "Up to 10 notifications per step");
  const hooks = value.map((item) => {
    const hook = readInput(item, check);
    const to = readInput(hook.to, check);
    const { id, ev } = hook;
    check(isText(id, CONDITION_ID), "Notification id: letters, digits, _ or -");
    check(
      isOneOf(ev, ["start", "done", "back", "stuck"]),
      "Notification event must be start, done, back or stuck",
    );
    return { id, ev, to: readHookTarget(to, rules) };
  });
  check(isUnique(hooks.map(({ id }) => id)), "Duplicate notification id");
  return hooks;
}
