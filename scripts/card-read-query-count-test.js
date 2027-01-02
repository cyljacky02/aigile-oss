import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startKit } from './browser-kit.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-query-count-'));
const countFile = path.join(dir, 'count');
const probe = fileURLToPath(new URL('./card-read-query-probe.cjs', import.meta.url)).replaceAll('\\', '/');
let kit;
try {
  kit = await startKit('card-query-count', { env: {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require="${probe}"`,
    AIGILE_CARD_QUERY_COUNT_FILE: countFile,
    PEOPLE_CHECK_MS: '', // 量正式站的設定，不要測試用的每次都檢查
  } });
  const ok = r => { assert.ok(r.status < 300, JSON.stringify(r)); return r.body; };
  const lead = ok(await kit.call(null, '/api/join', 'POST', { name: 'QueryCountLead', role: 'PO' }));
  const project = ok(await kit.call(lead.token, '/api/projects')).items[0].id;
  const cardId = ok(await kit.call(lead.token, '/api/cards', 'POST', { project, title: 'Query count fixture', requestId: 'query-count-fixture' })).cardId;
  ok(await kit.call(lead.token, `/api/cards/${cardId}`));
  fs.writeFileSync(countFile, '');
  const card = ok(await kit.call(lead.token, `/api/cards/${cardId}`));
  const count = fs.readFileSync(countFile, 'utf8').length;
  assert.equal(card.cardId, cardId);
  assert.ok(Array.isArray(card.log));
  assert.ok(Array.isArray(card.attachments));
  assert.ok(count > 0 && count <= 23, `warm card read used ${count} pool queries (limit 23)`);
  console.log(`card-read-query-count-test: passed (${count} pool queries)`);
} finally {
  if (kit) await kit.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
