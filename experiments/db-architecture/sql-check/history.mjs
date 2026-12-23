// Runs the checker on every past version of src/ with that version's own schema.sql, and lists each distinct problem once with the commits it lived in.
//   node sql-check/history.mjs [branch]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { checkSources, programFor } from './check-sql.mjs';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 }), branch = process.argv[2] ?? 'HEAD', commits = git('log', '--format=%h %ad', '--date=short', '--reverse', branch, '--', ':/src').trim().split('\n'), seen = new Map(), counts = []; let failed = 0;
for (const [i, line] of commits.entries()) {
  const [sha] = line.split(' '), root = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-')); try {
    const top = git('rev-parse', '--show-toplevel').trim(); execFileSync('sh', ['-c', `git -C "${top}" archive ${sha} src | tar -x -C "${root}"`]); const { files, program } = programFor(root), r = checkSources(program, files, fs.readFileSync(path.join(root, 'src/schema.sql'), 'utf8')); counts.push([sha, r.statements, r.unknown.length]);
    for (const p of r.problems) { const key = path.basename(p.file) + ' ' + p.message.replace(/ in: .*/, ''); const e = seen.get(key) ?? { first: line, firstIndex: i, line: p.line, versions: 0 }; e.versions++; e.last = line; e.lastIndex = i; seen.set(key, e); }
  } catch (e) { failed++; console.error(sha, e.message.slice(0, 120)); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
console.log(JSON.stringify({ versions: commits.length, failed, first: counts[0], last: counts.at(-1) })); for (const [key, e] of seen) console.log(`${e.versions} versions, ${e.first} to ${e.lastIndex === commits.length - 1 ? 'today' : e.last} | line ${e.line} | ${key}`);
