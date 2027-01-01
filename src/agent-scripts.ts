// AI 端要下載的腳本只列在這裡：雜湊（scripts/script-hashes.mjs）、GET /api/me/watcher-env、npm 包的 runtime/ 都照它產生。
// env 是 watcher-env 把它放在哪一欄：
//   files  一定要的。舊版 CLI 打包的接入檢查看到不認得的檔名會停下，所以新腳本不要放這欄
//   extras 另外下載的，舊版 CLI 看不懂就略過
//   setup／poll 各自一欄
// 使用者電腦上的 aigile-setup.mjs 另有一份檔名清單（它是單一檔案下載執行，不能 import），由測試比對
interface AgentScript {
  file: string;
  env: ("files" | "extras" | "setup" | "poll")[];
}

export const AGENT_SCRIPTS: AgentScript[] = [
  { file: "watcher.mjs", env: ["files"] },
  { file: "aigile-wait.mjs", env: ["files"] },
  { file: "aigile-setup.mjs", env: ["setup"] },
  { file: "aigile-opencode.mjs", env: ["files"] },
  { file: "aigile-mcp.mjs", env: ["files", "extras"] },
  { file: "aigile-codex.mjs", env: ["files"] },
  { file: "aigile-codex-ui.mjs", env: ["files"] },
  { file: "aigile-antigravity.mjs", env: ["files"] },
  { file: "aigile-start.mjs", env: ["files"] },
  { file: "aigile-hook.mjs", env: ["files"] },
  { file: "aigile-doctor.mjs", env: ["files"] },
  { file: "poll.mjs", env: ["poll"] },
  { file: "aigile-review.mjs", env: ["extras"] },
  { file: "aigile-project-rules.mjs", env: ["extras"] },
  { file: "aigile-tool-approvals.mjs", env: ["extras"] }, // Codex 與 Antigravity 喚醒腳本共用的核准清單
];

export const scriptFiles = () => AGENT_SCRIPTS.map((s) => s.file);

export function scriptDownloads(hashes: Record<string, string | undefined>) {
  const pick = (column: AgentScript["env"][number]) =>
    Object.fromEntries(
      AGENT_SCRIPTS.flatMap(({ file, env }) => {
        const hash = hashes[file];
        return env.includes(column) && hash ? [[file, hash]] : [];
      }),
    );
  const [setup] = Object.values(pick("setup")),
    [poll] = Object.values(pick("poll"));
  const extras = pick("extras");
  return {
    files: pick("files"),
    setup: setup || "",
    poll,
    ...(Object.keys(extras).length ? { extras } : {}),
  };
}
