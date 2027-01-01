// Run in an empty temporary directory; emits a synthetic command for an interactive terminal check.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startLine } from '../src/ai/start-line.ts';

const dir = path.join('.aigile', 'watcher');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'aigile-start.mjs');
fs.writeFileSync(file, `console.log('STARTER_STDIN_TTY=' + Boolean(process.stdin.isTTY)); setTimeout(() => console.log('STARTER_DONE'), 1000);\n`);
const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shell = process.argv[2] || 'powershell';
console.log(startLine('https://example.test', 'PG_TEST', 'https://example.test/api/setup/fixture.synthetic', 'codex', 'mcp', sha, shell));
