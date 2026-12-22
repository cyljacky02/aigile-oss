// PROTOTYPE: converge this AI's skill folders to the approved set. Runs inside the watcher; never wakes a model.
// Every install is staged completely (files + marker), then renamed into place, so a kill at any point leaves a state the next pass repairs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const sha = s => createHash('sha256').update(s).digest('hex');
const canonical = files => JSON.stringify(files.map(x => [x.path, x.text]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const ROOT = { claude: '.claude/skills', codex: '.agents/skills', antigravity: '.agents/skills', copilot: '.agents/skills' };
const walk = (dir, at = '') => fs.readdirSync(path.join(dir, at), { withFileTypes: true }).flatMap(e => { const p = at ? `${at}/${e.name}` : e.name; return e.isDirectory() ? walk(dir, p) : [p]; });
const MARK = '.aigile-skill.json';
export async function reconcileSkills({ agentDir, base, token, etag, tool }) {
  const dir = path.resolve(agentDir), agent = path.basename(dir), ws = path.resolve(dir, '../..'), stateFile = path.join(dir, 'skills-state.json');
  tool ||= /^SKILL_TOOL=(.+)$/m.exec((() => { try { return fs.readFileSync(path.join(dir, 'watcher.env'), 'utf8'); } catch { return ''; } })())?.[1].trim();
  const own = path.join(dir, 'skills'), root = ROOT[tool] ? path.join(ws, ROOT[tool]) : own, packs = path.join(dir, 'plugins');
  if (readJson(stateFile, {}).etag === etag) return false;
  const lock = path.join(dir, 'skills.lock');
  // The lock names its holder as JSON, so a half-written one is unreadable (free) instead of naming some other live process. Two minutes also frees it: a reused PID must not block forever.
  const mine = JSON.stringify({ pid: process.pid });
  try { fs.writeFileSync(lock, mine, { flag: 'wx' }); } catch {
    const pid = readJson(lock, null)?.pid, age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs || 0);
    if (Number.isInteger(pid) && alive(pid) && Math.abs(age) < 120_000) return false;
    fs.writeFileSync(lock, mine);
  }
  const api = async (p, body) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: 'error' }); if (!r.ok) throw new Error(`${p} HTTP ${r.status}`); return r.json(); };
  try {
    const want = await api('/api/me/skills/desired'), blocked = [], keep = new Set();
    if (!want.generation) return false; // nothing approved yet (a site that just upgraded): an empty list is not an instruction to delete
    const mark = d => readJson(path.join(d, MARK), null);
    const intact = (d, it) => { const m = mark(d); if (m?.sha256 !== it.sha256) return false; try { return sha(canonical(walk(d).filter(p => p !== MARK).map(p => ({ path: p, text: fs.readFileSync(path.join(d, p), 'utf8') })))) === it.sha256; } catch { return false; } };
    for (const it of want.items) {
      if (it.kind === 'pack' && tool !== 'claude') { blocked.push(`${it.name}: ${tool} has no plugin support`); continue; }
      const dest = path.join(it.kind === 'pack' ? packs : it.own ? own : root, it.name); keep.add(dest);
      if (intact(dest, it)) continue;
      const { files } = await api('/api/me/skills/desired/' + it.skillId);
      if (sha(canonical(files)) !== it.sha256) throw new Error(`${it.name}: digest mismatch`);
      if (files.some(x => path.isAbsolute(x.path) || x.path.includes('\\') || x.path.split('/').some(s => !s || s === '.' || s === '..'))) throw new Error(`${it.name}: illegal path`);
      if (fs.existsSync(dest) && mark(dest)?.agent !== agent) {
        // No marker, and every file is byte-identical to (or a truncated prefix of) the approved one: our own interrupted install. Anything else belongs to someone else.
        const text = new Map(files.map(x => [x.path, x.text]));
        const ours = !fs.existsSync(path.join(dest, MARK)) && walk(dest).every(p => text.get(p)?.startsWith(fs.readFileSync(path.join(dest, p), 'utf8')));
        if (!ours) { blocked.push(`${it.name}: folder belongs to someone else`); continue; }
      }
      const parent = path.dirname(dest), staged = path.join(dir, 'staging', randomUUID()), old = path.join(dir, 'staging', randomUUID());
      for (const x of files) { const p = path.join(staged, ...x.path.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, x.text); }
      fs.writeFileSync(path.join(staged, MARK), JSON.stringify({ agent, skillId: it.skillId, version: it.version, sha256: it.sha256, project: it.project }));
      fs.mkdirSync(parent, { recursive: true });
      if (fs.existsSync(dest)) fs.renameSync(dest, old);
      fs.renameSync(staged, dest);
    }
    for (const r of new Set([own, root, packs])) for (const n of fs.existsSync(r) ? fs.readdirSync(r) : []) { const d = path.join(r, n); if (!keep.has(d) && mark(d)?.agent === agent) fs.rmSync(d, { recursive: true, force: true }); }
    fs.rmSync(path.join(dir, 'staging'), { recursive: true, force: true });
    await api('/api/me/skills/observed', { etag: want.etag, ok: !blocked.length, detail: blocked.join('; ') });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify({ etag: want.etag })); fs.renameSync(stateFile + '.tmp', stateFile); // last: a kill before this line just means one more pass
    return true;
  } finally { try { fs.unlinkSync(lock); } catch {} }
}
