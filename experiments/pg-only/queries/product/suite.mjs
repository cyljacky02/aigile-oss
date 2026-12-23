// The product's own tests, unchanged, on PostgreSQL with the ported modules in the real application.
//   node queries/product/suite.mjs [test name …]
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process';
import { HERE, ROOT, PG_URLS, VERSIONS, results, save } from '../../lib/lab.mjs';
const names = process.argv.slice(2).length ? process.argv.slice(2) : ['audit-log-test', 'project-templates-test', 'message-recovery-contract', 'project-governance', 'join-contract', 'member-intro-contract', 'login-test', 'auth-hardening', 'password-test', 'reauth-test', 'launcher-pairing', 'backup-test', 'http-contract', 'directory-lifecycle', 'directory-admission', 'workspace-admission', 'workspace-content', 'workspace-cross-role', 'workspace-reset']; // not password-forgot and workspace-deployment: they open SQLite even with a PostgreSQL URL
for (const version of VERSIONS) for (const option of (process.env.EVAL_OPTIONS || 'production,A,B').split(',')) {
  const used = path.join(HERE, '.tmp', `used-${version}-${option}`); fs.mkdirSync(path.dirname(used), { recursive: true }); fs.rmSync(used, { force: true });
  const env = { ...process.env, TEST_JOBS: '4', AIGILE_TEST_PG_URL: PG_URLS[version], EVAL_USED_FILE: used, NODE_OPTIONS: `--import ${new URL('./register.mjs', import.meta.url).href}`, EVAL_OPTION: option === 'production' ? '' : option };
  const out = await new Promise(done => { let text = ''; const p = spawn(process.execPath, ['scripts/run-all.js', '--no-retry', ...names], { cwd: ROOT, env }); for (const s of [p.stdout, p.stderr]) s.on('data', d => { text += d; }); p.on('close', () => done(text)); });
  fs.writeFileSync(path.join(HERE, '.tmp', `suite-${version}-${option}.log`), out);
  const line = /^(\d+)\/(\d+) 通過.*$/m.exec(out), calls = fs.existsSync(used) ? fs.readFileSync(used, 'utf8').trim().split('\n').reduce((n, x) => n + Number(x), 0) : 0, failed = [...out.matchAll(/^✗ (\S+)/gm)].map(m => m[1]);
  const status = line && line[1] === line[2] && (option === 'production' || calls > 0) ? 'PASS' : 'FAIL'; results.push({ group: `${option} ${version}`, name: 'product test files', status, note: `${line?.[1]}/${line?.[2]} files, ${calls} calls from the ported modules${failed.length ? '; failed: ' + failed.join(', ') : ''}` });
  console.log(status, option, version, results.at(-1).note);
}
save('product-suite.json', results);
