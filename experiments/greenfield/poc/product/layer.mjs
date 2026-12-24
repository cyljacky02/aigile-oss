// Opens the data layer under test: POC=native or POC=drizzle. POC_CALLS: a file that gets the name of every called function
import fs from 'node:fs';
const dir = process.env.POC; const { open } = await import(`../${dir}/db.ts`);
const modules = Object.fromEntries(await Promise.all(['kb-pages', 'release-batches', 'project-board'].map(async n => [n, await import(`../${dir}/${n}.ts`)])));
export function layer(file, name, db) {
  const functions = modules[file][name](open(db));
  return new Proxy(functions, { get: (all, key) => (...args) => { if (process.env.POC_CALLS) fs.appendFileSync(process.env.POC_CALLS, `${file}.${String(key)}\n`); return all[key](...args); } });
}
