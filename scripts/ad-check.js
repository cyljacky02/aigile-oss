// Adapted from cyljacky02/aigile-oss (MIT, Copyright (c) 2026 alansid).
// AD／LDAP 維運連線與驗證診斷 CLI（不寫入平台資料庫、不建立帳號／裝置／Token）。
// 用法：
//   npm run ad:check                        檢查設定、DNS SRV／DC、Port、TLS、服務帳號 bind 與搜尋能力
//   npm run ad:check -- --auth              互動式輸入測試帳號與不回顯密碼，以正式登入相同的驗證流程測試
//   npm run ad:check -- --auth --user 帳號   指定測試帳號，互動式不回顯輸入密碼
import { diagnoseDirectory } from '../src/node/directory-diagnosis.ts';
import { sanitizeDirectoryError } from '../src/node/directory-errors.ts';

const USAGE = `用法：
  npm run ad:check
  npm run ad:check -- --auth [--user <login>]

說明：
  一般模式驗證 AD_* 環境變數、CA、DNS SRV／候選 DC、Port、TLS／StartTLS、服務帳號 bind 與搜尋能力。
  --auth 模式會互動式不回顯地讀取測試密碼，並使用與正式登入相同的驗證流程；兩者皆不寫入平台資料。`;

function parseArgs(argv) {
  let auth = false;
  let user = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--auth') { auth = true; continue; }
    if (arg === '--user' || arg === '--username') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a username value`);
      user = value.trim();
      continue;
    }
    if (arg.startsWith('--user=')) {
      user = arg.slice('--user='.length).trim();
      if (!user) throw new Error('--user requires a non-empty username');
      continue;
    }
    if (arg === '--password' || arg.startsWith('--password=') || arg === '-p') {
      throw new Error('Do not pass passwords on the command line; enter the password interactively when prompted');
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  if (user && !auth) throw new Error('--user is only supported together with --auth');
  return { help: false, auth, user };
}

function readInteractiveLine(prompt, { silent = false } = {}) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const out = process.stderr;

    if (stdin.isTTY) {
      out.write(prompt);
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      let buf = '';
      const cleanup = () => {
        stdin.removeListener('data', onData);
        stdin.removeListener('error', onError);
        try { stdin.setRawMode(Boolean(wasRaw)); } catch {}
        stdin.pause();
      };
      const onError = err => { cleanup(); reject(err); };
      const onData = chunk => {
        for (const ch of chunk) {
          if (ch === '\u0003') { // Ctrl+C
            cleanup();
            out.write('\n');
            reject(new Error('Aborted'));
            return;
          }
          if (ch === '\r' || ch === '\n') {
            cleanup();
            out.write('\n');
            resolve(buf);
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            if (buf.length > 0) {
              buf = buf.slice(0, -1);
              if (!silent) out.write('\b \b');
            }
            continue;
          }
          buf += ch;
          if (!silent) out.write(ch);
        }
      };
      stdin.on('data', onData);
      stdin.once('error', onError);
      return;
    }

    // 非 TTY（例如自動化測試或管線輸入）：靜默逐行讀取，絕不回顯
    let collected = '';
    stdin.setEncoding('utf8');
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
    };
    const finish = () => {
      cleanup();
      const line = collected.split(/\r?\n/)[0] ?? '';
      resolve(line);
    };
    const onData = chunk => {
      collected += chunk;
      if (collected.includes('\n')) {
        stdin.pause();
        finish();
      }
    };
    const onEnd = () => finish();
    const onError = err => { cleanup(); reject(err); };
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('error', onError);
    stdin.resume();
  });
}

async function readCredentials(userFromFlag) {
  if (!process.stdin.isTTY && !userFromFlag) {
    // 一次讀完兩行（帳號、密碼），避免管線緩衝在兩次 listener 間遺失第二行
    const raw = await new Promise((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', d => { buf += d; });
      process.stdin.once('end', () => resolve(buf));
      process.stdin.once('error', reject);
      process.stdin.resume();
    });
    const [u = '', p = ''] = raw.split(/\r?\n/);
    return { login: u.trim(), password: p };
  }
  const login = userFromFlag || (await readInteractiveLine('AD Username (UPN or sAMAccountName): ', { silent: false })).trim();
  const password = await readInteractiveLine('AD Password: ', { silent: true });
  return { login, password };
}

function stageLabel(stage) {
  if (!stage || stage.ok === undefined) return 'SKIP';
  if (stage.ok === null) return 'SKIP (plaintext)';
  if (stage.ok === 'unverified') return 'UNVERIFIED';
  if (stage.ok) return 'OK';
  return `FAIL (${stage.code || stage.error || 'error'})`;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const secrets = [process.env.AD_BIND_PASSWORD].filter(Boolean);
  let report;
  try {
    report = await diagnoseDirectory(process.env);
  } catch (err) {
    const safe = sanitizeDirectoryError(err, secrets);
    console.error(`Config / initialization failed: ${safe.message}`);
    process.exit(1);
  }

  if (!report.enabled) {
    console.error(report.error);
    process.exit(1);
  }

  const c = report.config;
  console.log('=== AIgile AD / LDAP Diagnostic ===');
  console.log(`Config: OK (mode=${c.mode}, protocol=${c.protocol}, discovery=${c.discoveryMode}, port=${c.port}, failover=${c.failoverEnabled})`);
  console.log(`Scope: ${c.scope} | Base DN: ${c.baseDN} | Bind DN: ${c.bindDN}`);
  console.log(`DNS servers: ${c.dnsServers ? c.dnsServers.join(', ') : 'system default'} | User attribute: ${c.userAttribute} | Extra search filter: ${c.searchFilterConfigured ? 'configured' : 'default'} | TLS CA: ${c.caConfigured ? 'loaded' : 'not used'}`);
  console.log(`Timeouts (ms): connect=${c.connectTimeoutMs}, op=${c.timeoutMs}, total=${c.totalTimeoutMs}`);

  for (const warning of report.warnings) {
    console.warn(`WARNING: ${warning}`);
  }

  if (!report.discovery.ok) {
    console.error(`Discovery: FAIL (${report.discovery.code ? `${report.discovery.code}: ` : ''}${report.discovery.error})`);
    process.exit(1);
  }
  const candidateSummary = report.discovery.candidates.map(dc => `${dc.host}:${dc.port}`).join(', ');
  console.log(`Discovery: OK (${c.discoveryMode === 'auto' ? `SRV ${c.srvRecord} -> ${report.discovery.srvCount} records` : 'manual'}; candidates: ${candidateSummary})`);

  for (const dc of report.controllers) {
    const s = dc.stages;
    const status = dc.ok ? 'OK' : 'FAIL';
    console.log(`DC ${dc.host}:${dc.port} => ${status} [connect=${stageLabel(s.connect)}, tls=${stageLabel(s.tls)}, bind=${stageLabel(s.bind)}, search=${stageLabel(s.search)}, attributes=${stageLabel(s.attributes)}]`);
    if (!dc.ok && dc.error) {
      console.error(`  Reason: ${dc.code ? `${dc.code}: ` : ''}${dc.error}`);
    }
  }

  if (!report.ok) {
    console.error('Result: FAIL (no candidate domain controller passed all diagnostic stages)');
    process.exit(1);
  }

  if (!opts.auth) {
    console.log('Result: OK (connectivity, service bind, and directory search verified; no platform data modified)');
    return;
  }

  let creds;
  try {
    creds = await readCredentials(opts.user);
  } catch (err) {
    console.error(`Auth input failed: ${err.message}`);
    process.exit(2);
  }
  if (!creds.login || !creds.password) {
    console.error('Auth failed: username and password are required');
    process.exit(2);
  }

  const allSecrets = [...secrets, creds.password];
  try {
    const verified = await report.adapter.verify({ login: creds.login, password: creds.password });
    if (!verified) {
      console.error('Auth test: FAIL (invalid credentials, disabled directory identity, or excluded by search filter)');
      process.exit(1);
    }
    console.log(`Auth test: OK (objectGUID=${verified.id}, displayName=${verified.displayName}; no account, device, or token created)`);
  } catch (err) {
    const safe = sanitizeDirectoryError(err, allSecrets);
    console.error(`Auth test: ERROR (${safe.code ? `${safe.code}: ` : ''}${safe.message})`);
    process.exit(1);
  }
}

await main();
