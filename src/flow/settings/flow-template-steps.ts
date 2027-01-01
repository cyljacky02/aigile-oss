// 內建流程範本的內容：開發流程（完整、快速）、部署流程的每一步
import type {
  CheckCondition,
  HandInItem,
  JudgeCondition,
  NewStep,
  Owner,
  StepApproval,
} from "../flow-types.ts";

/** 範本要用的：步驟文字的語言，和這個專案有的角色 */
export interface TemplateTools {
  /** 照語言挑一個 */
  say: (chinese: string, english: string) => string;
  /** 專案沒有這個角色就換成別的 */
  role: (id: string) => Owner;
}

const approval = (required: boolean): StepApproval => ({
  required,
  count: 1,
  allowAuthor: true,
  eligibleIds: [],
});
const check = (...items: HandInItem[]): CheckCondition => ({
  id: "c1",
  type: "check",
  items,
  onMissing: "block",
});
const judge = (id: string, text: string): JudgeCondition => ({
  id,
  type: "judge",
  text,
  judge: { mode: "ai" },
});

type StepPlan = Pick<NewStep, "id" | "name" | "action" | "assignee"> &
  Partial<Pick<NewStep, "when" | "actions" | "via">> & {
    after?: string[];
    /** 動手前要人同意 */
    needsApproval?: boolean;
    pass?: NewStep["conditions"]["pass"];
  };
function step({
  id,
  name,
  action,
  assignee,
  when = "always",
  after = [],
  needsApproval = false,
  pass = [],
  ...rest
}: StepPlan): NewStep {
  return {
    id,
    name,
    action,
    scope: "card",
    version: 2,
    when,
    completion: "manual",
    skipWhen: "never",
    dependsOn: after,
    assignee,
    approval: approval(needsApproval),
    conditions: { before: [], pass, back: { to: "prev", max: null } },
    ...rest,
  };
}

interface DecisionPlan {
  id: string;
  name: string;
  assignee: Owner;
  after: string[];
  /** 兩個答案，代號是 o1、o2 */
  answers: [string, string];
  via?: NewStep["via"];
}
/** 專案負責人選答案 */
const decision = ({
  id,
  name,
  assignee,
  after,
  answers,
  via,
}: DecisionPlan): NewStep => ({
  ...step({ id, name, action: "custom", assignee, after }),
  kind: "decision",
  conditions: { before: [], pass: [] },
  decision: {
    who: [{ kind: "lead" }],
    options: answers.map((label, index) => ({
      id: `o${index + 1}`,
      label,
      end: false,
    })),
  },
  ...(via ? { via } : {}),
});

const testResults = ({ say }: TemplateTools): HandInItem => ({
  key: "tests",
  label: say("測試結果", "Test results"),
});
const commitStep = ({ say, role }: TemplateTools, after: string[]) =>
  step({
    id: "commit",
    name: say("提交", "Commit"),
    action: "commit",
    assignee: role("PG"),
    after,
    needsApproval: true,
    pass: [check({ key: "sha" }, { key: "diff" })],
  });

export const quickDevelopment = (tools: TemplateTools): NewStep[] => [
  step({
    id: "dev",
    name: tools.say("開發", "Develop"),
    action: "develop",
    assignee: tools.role("PG"),
    pass: [check(testResults(tools))],
  }),
  commitStep(tools, ["dev"]),
];

export function fullDevelopment(tools: TemplateTools): NewStep[] {
  const { say, role } = tools;
  return [
    step({
      id: "confirm",
      name: say("需求確認", "Confirm requirement"),
      action: "custom",
      assignee: role("PO"),
      pass: [check({ key: "req" })],
    }),
    step({
      id: "lock",
      name: say("鎖版", "Lock"),
      action: "custom",
      assignee: role("PO"),
      after: ["confirm"],
      actions: [{ id: "a1", type: "intake", confirm: [{ kind: "lead" }] }],
    }),
    decision({
      id: "ui",
      name: say("有畫面嗎？", "Does it have a screen?"),
      assignee: role("PO"),
      after: ["lock"],
      answers: [say("有畫面", "Has a screen"), say("沒有畫面", "No screen")],
    }),
    decision({
      id: "bug",
      name: say("是否為顯示 BUG？", "Is it a display bug?"),
      assignee: role("PO"),
      after: ["ui"],
      answers: [
        say("顯示 BUG", "Display bug"),
        say("需要設計", "Needs design"),
      ],
      via: { ui: ["o1"] },
    }),
    step({
      id: "design",
      name: say("UX 設計", "UX design"),
      action: "custom",
      assignee: role("UX"),
      after: ["bug"],
      pass: [check({ key: "written", label: say("設計稿", "Design") })],
      via: { bug: ["o2"] },
    }),
    step({
      id: "design-ok",
      name: say("設計確認", "Confirm design"),
      action: "custom",
      assignee: role("PO"),
      after: ["design"],
    }),
    step({
      id: "dev-ui",
      name: say("開發（有畫面）", "Develop (with screen)"),
      action: "develop",
      assignee: role("PG"),
      after: ["bug", "design-ok"],
      pass: [
        check({
          key: "written",
          label: say("改前改後截圖", "Before and after screenshots"),
        }),
        judge(
          "c2",
          say(
            "自己對過設計稿、1280 不跑版",
            "Checked against the design; no layout break at 1280",
          ),
        ),
      ],
      via: { bug: ["o1"] },
    }),
    step({
      id: "dev-plain",
      name: say("開發（無畫面）", "Develop (no screen)"),
      action: "develop",
      assignee: role("PG"),
      after: ["ui"],
      pass: [check(testResults(tools))],
      via: { ui: ["o2"] },
    }),
    commitStep(tools, ["dev-ui", "dev-plain"]),
  ];
}

export function deployment({ say, role }: TemplateTools): NewStep[] {
  const assignee = role("REL");
  return [
    step({
      id: "test",
      name: say("整合測試", "Integration test"),
      action: "custom",
      assignee,
      pass: [
        check({ key: "written", label: say("測試報告", "Test report") }),
        judge(
          "c2",
          say(
            "列出這批的卡號與 commit",
            "List the cards and commits in this batch",
          ),
        ),
      ],
    }),
    step({
      id: "push",
      name: say("推主分支", "Push main"),
      action: "pushMain",
      assignee,
      after: ["test"],
      needsApproval: true,
      pass: [check({ key: "sha" })],
    }),
    step({
      id: "ci",
      name: say("CI 全綠", "CI is green"),
      action: "custom",
      assignee,
      after: ["push"],
      pass: [
        check({ key: "link" }),
        judge("c2", say("CI 全部平台都綠", "CI is green on every platform")),
      ],
    }),
    step({
      id: "migrate",
      name: say("資料庫遷移", "Database migration"),
      action: "migrate",
      assignee,
      when: "db",
      after: ["ci"],
      needsApproval: true,
      pass: [
        check({ key: "sha" }),
        judge(
          "c2",
          say("遷移前先備份正式庫", "Back up production before migrating"),
        ),
      ],
    }),
    step({
      id: "deploy",
      name: say("部署", "Deploy"),
      action: "deploy",
      assignee,
      after: ["migrate"],
      needsApproval: true,
      pass: [
        check({ key: "sha" }),
        judge(
          "c2",
          say(
            "部署的版本等於推上主分支的那筆",
            "The deployed version equals the one pushed to main",
          ),
        ),
        judge(
          "c3",
          say("部署後健康檢查正常", "Health check is fine after deploying"),
        ),
      ],
    }),
  ];
}
