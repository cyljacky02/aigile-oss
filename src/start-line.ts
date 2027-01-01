// 一行啟動：在人的終端機貼上就會下載、核對並執行 aigile-start.mjs。
// 接入連結由 shell 放進環境變數，不會出現在任何程序的參數裡
export function startLine(
  base: string,
  agent: string,
  link: string,
  tool: string,
  transport: string,
  startSha: string,
  shell = "bash",
) {
  const f = ".aigile/watcher/aigile-start.mjs";
  const a = [f, "--agent", agent, "--base", base, "--tool", tool]
    .map((s) => `'${s}'`)
    .join(",");
  const error = [
    ..."aigile-start.mjs 的 SHA-256 不符，沒有執行：請所屬人類重新複製一行啟動",
  ]
    .map((c) =>
      c.charCodeAt(0) < 128
        ? c
        : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
    .join("");
  // 用 MCP 的本來就信任電腦上那一份，升級後雜湊不同也照跑；但它要看得懂、也會清掉這個環境變數
  const code = `const f='${f}',h='${startSha}',rest=${transport === "rest"},a=[${a}].concat(rest?['--no-mcp']:[]),fs=require('fs'),go=()=>process.exit(require('child_process').spawnSync(process.execPath,a,{stdio:'inherit'}).status),b=fs.existsSync(f)?fs.readFileSync(f):null,ok=b&&(require('crypto').createHash('sha256').update(b).digest('hex')===h||(rest===false&&b.includes('process.env.AIGILE_SETUP_URL')&&b.includes('delete process.env.AIGILE_SETUP_URL')));ok?go():fetch('${base}/aigile-start.mjs').then(r=>r.arrayBuffer()).then(b=>{b=Buffer.from(b);if(require('crypto').createHash('sha256').update(b).digest('hex')!=h){console.error('${error}');process.exit(1)}fs.mkdirSync('.aigile/watcher',{recursive:true});fs.writeFileSync(f,b);go()})`;
  const node = `node -e "${code}"`;
  if (shell === "powershell") {
    const quoted = code.replace(/'/g, "''");
    return `$env:AIGILE_SETUP_URL='${link}'; try { $p=Start-Process -FilePath node -ArgumentList @('-e','"${quoted}"') -NoNewWindow -PassThru } finally { Remove-Item Env:AIGILE_SETUP_URL -ErrorAction SilentlyContinue }; $p.WaitForExit(); $global:LASTEXITCODE=$p.ExitCode`;
  }
  if (shell === "cmd")
    return `set "AIGILE_SETUP_URL=${link}" & ${node} & set "AIGILE_SETUP_URL="`;
  return `AIGILE_SETUP_URL='${link}' ${node}`;
}
