// Runs the product's own tests, unchanged, with one alternative swapped into the application.
// node tests/product-suite.mjs [test name …]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HERE, ROOT, PG_URLS, results, writeResults } from '../lib/lab.mjs';

const names = process.argv.slice(2).length ? process.argv.slice(2) : ['audit-log-test', 'card-timing-test', 'project-templates-test', 'http-contract-test', 'flow-', 'backup-test', 'message-card-approve', 'commit-ask-version', 'cards-test', 'project-governance'];
const alternatives = (process.env.EVAL_ALTERNATIVES || 'production,D,B,B2,C,A').split(','), platforms = (process.env.EVAL_PLATFORMS || 'sqlite,pg16,pg17').split(',').filter(p => p !== 'd1');
for (const platform of platforms) for (const alternative of alternatives) {
  if (alternative === 'B2' && platform === 'sqlite') continue;
  const used = path.join(HERE, '.tmp', `used-${platform}-${alternative}`); fs.mkdirSync(path.dirname(used), { recursive: true }); fs.rmSync(used, { force: true });
  const env = { ...process.env, TEST_JOBS: '4', AIGILE_TEST_PG_URL: platform === 'sqlite' ? '' : PG_URLS[platform] };
  if (alternative !== 'production') Object.assign(env, { EVAL_ALTERNATIVE: alternative, EVAL_USED_FILE: used, NODE_OPTIONS: `--import ${new URL('../swap/register.mjs', import.meta.url).href}` });
  const out = await new Promise(resolve => { let text = ''; const p = spawn(process.execPath, ['scripts/run-all.js', '--no-retry', ...names], { cwd: ROOT, env }); for (const s of [p.stdout, p.stderr]) s.on('data', d => { text += d; }); p.on('close', () => resolve(text)); });
  fs.writeFileSync(path.join(HERE, '.tmp', `suite-${platform}-${alternative}.log`), out);
  const line = /^(\d+)\/(\d+) 通過.*$/m.exec(out), calls = fs.existsSync(used) ? fs.readFileSync(used, 'utf8').trim().split('\n').reduce((n, x) => n + Number(x), 0) : 0;
  const status = line && line[1] === line[2] && (alternative === 'production' || calls > 0) ? 'PASS' : 'FAIL';
  const failed = [...out.matchAll(/^✗ (\S+)/gm)].map(m => m[1]);
  results.push({ group: `${alternative} ${platform}`, name: 'product test files', status, note: `${line?.[1]}/${line?.[2]} files, ${calls} calls into the alternative${failed.length ? '; failed: ' + failed.join(', ') : ''}` });
  console.log(status, alternative, platform, results.at(-1).note);
}
writeResults('product-suite');
