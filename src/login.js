// 人類登入：邀請連結、裝置、8 位數配對碼、登入碼。
// 「怎麼證明你是誰」是可替換的一層：PROVIDERS 每一種方式只負責把憑證換成「是哪位成員」，
// 成功後一律由 devices.ts 發這台裝置的登入（dv_ 開頭，資料庫只存雜湊）。之後要接公司 SSO（OIDC／SAML），
// 加一個 provider（例如 sso: { verify }）就好，裝置清單、登出、重設登入都不用改。
// AI 的 Token 不經過這裡，維持原樣。
// 再加帳號密碼（人類自己設）與主機救援連結（只救管理員，只能在主機用 npm run admin-rescue 產生）。
import { RESCUE_DEVICE } from './credentials.ts';
import { deviceLabel } from './devices.ts';
import { admissionOf, kindOf, readOnlyOf, rolesOf } from './invite-records.ts';
import { DEVICE_PREFIX } from './sessions.ts';
import { hashPassword, verifyPassword, normUsername, validUsername, PASSWORD_MAX } from './password.js';

const PWD_DEVICE = '帳號密碼登入';
const REAUTH_MS = 10 * 60_000;

import { RESCUE_SCOPE_SQL } from './restore-write-guard.js';

export function registerLogin(d) {
  const { invites, records, reset, names, sessions, creds, attempts, notices, devices, pairs, route, db, ApiError, readJson, randId, newToken, tokenKey, sha256, nowIso, iso, peopleMap, invalidatePeople, setInitialRoles, setInitialReadOnly,
    adminOf, requireHuman, validateName, assertNameFree, newCode, nameOf, createMessage, publicParticipant,
    groupName, directoryEnabled, directoryVerify, directoryAdmission, inviteBatch, inviteProjectSettings, withWorkspaceWrite, restoreSession,
    failLimit = 10, captcha = { on: false } } = d;

  // ---------- 嘗試失敗的限流（配對碼是短數字，要擋猜測） ----------
  const fails = new Map();
  const WINDOW = 10 * 60_000;
  const ipOf = req => req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
  function guard(req) {
    const now = Date.now();
    // 只看這個 IP（不再有「全站失敗太多次全部封鎖」：別人亂試會讓所有人都登不進來）
    const f = fails.get(ipOf(req));
    if (f && now - f.start < WINDOW && f.n >= failLimit) {
      throw new ApiError(429, 'TOO_MANY_ATTEMPTS', '嘗試太多次，請 10 分鐘後再試', { retryAfter: Math.ceil((f.start + WINDOW - now) / 1000) });
    }
  }
  // 同一個 IP 在時間窗內失敗幾次（人機驗證：失敗 captcha.after 次後要驗證）
  const failCount = req => { const f = fails.get(ipOf(req)); return f && Date.now() - f.start < WINDOW ? f.n : 0; };
  const needCaptcha = req => captcha.on && failCount(req) >= captcha.after;
  function failed(req) {
    const now = Date.now();
    const key = ipOf(req), f = fails.get(key);
    if (!f || now - f.start >= WINDOW) fails.set(key, { start: now, n: 1 }); else f.n++;
    if (fails.size > 5000) for (const [k, v] of fails) if (now - v.start >= WINDOW) fails.delete(k); // 過期的清掉，不讓它一直長
  }

  let dummyHash = null; // 帳號不存在時也算一次雜湊，花的時間一樣
  const dummy = async () => (dummyHash ||= await hashPassword(newToken()));

  // ---------- 邀請：打開、接受（建立和管理在 invites.ts） ----------
  const { projectsOf: invitedProjects, roleText, presetsOf } = records;
  const collision = `SELECT 1 FROM participants p LEFT JOIN workspace_members m ON m.workspace_id = ? AND m.participant_id = p.id
      WHERE p.id <> ? AND p.status = 'active' AND p.kind <> 'system'
      AND (LOWER(p.name) = LOWER(?) OR (m.role <> 'removed' AND LOWER(m.display_name) = LOWER(?))) LIMIT 1`; // 接受邀請時跟寫入同一句再查一次
  // 被邀請的人打開連結：有效就給畫面要的資料；失效一律同一句，不分原因
  route('POST', '/api/auth/invite/peek', async ({ req, ctx }) => {
    guard(req);
    const body = await readJson(req);
    const iv = await invites.findUsable(body.token);
    const people = await peopleMap(ctx);
    const admin = adminOf(people);
    if (!iv) { failed(req); return { valid: false }; } // 失效連結不回管理員姓名
    const workspace = await inviteWorkspace(iv), kind = kindOf(iv);
    if (!workspace) return { valid: false };
    if (iv.participant_id) {
      if (!await reset.canReset(workspace.id, iv.created_by, iv.participant_id)) return { valid: false };
    }
    const presets = presetsOf(iv);
    return { valid: true, kind, inviterName: people.get(iv.created_by)?.name || (workspace.id === 'default' ? admin?.name ?? null : null),
      groupName: workspace.name, workspace, name: iv.participant_id && workspace.id === 'default' ? people.get(iv.participant_id)?.name ?? iv.name : iv.name,
      role: roleText(iv), projects: presets.map(({ project }) => ({ id: project, name: nameOf(project) })),
      presets: presets.map(preset => ({ ...preset, name: nameOf(preset.project) })),
      ...(kind === 'directory' ? { directorySession: !!await inviteDirectorySession(req, admissionOf(iv).directory) } : {}),
      expiresAt: iso(iv.expires_at) };
  }, { open: true });

  // ---------- 身分來源（可替換的一層） ----------
  const gone = (msg = '這個邀請連結已失效') => new ApiError(400, 'INVITE_INVALID', msg);
  async function inviteWorkspace(iv) {
    const workspace = await db.get('SELECT id, name FROM workspaces WHERE id = ?', iv.workspace_id || 'default');
    return workspace?.id === 'default' ? { ...workspace, name: await groupName() } : workspace;
  }
  async function inviteDirectorySession(req, recipient) {
    const token = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return null;
    try {
      const { person: p, device } = await sessions.find(token);
      if (p?.status !== 'active' || p.kind !== 'human' || device?.provider !== 'directory') return null;
      await directoryAdmission.checkActor(p, device.provider);
      const identity = await directoryAdmission.linked(p.id);
      return identity?.scope === recipient.scope && identity.directory_id === recipient.id ? p : null;
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }
  async function acceptWorkspaceInvite(iv, body, ctx, req) {
    const workspace = await inviteWorkspace(iv);
    if (!workspace) throw gone();
    return withWorkspaceWrite(workspace.id, () => acceptWorkspaceInviteIn(workspace, iv, body, ctx, req));
  }
  async function acceptWorkspaceInviteIn(workspace, iv, body, ctx, req) {
    const ws = workspace.id, home = ws === 'default', { presets, directory, rejoinId } = admissionOf(iv);
    let actor = null, identity = null;
    if (directory) {
      if (directory.scope !== directoryAdmission.scope) throw gone();
      if (body.directorySession === true) {
        actor = await inviteDirectorySession(req, directory);
      } else {
        identity = await directoryAdmission.verifyIdentity(body, req);
        if (!identity) {
          failed(req);
          throw new ApiError(400, 'LOGIN_FAILED', FAIL_MSG.directory, { captchaRequired: needCaptcha(req) });
        }
        if (identity.id === directory.id) actor = await db.get(`SELECT p.* FROM directory_identities d
          JOIN participants p ON p.id = d.participant_id WHERE d.scope = ? AND d.directory_id = ?`, directory.scope, identity.id);
      }
      if (body.directorySession === true ? !actor : identity.id !== directory.id) {
        throw new ApiError(403, 'INVITE_WRONG_RECIPIENT', '請使用受邀的公司帳號接受邀請');
      }
    } else if (rejoinId || body.account === true) {
      actor = body.code ? await PROVIDERS.code.verify(body) : await PROVIDERS.password.verify(body);
      if (!actor || (rejoinId && actor.id !== rejoinId)) {
        failed(req);
        throw new ApiError(400, 'LOGIN_FAILED', '請使用原本的帳號密碼或登入碼接受邀請', { captchaRequired: needCaptcha(req) });
      }
      await directoryAdmission.checkActor(actor, 'local');
    }
    if (actor && (actor.status !== 'active' || actor.kind !== 'human')) throw new ApiError(403, 'ACCOUNT_DISABLED', '這個帳號無法接受邀請');
    const existing = actor && (home
      ? (actor.workspace_id === 'default' ? { role: actor.workspace_removed_at ? 'removed' : 'member' } : null)
      : await db.get('SELECT role, display_name FROM workspace_members WHERE workspace_id = ? AND participant_id = ?', ws, actor.id));
    if (existing && existing.role !== 'removed') throw new ApiError(409, 'ALREADY_MEMBER', '此帳號已是工作區成員');
    if ((rejoinId && !existing) || (home && actor && !existing)) throw gone();
    const name = home && actor ? actor.name : validateName(body.name || existing?.display_name || actor?.name || iv.name);
    await names.assertFree(name, ws, actor?.id ?? '');
    const anyPassword = [body.username, body.password, body.passwordAgain].some(value => value != null && value !== '');
    const cred = !directory && !actor && anyPassword ? await creds.choose(body) : null;
    const id = actor?.id || randId('p'), selected = presets.map(p => p.project);
    const projects = [...new Set([...(actor?.projects || '').split(',').filter(Boolean), ...selected])].join(',');
    const at = nowIso(), device = await devices.prepare(id, deviceLabel(req), directory ? 'directory' : 'local');
    const preferences = await inviteProjectSettings(id, presets);
    const conditions = ['EXISTS (SELECT 1 FROM invites WHERE id = ? AND token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?)',
      `NOT EXISTS (${collision})`];
    const args = [iv.id, iv.token_hash, Date.now(), ws, actor?.id ?? '', name, name];
    if (selected.length) {
      conditions.push(`(SELECT COUNT(*) FROM projects WHERE workspace_id = ? AND archived = 0 AND deleted_at IS NULL
        AND id IN (${selected.map(() => '?').join(',')})) = ?`);
      args.push(ws, ...selected, selected.length);
    }
    if (actor) {
      conditions.push(`EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active' AND projects = ?${home ? ' AND workspace_removed_at IS NOT NULL' : ''})`);
      args.push(actor.id, actor.projects);
    }
    if (!home) {
      conditions.push("NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND participant_id = ? AND role <> 'removed')");
      args.push(ws, id);
    }
    const statements = [
      ['UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?', [Date.now(), id, iv.id]],
      actor ? [`UPDATE participants SET projects = ?, updated_at = ?, version = version + 1${home ? ', workspace_removed_at = NULL' : ''} WHERE id = ?`,
        [projects, at, id]]
        : [`INSERT INTO participants (id, kind, name, code, token, workspace_id, created_at, updated_at, last_seen_at, projects)
          VALUES (?,'human',?,?,?,?,?,?,?,?)`, [id, name, await newCode(), await tokenKey(newToken()), ws, at, at, Date.now(), projects]],
      ...(!home ? [[`INSERT INTO workspace_members (workspace_id, participant_id, role, display_name) VALUES (?,?,'member',?)
        ON CONFLICT(workspace_id, participant_id) DO UPDATE SET role = 'member', display_name = excluded.display_name`, [ws, id, name]]] : []),
      ...preferences.statements,
      ...device.statements,
    ];
    if (cred) statements.push(['INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?,?,?,?)',
      [id, cred.username, await hashPassword(cred.password), Date.now()]]);
    if (directory && actor) {
      conditions.push(`EXISTS (SELECT 1 FROM directory_identities WHERE participant_id = ? AND scope = ? AND directory_id = ?${identity ? '' : ' AND disabled_at IS NULL'})`);
      args.push(id, directory.scope, directory.id);
      if (identity) statements.push(['UPDATE directory_identities SET confirmed_at = ?, disabled_at = NULL WHERE participant_id = ?', [Date.now(), id]]);
    } else if (directory) {
      statements.push(['INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
        [directory.scope, directory.id, id, identity.displayName, Date.now()]]);
    }
    try {
      await inviteBatch(actor, ws, iv.id, 'workspace.invite_accept',
        { condition: [...conditions, ...preferences.conditions].join(' AND '), args: [...args, ...preferences.args] },
        statements, false, id);
    } catch (error) {
      if (cred && (error.code === '23505' || /unique constraint/i.test(error.message))) await creds.assertFree(cred.username, id);
      if (error.status === 409) {
        if (!await invites.findUsable(body.token)) throw gone();
        await names.assertFree(name, ws, actor?.id ?? '');
      }
      throw error;
    }
    invalidatePeople();
    ctx.people = null;
    const person = (await peopleMap(ctx)).get(id);
    return { participant: { ...person, name, selectedWorkspaceId: ws }, token: device.token, workspace };
  }
  const PROVIDERS = {
    // 邀請連結：新成員加入，或「重設登入」後回到原本的身分
    invite: {
      label: '邀請連結',
      async verify(body, ctx, req) {
        const iv = await invites.findUsable(body.token);
        if (!iv) return null;
        if (iv.admission) return acceptWorkspaceInvite(iv, body, ctx, req);
        const now = Date.now();
        let pid = iv.participant_id, name = iv.name, created = false;
        const proj = invitedProjects(iv);
        if (!pid) {
          name = validateName(body.name ?? iv.name);
          await assertNameFree(name, { projects: proj });
        } else {
          const t = await db.get("SELECT * FROM participants WHERE id = ? AND status = 'active'", pid);
          if (!t) throw gone();
          name = t.name;
        }
        // 選填帳號密碼；三格都空＝不設，填了就要都對（在佔用邀請前檢查，錯了連結還能用）
        const any = [body.username, body.password, body.passwordAgain].some(x => x !== undefined && x !== null && x !== '');
        let cred = null;
        if (any) {
          cred = await creds.choose(body, pid);
        }
        // 先佔用（一次性）：同時按兩次只有一次成功
        if (!await invites.claim(iv, now)) throw gone();
        if (!pid) {
          pid = randId('p');
          const ts = nowIso();
          invalidatePeople();
          const roles = rolesOf(iv);
          try {
            await db.run(`INSERT INTO participants (id, kind, name, role, code, token, token_expires_at, created_at, updated_at, last_seen_at, projects)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`, pid, 'human', name, roles ? Object.values(roles)[0] || '' : iv.role || '', await newCode(), await tokenKey(newToken()), 0, ts, ts, now, proj.join(','));
            await assertNameFree(name, { exceptId: pid, projects: proj });
          } catch (e) {
            // 檢查名稱到建人之間，名稱在同專案被別人用掉 → 刪掉剛建的列並把邀請還回去，換個名稱就能重試
            await db.run('DELETE FROM participants WHERE id = ?', pid).catch(() => {});
            await db.run('UPDATE invites SET used_at = NULL WHERE id = ? AND used_at = ? AND used_by IS NULL', iv.id, now);
            invalidatePeople();
            await assertNameFree(name, { projects: proj });
            throw e;
          }
          await setInitialRoles(pid, roles || Object.fromEntries(proj.map(pj => [pj, iv.role || ''])));
          if (readOnlyOf(iv).length) await setInitialReadOnly(pid, readOnlyOf(iv));
          created = true;
        }
        await db.run('UPDATE invites SET used_by = ? WHERE id = ?', pid, iv.id);
        if (cred) await creds.save(pid, cred.username, cred.password);
        // 通知邀請的管理員「X 已加入」
        invalidatePeople();
        const c2 = {};
        const people = await peopleMap(c2);
        const p = people.get(pid), inviter = people.get(iv.created_by);
        // 非預設工作區沒有跨專案的 all 頻道，復原帳號也未必有共用專案。
        if (inviter && inviter.status === 'active' && (!iv.participant_id || iv.workspace_id === 'default')) {
          const text = created
            ? `[通知] ${name} 已加入（${[roleText(iv), proj.length ? '專案：' + proj.map(nameOf).join('、') : '還沒有專案'].filter(Boolean).join('，')}）`
            : `[通知] ${name} 已用新的邀請連結重新登入`;
          await createMessage(c2, p, { text, requestId: `invite_${iv.id}_${now}`, recipientIds: [inviter.id], project: proj.length === 1 ? proj[0] : 'all' }, { systemNotice: true }).catch(e => console.error('join notice failed:', e.message));
        }
        Object.assign(ctx, c2);
        if (iv.participant_id && iv.workspace_id && iv.workspace_id !== 'default') {
          return { participant: { ...p, name: iv.name, selectedWorkspaceId: iv.workspace_id },
            token: await devices.issue(pid, deviceLabel(req)), workspace: await inviteWorkspace(iv) };
        }
        return p;
      },
    },
    // 8 位數配對碼：已登入的裝置產生，5 分鐘、一次性
    pair: {
      label: '裝置配對',
      verify: body => pairs.redeem(body.code),
    },
    // 登入碼：長期保留、不設期限；換一組或被重設登入後舊的失效
    code: {
      label: '登入碼',
      async verify(body) {
        const code = String(body.code ?? '').trim();
        if (!code || code.startsWith(DEVICE_PREFIX)) return null;
        const { person: p } = await sessions.byToken(code);
        if (!p || p.status !== 'active') return null;
        if (p && p.kind !== 'human') throw new ApiError(400, 'AI_TOKEN', '這是 AI 的 Token，只能給 AI 透過 API 使用，不能登入網頁。請貼你本人的登入碼。');
        return p;
      },
    },
    // 帳號密碼：錯誤只說「帳號或密碼不對」；鎖住時密碼對也不放行
    password: {
      label: '帳號密碼',
      device: PWD_DEVICE,
      notice: 'password_login',
      async verify(body) {
        const u = normUsername(body.username);
        const pw = typeof body.password === 'string' ? body.password : '';
        if (!validUsername(u) || !pw || pw.length > PASSWORD_MAX) { await verifyPassword('x', await dummy()); return null; }
        const n = await attempts.reserve(u); // 先算次數再驗（鎖住或超過次數會直接丟 429）
        const c = await db.get('SELECT * FROM credentials WHERE username = ?', u);
        const ok = await verifyPassword(pw, c?.pwd_hash || await dummy());
        const p = ok && c ? await db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", c.participant_id) : null;
        if (!p) { await attempts.fail(u, n); return null; }
        await attempts.clear(u);
        return p;
      },
    },
    // 主機救援連結：一次性、15 分鐘、只給管理員
    rescue: {
      label: '主機救援連結',
      device: RESCUE_DEVICE,
      notice: 'rescue_login',
      async verify(body, ctx, req) {
        if (!body.token || typeof body.token !== 'string') return null;
        const now = Date.now();
        const row = await db.get('SELECT * FROM rescue_links WHERE token_hash = ?', await sha256(body.token));
        if (!row || row.used_at || row.expires_at <= now) return null;
        const restoring = await restoreSession();
        if (restoring?.by ? restoring.by !== row.participant_id : !adminOf.ids(await peopleMap(ctx)).has(row.participant_id)) return null;
        const r = await db.run(`UPDATE rescue_links SET used_at = ?, used_device = ? WHERE id = ? AND used_at IS NULL
          AND COALESCE((SELECT value FROM app_settings WHERE key = ?), 'generation:') = ${RESCUE_SCOPE_SQL}`,
        now, deviceLabel(req, RESCUE_DEVICE), row.id, 'rescue_scope:' + row.id);
        if (!r.changes) return null;
        return db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", row.participant_id);
      },
    },
  };
  const FAIL_MSG = {
    password: '帳號或密碼不對。',
    rescue: '這個救援連結已失效（15 分鐘、只能用一次）。請聯絡管理員。',
    invite: '這個邀請連結已失效',
    pair: '配對碼不對或已過期，請在已登入的裝置重新產生',
    code: '登入碼無效。請確認是從同一個網站（網址相同）複製的。',
    directory: '公司帳號或密碼不對。',
  };
  async function reauthCredential(me) {
    if (me.loginProvider === 'directory') return null;
    const credential = await creds.read(me.id);
    if (!credential) throw new ApiError(403, 'PASSWORD_REQUIRED', '請先設定登入密碼');
    return credential;
  }
  function requireReauthDevice(me) {
    if (!me.deviceId) throw new ApiError(403, 'DEVICE_REQUIRED', '請在已登入的瀏覽器再次驗證');
  }
  async function requireReauth(me) {
    requireHuman(me);
    await reauthCredential(me);
    requireReauthDevice(me);
    const now = Date.now();
    if (!(await db.get(`SELECT 1 FROM devices WHERE id = ? AND participant_id = ? AND revoked_at IS NULL
      AND expires_at > ? AND reauth_at > ?`, me.deviceId, me.id, now, now - REAUTH_MS))) {
      throw new ApiError(403, 'REAUTH_REQUIRED', '請先在這台裝置再次驗證身分');
    }
  }
  route('POST', '/api/auth/reauth', async ({ me, ctx, req }) => {
    requireHuman(me);
    const cred = await reauthCredential(me);
    requireReauthDevice(me);
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const actor = me.loginProvider === 'directory'
      ? await directoryVerify(body, req)
      : await PROVIDERS.password.verify({ username: cred.username, password: body.password }, ctx, req);
    if (actor?.id !== me.id) {
      failed(req);
      throw new ApiError(400, 'WRONG_PASSWORD', FAIL_MSG.password, { captchaRequired: needCaptcha(req) });
    }
    const now = Date.now();
    const { changes } = await db.run('UPDATE devices SET reauth_at = ? WHERE id = ? AND participant_id = ? AND revoked_at IS NULL AND expires_at > ?',
      now, me.deviceId, me.id, now);
    if (!changes) throw new ApiError(403, 'DEVICE_REQUIRED', '裝置登入已失效');
    return { ok: true, reauthUntil: iso(now + REAUTH_MS) };
  });
  // 本機帳號自行連結公司身分：兩邊的密碼都要驗過，所以不需要管理員代辦
  route('POST', '/api/me/directory-identity', async ({ me, req }) => {
    requireHuman(me);
    if (!directoryEnabled) throw new ApiError(404, 'NOT_FOUND', '沒有啟用公司登入');
    await requireReauth(me);
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const identity = await directoryAdmission.verifyIdentity(body, req);
    if (!identity) {
      failed(req);
      throw new ApiError(400, 'LOGIN_FAILED', FAIL_MSG.directory, { captchaRequired: needCaptcha(req) });
    }
    return directoryAdmission.link(me, { id: me.id }, identity);
  });
  route('POST', '/api/auth/:method', async ({ req, params, ctx }) => {
    const restoring = await restoreSession();
    const suspended = () => new ApiError(503, 'RESTORE_IN_PROGRESS', '資料還原中，僅匯入的操作者能登入');
    if (restoring && !['password', 'directory', 'rescue'].includes(params.method)) throw suspended();
    const prov = Object.hasOwn(PROVIDERS, params.method) ? PROVIDERS[params.method]
      : params.method === 'directory' && directoryEnabled ? { verify: (body, _ctx, request) => directoryVerify(body, request, restoring?.by), device: '公司登入' } : null;
    if (!prov) throw new ApiError(404, 'NOT_FOUND', '沒有這種登入方式');
    guard(req);
    const body = await readJson(req);
    if (needCaptcha(req)) await captcha.verify(body.turnstileToken, req);
    const verified = await prov.verify(body, ctx, req);
    if (params.method === 'invite' && verified?.workspace) {
      return { token: verified.token, participant: publicParticipant(verified.participant, await peopleMap(ctx)), workspace: verified.workspace };
    }
    const p = verified;
    if (!p) { failed(req); throw new ApiError(400, params.method === 'invite' ? 'INVITE_INVALID' : params.method === 'rescue' ? 'RESCUE_INVALID' : 'LOGIN_FAILED', FAIL_MSG[params.method], { captchaRequired: needCaptcha(req) }); }
    if (restoring && p.id !== restoring.by) throw suspended();
    if (params.method === 'rescue') await creds.signOutOthers(p.id, null); // 救援＝帳號可能被別人拿走：先把別人的登入全部收掉
    const label = deviceLabel(req, prov.device);
    const token = await devices.issue(p.id, label, params.method === 'directory' ? 'directory' : 'local');
    if (prov.notice) await notices.add(p.id, prov.notice, label).catch(e => console.error('notice failed:', e.message));
    return { token, participant: publicParticipant(p, await peopleMap(ctx)) };
  }, { open: true });

  return { methods: Object.keys(PROVIDERS), requireReauth };
}
