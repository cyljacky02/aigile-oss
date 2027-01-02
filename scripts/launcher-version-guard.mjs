// Fails when the CLI content changed but its version did not. No registry dependency.
// In CI it compares with the PR base or the preceding push. On your computer, run it before a release or a pull request:
//   node scripts/launcher-version-guard.mjs          compare with main, or on main itself with the release before it
//   node scripts/launcher-version-guard.mjs v3.1.3   compare with a tag, branch or commit
// Changes that are not committed yet count too.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const eventFile = process.env.GITHUB_EVENT_PATH;
function eventBase() {
  const event = JSON.parse(fs.readFileSync(eventFile, 'utf8')), base = event.pull_request?.base?.sha || event.before;
  return base && !/^0+$/.test(base) ? base : git('rev-parse', 'origin/' + event.repository.default_branch).trim();
}
function localBase() {
  const head = git('rev-parse', 'HEAD').trim();
  if (process.argv[2]) return git('rev-parse', '--verify', process.argv[2] + '^{commit}').trim();
  const shared = git('merge-base', 'origin/main', 'HEAD').trim();
  return shared === head ? git('describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^').trim() : shared;
}
const base = eventFile ? eventBase() : localBase();
const at = (rev, file) => {
  if (!rev) return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  try { return execFileSync('git', ['show', `${rev}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};
// The list lives in src/agent-scripts.ts; older revisions had it in agent-scripts.js, and before that inside pack-runtime.mjs.
const packFiles = rev => {
  const shared = at(rev, 'src/agent-scripts.ts') ?? at(rev, 'src/agent-scripts.js');
  const list = shared ? /AGENT_SCRIPTS(?:: AgentScript\[\])? = \[([\s\S]*?)\n\];/.exec(shared) : /const files = \[([\s\S]*?)\];/.exec(at(rev, 'packages/aigile-launcher/scripts/pack-runtime.mjs') || '');
  if (!list) throw new Error('Cannot find CLI runtime file list');
  return [...list[1].matchAll(shared ? /file: ["']([^"']+\.mjs)["']/g : /["']([^"']+\.mjs)["']/g)].map(m => `public/${m[1]}`);
};
const paths = new Set([...packFiles(base), ...packFiles()]);
const changed = git('diff', '--name-only', base, ...(eventFile ? ['HEAD'] : []), '--', 'packages/aigile-launcher', 'public').trim().split('\n').filter(Boolean);
// This fork cannot publish aigile-cli to npm. The site has to keep naming the newest published version (running launchers upgrade themselves to it),
// so a changed bundled script may keep the version only when unpublished.json lists it. Changes to the launcher itself always need a new version.
const waiting = new Set(JSON.parse(at('', 'packages/aigile-launcher/unpublished.json') || '{"scripts":[]}').scripts);
const needsVersion = changed.filter(p => !(paths.has(p) && waiting.has(p)) && (paths.has(p) || /^packages\/aigile-launcher\/(?:bin|src|scripts)\//.test(p) || p === 'packages/aigile-launcher/package.json'));
if (needsVersion.length) {
  const before = JSON.parse(git('show', `${base}:packages/aigile-launcher/package.json`)).version;
  const after = JSON.parse(fs.readFileSync('packages/aigile-launcher/package.json', 'utf8')).version;
  const parts = v => { if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`Invalid CLI version: ${v}`); return v.split('.').map(Number); };
  const a = parts(after), b = parts(before);
  const greater = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
  if (!greater) throw new Error(`CLI content changed but its version was not increased (${before} -> ${after}): ${needsVersion.join(', ')}`);
}
console.log(`CLI version guard: passed${eventFile ? '' : ` (compared with ${base})`}`);
