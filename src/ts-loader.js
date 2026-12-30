// Node 22.13–22.17 不會直接執行 .ts：用 Node 內建的 stripTypeScriptTypes 補上（22.18 起內建，這裡不做事）。
// 最低版本提高到 22.18 之後，刪掉這支，並把 server.js 的 core.js 改回一般 import。
import { register } from 'node:module';

const hooks = `
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
export async function load(url, context, next) {
  if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
  return { format: 'module', source: stripTypeScriptTypes(await readFile(new URL(url), 'utf8')), shortCircuit: true };
}`;
if (!process.features.typescript) register('data:text/javascript,' + encodeURIComponent(hooks));
