// Question 2: a hand-written change lives in two places, schema.sql and a migration file. Does comparing a new installation with an upgraded site
// (the test production already has) notice when one of the two is forgotten? That is the mistake a schema with a generator cannot make.
import fs from 'node:fs'; import path from 'node:path'; import { HERE, NATIVE, emptySchema, check, results, save } from '../lib/lab.mjs'; import { pgFingerprint, diff } from '../../db-architecture/lib/fingerprint.mjs'; import { listMigrations } from '../../../src/migrations.js'; import { migrate } from './native-runner.mjs'; import { CHANGES } from './changes.mjs';
const SCHEMA = fs.readFileSync(NATIVE, 'utf8'), FROZEN = listMigrations(path.join(HERE, 'native/migrations')), first = CHANGES[0];
const differences = async (schema, files) => { const [fresh, site] = [await emptySchema('pg17'), await emptySchema('pg17')]; try { await migrate(site.pool, { schema: SCHEMA, files: FROZEN }); try { await migrate(site.pool, { schema, files }); } catch (e) { return ['the upgrade stops: ' + e.message]; } await migrate(fresh.pool, { schema, files }); const d = diff(await pgFingerprint(fresh.all), await pgFingerprint(site.all)); return [...d.missing.map(x => 'only new: ' + x), ...d.extra.map(x => 'only upgraded: ' + x), ...d.changed]; } finally { await fresh.close(); await site.close(); } };
for (const c of CHANGES.filter(c => c.edit)) {
  const before = c.name === 'nickname_index' ? [first] : [], schema = before.reduce((s, x) => x.schema(s), SCHEMA), files = [...FROZEN, ...before.map(x => ({ name: '052_' + x.name + '.sql', sql: x.sql }))], file = { name: `053_${c.name}.sql`, sql: c.sql };
  await check(c.kind, 'both written: no difference', async () => { const d = await differences(c.schema(schema), [...files, file]); if (d.length) throw new Error(d.join('; ')); });
  await check(c.kind, 'migration forgotten: noticed', async () => { const d = await differences(c.schema(schema), files); if (!d.length) throw new Error('no difference'); return d.join('; ').slice(0, 160); });
  await check(c.kind, 'schema.sql forgotten: noticed', async () => { const d = await differences(schema, [...files, file]); if (!d.length) throw new Error('no difference'); return d.join('; ').slice(0, 160); });
}
save('forgotten.json', results);
