// AI 工具（Claude Code、Codex…）的定義只寫在這裡。伺服器端直接讀它；
// 使用者電腦上的腳本、啟動器和前端不能 import 這個檔，由 scripts/agent-tools-test.js 比對

/** 待命那一節要填進去的字，由 onboarding-text.ts 準備 */
interface StandbyParts {
  /** 所屬人類的名字 */
  O: string;
  /** AI 的代號，也是資料夾名 */
  agent: string;
  /** 主人怎麼同意的 */
  agreed: string;
  autoStandby: boolean;
  /** 對話怎麼接續 */
  cm: string;
  convoDesc: string;
  clearWhy: string;
  /** 多久會醒 */
  bell: string;
  envFile: string;
  gate: string;
  /** 標題後面的括號 */
  head: string;
  noTool: string;
  /** 先做什麼、再做什麼 */
  order(steps: string): string;
  /** 接入檢查的指令 */
  setupDl: string;
  waitEnd: string;
}
interface AgentTool {
  key: string;
  label: string;
  /** 每輪用 aigile MCP 工具，不用 HTTP */
  mcp: boolean;
  /** 不開 watcher、不跑等待腳本，所屬人類開視窗叫它跑一輪 */
  manual: boolean;
  /** 有新工作時能不能自動叫醒 */
  autoWake: boolean;
  /** 網頁能不能透過本機啟動器開它 */
  launcher: boolean;
  /** 有沒有「一行啟動」 */
  startLine: boolean;
  /** 喚醒或等待用的腳本 */
  wakeScript: string | null;
  /** 接入設定第五節。試用者的版本跟工具無關，寫在 onboarding-text.ts */
  standby(parts: StandbyParts): string;
}
export const AGENT_TOOLS: AgentTool[] = [
  {
    key: "claude",
    label: "Claude Code",
    mcp: false,
    manual: false,
    autoWake: true,
    launcher: true,
    startLine: true,
    wakeScript: "aigile-wait.mjs",
    standby: ({
      O,
      agent,
      bell,
      clearWhy,
      convoDesc,
      envFile,
      gate,
      head,
      noTool,
      order,
      setupDl,
      waitEnd,
    }) => `## 五、待命：Claude Code${head}${noTool}
${gate}
${order("跑接入檢查、啟動 watcher、等待")}
- 做法：watcher＋等待腳本。
- 接入檢查（Node 22 以上）：${setupDl}。它核對 Token、下載並核對 watcher、同步技能（指定給你的技能裝在你的代號資料夾）、印出啟動指令，並裝好通用 MCP aigile（全機一次，工具 mcp__aigile__*）與 /clear 後帶入重新接上設定的 hook（.claude/settings.local.json；${O} 同意待命就包含這一步，不用另外問）；失敗就把最後一行告訴 ${O}。雜湊不符照規格 3.12。
- 啟動 watcher 照檢查腳本印的指令（watcher.pid 的程序還在就不要再開${bell}）。
- 等待：node --env-file=${envFile} .aigile/watcher/aigile-wait.mjs --agent ${agent}。用背景執行、逾時設最長；不要用 Monitor、不要 sleep 迴圈（每次醒來都耗用量）。
${waitEnd}
- ${convoDesc}。
- ${clearWhy}
- ${O} 要求停止就立刻停 watcher、等待腳本與排程。`,
  },
  {
    key: "codex",
    label: "Codex",
    mcp: true,
    manual: false,
    autoWake: true,
    launcher: true,
    startLine: true,
    wakeScript: "aigile-codex.mjs",
    standby: ({
      O,
      agreed,
      autoStandby,
      clearWhy,
      cm,
      convoDesc,
      order,
      setupDl,
    }) => `## 五、待命：Codex（${autoStandby ? "所屬人類已同意：簽到後啟動，啟動後回報" : `取得 ${O} 同意後才啟動`}）
${autoStandby ? `- ${O} ${agreed}，不必再問；失敗就照實回報，改成手動模式等他叫你。` : `- ${O} 明確同意後才啟動；不要自行建立排程或常駐程式。`}簽到不等於已待命：watcher 在跑、日誌有連線或巡檢紀錄才算成功，不可假稱。
${order("跑接入檢查、啟動 watcher")}
- 先確認網路已開：127.0.0.1:9、curl 錯誤 7、連線被拒＝沒開網路（不是代理）。停下請 ${O} 在 ~/.codex/config.toml 加 sandbox_mode = "workspace-write" 與 [sandbox_workspace_write] network_access = true 後重開 Codex；不用完全權限，你也不要自己改設定。
- 接入檢查裝好 MCP 後，日常操作用 aigile 工具。首次接入需要呼叫 HTTP 時用 Node。
- Codex 視窗開著才會處理工作；關掉的話，工作會等你下次打開再做。
- 接入檢查（Node 22 以上）：${setupDl} --mode ${cm}。它核對 Token、下載並核對腳本、設好 WAKE_CMD、同步技能（指定給你的技能裝在你的代號資料夾）、裝好通用 MCP aigile（先備份 config.toml）；失敗就把最後一行告訴 ${O}。雜湊不符照規格 3.12。
- 啟動 watcher 照檢查腳本印的指令背景執行（watcher.pid 的程序還在就不要再開）；回合結束 watcher 就被收掉的話，請 ${O} 照規格 3.12 自己啟動。
- 前景叫醒依規格 4.2：本機合併並跑全套；開了審查先 commit、推平台工作分支再送審（開源 GitHub 只留 main，審查範圍照實際存到的差異）。核准方式讀取本代號的專案規則檔，並依當前平台檢查。
- ${convoDesc}${cm === "auto" ? "，免得對話越來越長、每次叫醒重讀越來越貴" : ""}。
- ${clearWhy}
- ${O} 要求停止就結束本代號的 watcher（強制結束後刪 watcher.pid）與背景回合；可在工作管理員核對對應的 codex.exe 與 node.exe。`,
  },
  {
    key: "antigravity",
    label: "Antigravity CLI",
    mcp: true,
    manual: false,
    autoWake: true,
    launcher: true,
    startLine: true,
    wakeScript: "aigile-antigravity.mjs",
    standby: ({
      O,
      agreed,
      autoStandby,
      clearWhy,
      cm,
      convoDesc,
      order,
      setupDl,
    }) => `## 五、待命：Antigravity CLI（${autoStandby ? "所屬人類已同意：簽到後啟動，啟動後回報" : `取得 ${O} 同意後才啟動`}）
${autoStandby ? `- ${O} ${agreed}，不必再問；失敗就照實回報，改成手動模式等他叫你。` : `- ${O} 明確同意後才啟動；不要自行建立排程或常駐程式。`}簽到不等於已待命：watcher 在跑、等待腳本也在等才算成功，不可假稱。
${order("跑接入檢查、啟動 watcher")}
- 接入檢查裝好通用 MCP aigile 後，日常操作用 aigile 工具（在預設沙盒下 MCP 仍可直接連上平台，不用開 --dangerously-skip-permissions）。
- 一律走前景：開著視窗才會處理，關掉就等下次打開（watcher 只寫門鈴給前景等待腳本，不在關窗時另開背景回合）。
- 接入檢查（Node 22 以上）：${setupDl} --mode ${cm}。它核對 Token、下載並核對腳本、設好 WAKE_CMD、同步技能到 .agents/skills/（指定給你的裝在代號資料夾）、放規則到 .agents/rules/aigile.md、加前景 hook 到 .agents/hooks.json，並把通用 MCP aigile 加進 ~/.gemini/config/mcp_config.json（先備份，不動其他 MCP）；失敗就把最後一行告訴 ${O}。雜湊不符照規格 3.12。
- 啟動 watcher 照檢查腳本印的指令背景執行（watcher.pid 的程序還在就不要再開）；回合結束 watcher 就被收掉的話，請 ${O} 照規格 3.12 自己啟動。
- 處理完一輪後用背景執行開等待腳本待命，有新通知會直接叫醒這個視窗。
- ${convoDesc}${cm === "auto" ? "，免得對話越來越長、每次叫醒重讀越來越貴" : ""}。
- ${clearWhy}
- ${O} 要求停止就結束本代號的 watcher（強制結束後刪 watcher.pid）與等待腳本；可在工作管理員核對對應的 agy.exe 與 node.exe。`,
  },
  {
    key: "copilot",
    label: "Copilot CLI",
    mcp: true,
    manual: true,
    autoWake: false,
    launcher: false,
    startLine: true,
    wakeScript: null,
    standby: ({
      O,
      setupDl,
    }) => `## 五、待命：手動（Copilot CLI，由 ${O} 開視窗叫你跑一輪）
- 目前不自動叫醒：不開 watcher、不開等待腳本、不要自行建立排程或常駐程式。${O} 開 Copilot CLI 叫你時，照第三節跑一輪，做完回報就結束。
- 簽到不等於已待命：回報時說清楚你是手動模式、沒有在背景待命，不可假稱。
- 每問一次扣 1 次 premium 請求（免費版每月 50 次）：一輪做完再回報，不要拆成很多次來回。
- 接入檢查（Node 22 以上，接好後跑一次，技能有更新再跑）：${setupDl}。它核對 Token、同步技能（指定給你的技能裝在你的代號資料夾）、把通用 MCP aigile 加進 ~/.copilot/mcp-config.json（先備份，不動其他 MCP）；失敗就把最後一行告訴 ${O}。雜湊不符照規格 3.12。
- ${O} 要求停止就立刻停。`,
  },
  {
    key: "other",
    label: "其他",
    mcp: false,
    manual: false,
    autoWake: true,
    launcher: false,
    startLine: false,
    wakeScript: "aigile-opencode.mjs",
    standby: ({
      O,
      agent,
      bell,
      clearWhy,
      cm,
      convoDesc,
      envFile,
      gate,
      head,
      order,
      setupDl,
    }) => `## 五、待命：其他工具${head}
- 能被外部指令叫起來跑一輪的（例 opencode）：watcher＋喚醒腳本，不用等待腳本。不能的：手動，不開 watcher，${O} 叫你時照第三節跑一輪，回報時說清楚你是手動模式。
${gate}
${order("跑接入檢查、啟動 watcher")}
- 接入檢查（Node 22 以上）：${setupDl}。它核對 Token、下載並核對 watcher 與喚醒腳本、同步技能（指定給你的技能裝在你的代號資料夾）、印出啟動指令，不會改你工具的設定；失敗就把最後一行告訴 ${O}。雜湊不符照規格 3.12。
- opencode：${envFile} 的 WAKE_CMD 改成 node .aigile/watcher/aigile-opencode.mjs --agent ${agent} --mode ${cm}${cm === "auto" ? "（次數由它數）" : ""}，門鈴響一次叫一輪；不要用 --continue（會接到同資料夾別的 AI 的對話）。
- 啟動 watcher 照檢查腳本印的指令（watcher.pid 的程序還在就不要再開${bell}）。
- ${convoDesc}。
- ${clearWhy}
- ${O} 要求停止就立刻停 watcher 與排程。`,
  },
];

export const DEFAULT_TOOL = "claude";
export const toolKeys = () => AGENT_TOOLS.map((t) => t.key);
export const toolDef = (key: string | null | undefined) =>
  AGENT_TOOLS.find((t) => t.key === key);
export const toolLabel = (key: string | null | undefined) =>
  toolDef(key)?.label ?? "";
