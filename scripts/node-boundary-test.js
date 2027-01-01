// 功能的程式（src/）不能用 Node：故意寫錯的例子，lint 一定要擋；src/node/ 和例外的兩個檔照常可以用。
// 沒有開發套件（npm ci --omit=dev）時略過。用法：node scripts/node-boundary-test.js
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// 有 CI 這個環境變數時，typescript-eslint 改讀磁碟上的檔案，不看這裡給的內容
process.env.TSESTREE_SINGLE_RUN = 'false';
const cwd = fileURLToPath(new URL('..', import.meta.url));
const { ESLint } = await import('eslint').catch(() => { console.log('node-boundary-test：沒有裝 eslint，略過'); process.exit(0); });
const eslint = new ESLint({ cwd });
/** 把內容當成這個檔案檢查，回傳擋下的規則（用真的檔名：型別規則只看 tsconfig 裡的檔案） */
async function refused(filePath, code) {
  const [{ messages }] = await eslint.lintText(code, { filePath });
  assert.ok(!messages.some(message => message.fatal), JSON.stringify(messages));
  return messages.filter(({ ruleId }) => /^no-restricted/.test(ruleId)).map(({ ruleId }) => ruleId);
}

const wrong = {
  'import { connectDb } from "./node/db-pg.ts";\nexport const open = connectDb;\n': 'no-restricted-imports',
  'import type { DirectoryConfig } from "./node/directory-config.ts";\nexport type Config = DirectoryConfig;\n': 'no-restricted-imports',
  'export { connectDb } from "./node/db-pg.ts";\n': 'no-restricted-imports',
  'export const load = () => import("./node/db-pg.ts");\n': 'no-restricted-syntax',
  'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n': 'no-restricted-imports',
  'export const load = () => import("node:fs");\n': 'no-restricted-syntax',
  'import { AsyncLocalStorage } from "node:async_hooks";\nexport const store = new AsyncLocalStorage();\n': 'no-restricted-imports',
};
for (const [code, rule] of Object.entries(wrong))
  for (const file of ['src/devices.ts', 'src/db/client.ts', 'src/core.js'])
    if (!(file.endsWith('.js') && code.includes('type '))) assert.deepEqual(await refused(file, code.replace('./node', file.includes('/db/') ? '../node' : './node')), [rule], `${file} 要擋：${code}`);

const right = 'import { AsyncLocalStorage } from "node:async_hooks";\nexport const store = new AsyncLocalStorage();\n';
const files = 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n';
assert.deepEqual(await refused('src/devices.ts', 'import { drizzle } from "drizzle-orm/node-postgres";\nexport const open = drizzle;\n'), [], '套件名稱裡的 node 不算');
assert.deepEqual(await refused('src/node/db-pg.ts', files), []);
for (const file of ['src/request-transaction.ts', 'src/restore-write-guard.ts']) {
  assert.deepEqual(await refused(file, right), [], `${file} 可以用 AsyncLocalStorage`);
  assert.deepEqual(await refused(file, files), ['no-restricted-imports'], `${file} 也只能用這一個`);
}
console.log('node-boundary-test：全部通過');
