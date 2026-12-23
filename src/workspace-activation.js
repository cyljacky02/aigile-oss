// 伺服器確定沒有別的程序在用同一個資料庫時（db.exclusive），才能寫次工作區
export const CLAIM_ACTIVATION_KEY = 'project_claims_activation';
export const LOST_ACTIVATION = 'lost'; // 獨占鎖斷了：對不上任何啟用記錄，寫入一律擋下
export const claimActivationRequested = env => String(env.PROJECT_CLAIM_WRITES ?? '').trim() === '1';
export const workspaceSelectionRequested = env => String(env.WORKSPACE_SELECTION ?? '').trim() === '1';
export const LEGACY_SLUGS = { '預設專案': 'main', '第二專案': 'second' };
export const CODE_RE = /^[A-Z]{2,5}$/;

export function projectCodes(projects, explicit, slugs, historical) {
  const codes = Object.create(null), used = new Set([...Object.values(explicit), ...Object.keys(historical)]);
  projects.forEach(({ id }, index) => {
    if (CODE_RE.test(explicit[id] || '')) {
      codes[id] = explicit[id];
      return;
    }
    const letters = (slugs[id] || LEGACY_SLUGS[id] || '').replace(/[^a-z]/gi, '').toUpperCase();
    const base = letters.length >= 2 ? letters.slice(0, 4) : 'PJ' + String.fromCharCode(65 + index % 26);
    let code = base;
    for (let suffix = 0; used.has(code) && suffix < 26; suffix++) code = base + String.fromCharCode(65 + suffix);
    if (used.has(code)) {
      for (let number = 0; number < 26 ** 3 && used.has(code); number++) {
        code = 'PJ' + String.fromCharCode(65 + Math.floor(number / 676), 65 + Math.floor(number / 26) % 26, 65 + number % 26);
      }
    }
    if (used.has(code)) throw new Error('project code namespace exhausted');
    codes[id] = code;
    used.add(code);
  });
  return codes;
}

export async function activateWorkspaceWrites(db) {
  if (!db.exclusive) throw new Error('PROJECT_CLAIM_WRITES: drain-unproven');
  if (await db.get("SELECT 1 FROM app_settings WHERE key = 'restore_state'")) {
    throw new Error('PROJECT_CLAIM_WRITES: restore-in-progress');
  }
  const projects = await db.all('SELECT id, deleted_at FROM projects WHERE purged_at IS NULL ORDER BY created_at, id');
  const explicit = Object.create(null), slugs = Object.create(null), old = Object.create(null);
  for (const row of await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'pcode:%' OR key LIKE 'pcodeold:%' OR key LIKE 'slug:%'")) {
    const [prefix, id] = [row.key.slice(0, row.key.indexOf(':')), row.key.slice(row.key.indexOf(':') + 1)];
    (prefix === 'slug' ? slugs : prefix === 'pcode' ? explicit : old)[id] = row.value;
  }
  const codes = projectCodes(projects, explicit, slugs, old);
  const ids = new Set(projects.map(project => project.id));
  const claims = new Map();
  function claim(kind, value, id) {
    const key = kind + ':' + value;
    if (claims.has(key) && claims.get(key)[2] !== id) throw new Error('PROJECT_CLAIM_WRITES: reconcile-failed');
    claims.set(key, [kind, value, id]);
  }
  for (const [code, id] of Object.entries(old)) if (ids.has(id) && CODE_RE.test(code)) claim('code', code, id);
  for (const { id } of projects) {
    claim('slug', (slugs[id] || LEGACY_SLUGS[id] || id).toLowerCase(), id);
    claim('slug', id.toLowerCase(), id);
    claim('code', codes[id], id);
  }
  const record = JSON.stringify({ id: crypto.randomUUID(), at: new Date().toISOString(), mode: db.kind === 'postgres' ? 'postgres-lock' : 'node-sqlite-exclusive' });
  const statements = [
    ['UPDATE workspaces SET revision = revision + 1 WHERE id = ?', ['default']],
    ['DELETE FROM project_identity_claims', []],
    ...[...claims.values()].map(args => ['INSERT INTO project_identity_claims (kind, value, project_id) VALUES (?, ?, ?)', args]),
    ...Object.entries(codes).map(([id, code]) => [
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['pcode:' + id, code],
    ]),
    ['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [CLAIM_ACTIVATION_KEY, record]],
  ];
  await db.batch(statements, { restoreLock: 'exclusive' }); // 等進行中的寫入結束；之後的寫入都會看到新的啟用記錄
  return record;
}

export async function workspaceActivationMatches(db, record) {
  return !!record && !!await db.get('SELECT 1 FROM app_settings WHERE key = ? AND value = ?', CLAIM_ACTIVATION_KEY, record);
}
