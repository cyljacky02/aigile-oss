// 進度只適用於同一個讀者、工作區、專案與資料類別。每頁重新查權限，不靠游標授權。
export async function projectQuery({ url, me, projectsOf, workspaceOf, ApiError }, stream) {
  const q = url.searchParams, project = q.get("project");
  const allowed = ["scope", "project", "limit", "cursor", "brief"];
  if (q.get("scope") !== "project" || !project || project === "mine" ||
      [...q.keys()].some(k => !allowed.includes(k) || q.getAll(k).length !== 1)) {
    throw new ApiError(400, "INVALID_REQUEST", "專案查詢須指定單一專案，不能混用其他篩選條件");
  }
  if (!projectsOf(me).includes(project)) throw new ApiError(404, "NOT_FOUND", "找不到這個專案");

  // 不把全站流水號當成可見筆數，也別讓客戶端誤改分頁位置。
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256",
    bytes.encode(JSON.stringify([me.token, me.id, workspaceOf(me), project, stream]))), "AES-GCM", false, ["encrypt", "decrypt"]);
  async function encode(state) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes.encode(JSON.stringify(state)));
    return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
  }
  let state = {};
  if (q.has("cursor")) {
    try {
      const raw = Uint8Array.from(atob(q.get("cursor")), c => c.charCodeAt(0));
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
      state = JSON.parse(new TextDecoder().decode(data));
    } catch {
      throw new ApiError(400, "INVALID_CURSOR", "專案查詢游標無效，請重新讀取基準");
    }
  }
  return { project, state, encode };
}

export async function projectMessages({ db, scope, limit }, { project, state, encode }) {
  // 依訊息序號向前，首頁固定本輪上界；翻頁途中的新訊息留在下一輪。
  const { after = 0, upper, read = 0, latest } = state;
  const rows = await db.all(`SELECT *, COUNT(*) OVER () AS remaining, MAX(seq) OVER () AS last_seq,
    MAX(created_at) OVER () AS latest FROM messages WHERE project = ? AND seq > ?
    ${upper ? "AND seq <= ?" : ""} AND ${scope.sql} ORDER BY seq LIMIT ?`,
  project, after, ...(upper ? [upper] : []), ...scope.args, limit);
  const total = read + Number(rows[0]?.remaining || 0), complete = total === read + rows.length;
  const lastUpdatedAt = rows[0]?.latest || latest || null;
  const nextCursor = await encode({ after: rows.at(-1)?.seq ?? after, latest: lastUpdatedAt,
    ...(!complete ? { read: read + rows.length, upper: rows[0].last_seq, baseline: state.baseline ?? !state.after } : {}) });
  return { rows, page: { scope: "project", project, phase: (state.baseline ?? state.after === undefined) ? "baseline" : "updates",
    total, read: read + rows.length, lastUpdatedAt, complete, hasMore: !complete, nextCursor } };
}

export async function projectCards({ db, ApiError, where, args, limit }, { project, state, encode }) {
  // 分頁和核對數量使用同一份可見範圍與同一次 SQL 快照。
  const { offset = 0, since, log = 0 } = state;
  // 同一毫秒可能再修改較舊的卡；只比 seq 會漏掉。用該次變動的紀錄區分，
  // 不能把純留言（沒有改卡）當成狀態更新。
  const logAtUpdate = `(SELECT MAX(id) FROM card_log WHERE card_seq = cards.seq AND at = cards.updated_at)`;
  if (since) {
    where.push(`(updated_at > ? OR (updated_at = ? AND ${logAtUpdate} > ?))`);
    args.push(since, since, log);
  }
  const rows = await db.all(`SELECT *, COUNT(*) OVER () AS page_total, SUM(version) OVER () AS page_versions,
    SUM(seq) OVER () AS page_ids, MAX(${logAtUpdate}) OVER () AS page_log,
    MAX(updated_at) OVER () AS latest FROM cards WHERE ${where.join(" AND ")}
    ORDER BY updated_at DESC, seq DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const total = Number(rows[0]?.page_total || 0), lastUpdatedAt = rows[0]?.latest || since || null;
  const stamp = [total, rows[0]?.page_versions, rows[0]?.page_ids, lastUpdatedAt].join(":");
  if (offset && state.stamp !== stamp) throw new ApiError(409, "PROJECT_CHANGED", "分頁期間卡片有變動，請重新讀取基準");
  const read = offset + rows.length, complete = read === total;
  const nextCursor = await encode(complete
    ? { since: lastUpdatedAt, log: rows[0]?.page_log || log }
    : { offset: read, stamp, since, log });
  return { rows, page: { scope: "project", project, phase: since === undefined ? "baseline" : "updates",
    total, read, lastUpdatedAt, complete, hasMore: !complete, nextCursor } };
}
