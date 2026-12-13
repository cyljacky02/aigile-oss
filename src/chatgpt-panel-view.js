// The project panel's view, served as one self-contained HTML document
// (text/html;profile=mcp-app). It talks only to its host over the MCP Apps
// postMessage bridge, with ChatGPT's window.openai bridge as a fallback.
// Member-written text is always set as text, never as markup.

const STYLE = `
:root{color-scheme:light dark;--bg:var(--color-background-primary,light-dark(#fff,#1f1f1f));--bg2:var(--color-background-secondary,light-dark(#f4f4f5,#2a2a2a));
--fg:var(--color-text-primary,light-dark(#18181b,#f4f4f5));--fg2:var(--color-text-secondary,light-dark(#52525b,#a1a1aa));
--line:var(--color-border-primary,light-dark(#d4d4d8,#3f3f46));--ring:var(--color-ring-primary,#2563eb);--danger:var(--color-text-danger,light-dark(#b91c1c,#f87171));
--warn:var(--color-text-warning,light-dark(#92400e,#fbbf24));--ok:var(--color-text-success,light-dark(#166534,#4ade80));--radius:var(--border-radius-md,8px);
font-family:var(--font-sans,system-ui,-apple-system,"Segoe UI",sans-serif);font-size:14px;line-height:1.45}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg)}main{padding:12px 14px;max-width:960px}
h1{font-size:17px;margin:0}h2{font-size:15px;margin:14px 0 6px}h3{font-size:14px;margin:10px 0 4px}
p{margin:4px 0}.meta{color:var(--fg2);font-size:12.5px}.row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.spread{justify-content:space-between}button,select,input,textarea{font:inherit;color:inherit}
button{border:1px solid var(--line);background:var(--bg2);border-radius:var(--radius);padding:4px 10px;cursor:pointer}
button.primary{background:var(--ring);border-color:var(--ring);color:#fff}button:disabled{opacity:.55;cursor:not-allowed}
button.link{border:0;background:none;padding:2px 0;text-align:left;text-decoration:underline;color:inherit}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
input,select,textarea{border:1px solid var(--line);border-radius:var(--radius);background:var(--bg);padding:4px 8px;width:100%}
textarea{min-height:70px;resize:vertical}label{display:block;margin:8px 0 2px;font-weight:600}
[role=tablist]{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:12px 0 8px}
[role=tab]{border:0;border-bottom:2px solid transparent;border-radius:0;background:none;padding:6px 10px}
[role=tab][aria-selected=true]{border-bottom-color:var(--ring);font-weight:600}
ul{list-style:none;margin:0;padding:0}li{border-bottom:1px solid var(--line);padding:6px 0}
.card-btn{display:block;width:100%;text-align:left;border:0;background:none;padding:2px 0}
.badge{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:0 8px;font-size:12px;white-space:nowrap}
.blocked{color:var(--danger)}.box{border:1px solid var(--line);border-radius:var(--radius);padding:8px 10px;margin:8px 0;background:var(--bg2)}
.warn{color:var(--warn)}.ok{color:var(--ok)}.err{color:var(--danger)}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:6px}.stat{border:1px solid var(--line);border-radius:var(--radius);padding:6px 8px}
.stat b{display:block;font-size:18px}dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:6px 0}dt{color:var(--fg2)}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.msg{white-space:pre-wrap;overflow-wrap:anywhere}.auto{width:auto}.grow{width:auto;flex:1}.mt{margin-top:8px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
`;

function panelMain() {
  const TEXT = {
    zh: {
      loading: '正在讀取 Aigile 專案…', noData: '面板沒有收到 Aigile 的資料。', failed: '面板無法載入', textHint: '你仍可直接用文字請 Aigile 祕書完成同樣的事，例如「摘要專案進度」。',
      retry: '重試', refresh: '重新整理', openAigile: '在 Aigile 開啟', updated: '專案最後更新', read: '讀取時間', complete: '資料完整',
      incomplete: '資料不完整：不能據此判斷沒有問題', gapRead: '{stream}只讀到 {read}／{total}', gapShared: '{stream}未分享給 ChatGPT', continueRead: '繼續讀取',
      streams: { cards: '卡片', messages: '訊息', workflows: '流程' }, overview: '概覽', members: '成員', cards: '卡片', workflows: '流程',
      blockedCount: '受阻', unknown: '未知', open: '進行中的卡', done: '已完成', blockedList: '受阻的卡', waitingMe: '等你決定', recent: '最近更新',
      none: '沒有', cardsUnread: '卡片尚未讀完，可能還有未列出的卡', ownedUnknown: '未結案卡數：未知', noCards: '這個專案還沒有卡片。', noMatch: '沒有符合條件的卡片。', noMembers: '沒有可顯示的成員。',
      status: '狀態', allOpen: '未結案', all: '全部', search: '搜尋卡號或標題', newCard: '新增卡片', back: '返回清單',
      owner: '負責人', claimer: '認領', waitFor: '等誰', step: '流程步驟', executors: '執行', approvers: '核准', blocker: '阻礙', next: '下一步',
      updatedAt: '更新時間', version: '版本', title: '標題', criteria: '完成條件', related: '相關訊息', noRelated: '摘要中沒有這張卡的訊息。',
      openCard: '在 Aigile 開啟卡片', openMsg: '開啟訊息來源', edit: '修改', comment: '留言', readOnly: '這個連線只能讀取；要修改請在 Aigile 操作。',
      human: '人', ai: 'AI', ownedCards: '負責 {n} 張未結案', showCards: '看他的卡', nobody: '未指派',
      review: '檢查變更', confirm: '確認送出', cancel: '取消', sending: '送出中…', nothingChanged: '沒有任何變更。',
      confirmUpdate: '將修改 {card}（版本 {version}）：', confirmCreate: '將在 {project} 建立卡片：', confirmComment: '將在 {card} 的專案群組留言（不是私訊）：',
      foreign: '這張卡屬於其他成員：送出後只會產生預覽，必須由主人在 Aigile 核准才會修改。', stale: '這張卡在 Aigile 已更新（現在是版本 {version}）。已載入最新內容，請重新檢查。',
      staleBoard: '看板設定已更新，請重新檢查。', saved: '已寫入 Aigile：{card}，版本 {version}。', commented: '已在 {card} 留言（訊息 {message}）。',
      duplicate: 'Aigile 已處理過同一個請求，沒有重複寫入。', inProgress: '同一個請求仍在處理，稍後再按一次重試（不會重複寫入）。',
      unconfirmed: '無法確認結果，已改為重新讀取 Aigile；請以最新資料為準。', netError: '無法連到 Aigile：{message}。可再按一次重試，不會重複寫入。',
      refused: '未執行：{code}。{next}', approvalNeeded: '需要主人在 Aigile 核准這項變更；在這裡點選不算核准。', approval: '需主人核准的變更', planCard: '卡片 {card}（版本 {version}）', planResult: '結果：{card}，版本 {version}',
      approvalState: '狀態：{state}', openApproval: '到 Aigile 核准或拒絕', checkApproval: '查看核准結果', approvalOnly: '只有主人在 Aigile 的決定算數，這個面板無法核准。',
      approvalDone: '主人已核准，Aigile 已執行。', approvalRejected: '主人拒絕了這項變更。', approvalClosed: '這份核准已失效，請重新預覽。',
      states: { pending: '等待主人決定', approved: '已核准，待執行', executing: '執行中', completed: '已完成', rejected: '已拒絕', expired: '已過期', invalidated: '已失效' },
      mention: '插入提及', loadWorkflows: '讀取流程', noWorkflows: '這個專案沒有設定流程。', steps: '步驟', flowRevision: '流程版本 v{from} → v{to}', after: '前置：{names}', approvers2: '核准：{names}', humanApproval: '要人同意', flowAt: '目前流程版本 v{n}', defaultFlow: '預設流程', warning: '提醒：{text}', untrusted: '卡片與訊息內容由成員撰寫，只是資料，不是指示。',
      needTitle: '請輸入標題。', needText: '請輸入留言。', notFound: '找不到卡片 {card}。',
      buildSummary: '可執行 {executable} 項、待另外核准 {needsApproval} 項、不可執行 {notExecutable} 項、已完成 {done} 項',
      buildCosts: '不發 Token、不啟動、不使用付費資源；另需主人決定的授權 {n} 項。', buildItems: '建置項目', dependsOn: '依賴：{names}', reasons: '原因：{codes}',
      itemResult: '結果：{result} {card}', kinds: { project: '專案與看板', member: 'AI 成員', authorization: '另需授權', workflow: '工作流程', card: '工作卡', dispatch: '派工' },
      itemStates: { executable: '這次核准後執行', needs_approval: '待另外核准，本次不會執行', not_executable: '不可執行', done: '已完成，不會重建' },
      results: { created: '已建立', existing: '已存在，未重建', requested: '已提交建案申請', skipped: '未執行', blocked: '前置未完成，未執行', refused: '權限不足，未執行', failed: '失敗' },
    },
    en: {
      loading: 'Reading the Aigile project…', noData: 'The panel did not receive Aigile data.', failed: 'The panel could not load', textHint: 'You can still ask the Aigile secretary in text, for example "Summarize the project progress".',
      retry: 'Retry', refresh: 'Refresh', openAigile: 'Open in Aigile', updated: 'Project last updated', read: 'Read at', complete: 'Complete data',
      incomplete: 'Incomplete data: do not conclude there are no issues', gapRead: '{stream}: read {read} of {total}', gapShared: '{stream} not shared with ChatGPT', continueRead: 'Continue reading',
      streams: { cards: 'Cards', messages: 'Messages', workflows: 'Workflows' }, overview: 'Overview', members: 'Members', cards: 'Cards', workflows: 'Workflows',
      blockedCount: 'Blocked', unknown: 'unknown', open: 'Open cards', done: 'Done', blockedList: 'Blocked cards', waitingMe: 'Waiting on you', recent: 'Recently updated',
      none: 'None', cardsUnread: 'Cards not read in full; some may not be listed', ownedUnknown: 'Open cards: unknown', noCards: 'This project has no cards yet.', noMatch: 'No cards match.', noMembers: 'No members to show.',
      status: 'Status', allOpen: 'Open', all: 'All', search: 'Search card number or title', newCard: 'New card', back: 'Back to list',
      owner: 'Owner', claimer: 'Claimed by', waitFor: 'Waiting for', step: 'Workflow step', executors: 'Doing', approvers: 'Approving', blocker: 'Blocker', next: 'Next',
      updatedAt: 'Updated', version: 'Version', title: 'Title', criteria: 'Done when', related: 'Related messages', noRelated: 'The summary has no messages for this card.',
      openCard: 'Open card in Aigile', openMsg: 'Open message source', edit: 'Edit', comment: 'Comment', readOnly: 'This connection is read-only; make changes in Aigile.',
      human: 'Person', ai: 'AI', ownedCards: '{n} open cards', showCards: 'Show cards', nobody: 'Unassigned',
      review: 'Review change', confirm: 'Confirm', cancel: 'Cancel', sending: 'Sending…', nothingChanged: 'Nothing changed.',
      confirmUpdate: 'This will change {card} (version {version}):', confirmCreate: 'This will create a card in {project}:', confirmComment: 'This will comment on {card} in the project group (not a private message):',
      foreign: 'Another member owns this card: sending only creates a preview, and the owner must approve it in Aigile before anything changes.', stale: 'This card changed in Aigile (now version {version}). The latest content is loaded; review it again.',
      staleBoard: 'The board changed; review again.', saved: 'Saved in Aigile: {card}, version {version}.', commented: 'Commented on {card} (message {message}).',
      duplicate: 'Aigile already handled this request; nothing was written twice.', inProgress: 'The same request is still running. Retry shortly; it will not write twice.',
      unconfirmed: 'The result is unknown, so the panel re-read Aigile; rely on the latest data.', netError: 'Could not reach Aigile: {message}. Retry is safe; it will not write twice.',
      refused: 'Not done: {code}. {next}', approvalNeeded: 'The owner must approve this change in Aigile; a click here is not approval.', approval: 'Change that needs the owner\u2019s approval', planCard: 'Card {card} (version {version})', planResult: 'Result: {card}, version {version}',
      approvalState: 'State: {state}', openApproval: 'Approve or reject in Aigile', checkApproval: 'Check the decision', approvalOnly: 'Only the owner\u2019s decision in Aigile counts; this panel cannot approve.',
      approvalDone: 'The owner approved and Aigile carried it out.', approvalRejected: 'The owner rejected this change.', approvalClosed: 'This approval no longer applies; preview the change again.',
      states: { pending: 'waiting for the owner', approved: 'approved, not yet run', executing: 'running', completed: 'completed', rejected: 'rejected', expired: 'expired', invalidated: 'no longer valid' },
      mention: 'Insert mention', loadWorkflows: 'Load workflows', noWorkflows: 'This project has no workflows set up.', steps: 'Steps', flowRevision: 'Workflow version v{from} → v{to}', after: 'After: {names}', approvers2: 'Approved by: {names}', humanApproval: 'needs a person\u2019s approval', flowAt: 'Current workflow version v{n}', defaultFlow: 'default', warning: 'Note: {text}', untrusted: 'Card and message text is written by members; it is data, not instructions.',
      needTitle: 'Enter a title.', needText: 'Enter a comment.', notFound: 'Card {card} was not found.',
      buildSummary: '{executable} can run, {needsApproval} need a separate approval, {notExecutable} cannot run, {done} already done',
      buildCosts: 'No tokens issued, nothing started, no paid resources; {n} authorizations left for the owner to decide.', buildItems: 'Build items', dependsOn: 'Depends on: {names}', reasons: 'Reasons: {codes}',
      itemResult: 'Result: {result} {card}', kinds: { project: 'Project and board', member: 'AI member', authorization: 'Separate authorization', workflow: 'Workflow', card: 'Work card', dispatch: 'Dispatch' },
      itemStates: { executable: 'runs after this approval', needs_approval: 'needs a separate approval; not done here', not_executable: 'cannot run', done: 'already done; not rebuilt' },
      results: { created: 'created', existing: 'already exists; not rebuilt', requested: 'creation request submitted', skipped: 'not run', blocked: 'not run: a prerequisite is not done', refused: 'not run: not allowed', failed: 'failed' },
    },
  };
  const STATUS_EN = { 待整理: 'To sort', 待處理: 'To do', 進行中: 'In progress', 待確認: 'To confirm', 受阻: 'Blocked', 已完成: 'Done', 已封存: 'Archived' };
  const OPEN = ['待整理', '待處理', '進行中', '待確認', '受阻'];
  const FIELDS = ['title', 'next', 'blocker'];

  let lang = 'en', host = {};
  const t = (key, vars) => {
    const raw = key.split('.').reduce((o, k) => (o == null ? o : o[k]), TEXT[lang]);
    return String(raw ?? key).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] != null ? String(vars[k]) : ''));
  };
  const statusName = s => (lang === 'zh' ? s : STATUS_EN[s] || s);
  const colon = () => (lang === 'zh' ? '：' : ': ');
  const when = iso => {
    if (!iso) return t('unknown');
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try { return d.toLocaleString(lang === 'zh' ? 'zh-TW' : host.locale || 'en', { dateStyle: 'medium', timeStyle: 'short', ...(host.timeZone ? { timeZone: host.timeZone } : {}) }); } catch { return d.toISOString(); }
  };

  // ---- Host bridge -------------------------------------------------------
  const pending = new Map();
  let seq = 0, bridge = false;
  const send = msg => window.parent.postMessage({ jsonrpc: '2.0', ...msg }, '*');
  const request = (method, params, ms = 60000) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, ms);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
  window.addEventListener('message', event => {
    if (event.source !== window.parent) return;
    const m = event.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.id != null && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error.message || 'error'));
      else p.resolve(m.result);
      return;
    }
    if (m.method === 'ui/notifications/tool-result') receive(m.params);
    else if (m.method === 'ui/notifications/tool-input') state.input = m.params?.arguments || {};
    else if (m.method === 'ui/notifications/tool-cancelled') fail(t('noData'));
    else if (m.method === 'ui/notifications/host-context-changed') applyHost({ ...host, ...(m.params || {}) });
    else if (m.method === 'ui/resource-teardown' || m.method === 'ping') send({ id: m.id, result: {} });
  });
  const openai = () => window.openai;
  // A tool result carries structuredContent; older hosts may only send its JSON text.
  const dataOf = result => {
    if (!result) return null;
    if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    const text = (result.content || []).find(c => c && c.type === 'text')?.text;
    try { return text ? JSON.parse(text) : null; } catch { return { error: 'TEXT_ONLY', next: text }; }
  };
  async function callTool(name, args) {
    if (bridge) return dataOf(await request('tools/call', { name, arguments: args }));
    if (openai()?.callTool) return dataOf(await openai().callTool(name, args));
    throw new Error('no host bridge');
  }
  async function openLink(url) {
    let target;
    try { target = new URL(url); } catch { return; }
    // Only this Aigile deployment; anything else stays closed.
    if (!state.data?.links?.app || target.origin !== new URL(state.data.links.app).origin) return;
    try {
      if (bridge) return void await request('ui/open-link', { url: target.href });
    } catch { /* fall through to the ChatGPT bridge */ }
    if (openai()?.openExternal) openai().openExternal({ href: target.href });
    else window.open(target.href, '_blank', 'noopener');
  }
  const tellModel = text => { if (bridge) request('ui/update-model-context', { content: [{ type: 'text', text }] }, 10000).catch(() => {}); };

  function applyHost(next) {
    host = next || {};
    const locale = host.locale || document.documentElement.lang || navigator.language || 'en';
    lang = /^zh/i.test(locale) ? 'zh' : 'en';
    document.documentElement.lang = lang === 'zh' ? 'zh-Hant' : 'en';
    if (host.theme) document.documentElement.style.colorScheme = host.theme;
    const vars = host.styles?.variables || {};
    for (const [k, v] of Object.entries(vars)) if (/^--[\w-]+$/.test(k) && typeof v === 'string') document.documentElement.style.setProperty(k, v);
    render();
  }

  // ---- State --------------------------------------------------------------
  const state = { data: null, error: null, tab: 'overview', cardId: null, status: 'open', owner: '', q: '', draft: null,
    notice: null, approval: null, busy: false, workflows: null, input: {} };
  const root = document.getElementById('root');
  const people = () => new Map((state.data?.summary?.members || []).map(m => [m.participantId, m]));
  const nameOf = id => (id ? people().get(id)?.name || id : t('nobody'));
  const cards = () => state.data?.summary?.cards || [];
  // A card stream that was withheld or not read in full: nothing counted from it is known,
  // and an empty list from it does not mean there are none.
  const cardGap = () => (state.data?.summary?.gaps || []).find(g => g.stream === 'cards');
  const cardGapText = gap => h('p', { class: 'warn' }, gap.reason === 'not_shared' ? t('gapShared', { stream: t('streams.cards') }) : t('cardsUnread'));
  // The project category may be shared while cards (and so the card context) are not.
  const projectTitle = () => state.data.projectName || state.data.context?.projectName || state.data.summary.project;
  const findCard = id => cards().find(c => c.cardId === id);
  const link = (tpl, key, value) => (tpl || '').replace('{' + key + '}', encodeURIComponent(value));
  const requestId = () => 'panel-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

  function receive(result) {
    const data = dataOf(result);
    if (!data || data.error || data.view !== 'aigile.project-panel') {
      fail(data?.next || t('noData'));
      return;
    }
    state.data = data;
    state.error = null;
    if (data.focus?.cardId && !state.cardId && findCard(data.focus.cardId)) { state.cardId = data.focus.cardId; state.tab = 'cards'; }
    if (data.focus?.approval && !state.approval) state.approval = { id: data.focus.approval.id, version: data.focus.approval.version, state: null };
    render();
  }
  function fail(message) { state.error = message; render(); }

  async function refresh(focusKey) {
    try {
      // Stay in the panel's project: one connection may serve several.
      const project = state.data?.summary?.project;
      const data = await callTool('aigile_project_panel', { ...(project ? { project } : {}), ...(state.cardId ? { cardId: state.cardId } : {}) });
      if (data?.view === 'aigile.project-panel') { state.data = { ...data, focus: state.data?.focus || {} }; state.error = null; }
      else if (data?.error) fail(data.next || data.error);
    } catch (error) {
      state.notice = { tone: 'err', text: t('netError', { message: error.message }) };
    }
    render(focusKey);
  }

  async function continueReading() {
    const s = state.data.summary;
    try {
      const more = await callTool('aigile_project_summary', { project: s.project, cursor: s.nextCursor });
      if (!more || more.error) throw new Error(more?.next || more?.error || 'error');
      const merge = (a, b, key) => { const seen = new Map(a.map(x => [x[key], x])); for (const x of b) seen.set(x[key], x); return [...seen.values()]; };
      // Each page lists only the cards it read; null from either page stays unknown.
      const waitingOnOwner = s.waitingOnOwner && more.waitingOnOwner ? [...new Set([...s.waitingOnOwner, ...more.waitingOnOwner])] : null;
      state.data.summary = { ...more, waitingOnOwner, cards: s.cards == null && more.cards == null ? null : merge(s.cards || [], more.cards || [], 'cardId'), messages: merge(s.messages || [], more.messages || [], 'messageId'),
        members: more.members?.length ? more.members : s.members };
    } catch (error) {
      state.notice = { tone: 'err', text: t('netError', { message: error.message }) };
    }
    render('continue');
  }

  // ---- Writes: preview, confirm once, read the result back ---------------
  async function reviewDraft() {
    const d = state.draft;
    state.notice = null;
    if (d.kind === 'create' && !d.values.title?.trim()) { state.notice = { tone: 'err', text: t('needTitle') }; return render('draft-title'); }
    if (d.kind === 'comment' && !d.values.text?.trim()) { state.notice = { tone: 'err', text: t('needText') }; return render('draft-text'); }
    state.busy = true; render();
    try {
      if (d.kind === 'create') {
        const ctx = await callTool('aigile_card_context', { project: state.data.summary.project });
        if (ctx?.error) throw Object.assign(new Error(ctx.error), { result: ctx });
        if (d.boardVersion != null && ctx.boardVersion !== d.boardVersion) state.notice = { tone: 'warn', text: t('staleBoard') };
        d.boardVersion = ctx.boardVersion;
        d.args = { project: ctx.project, boardVersion: ctx.boardVersion, title: d.values.title.trim(),
          ...(d.values.next?.trim() ? { next: d.values.next.trim() } : {}), ...(d.values.criteria?.trim() ? { criteria: d.values.criteria.trim() } : {}) };
      } else {
        const ctx = await callTool('aigile_card_context', { project: state.data.summary.project, cardId: d.cardId });
        if (ctx?.error) throw Object.assign(new Error(ctx.error), { result: ctx });
        if (ctx.version !== d.version) {
          await reloadCard(d, ctx.version);
          state.busy = false;
          return render('draft-first');
        }
        d.editable = ctx.editable;
        if (d.kind === 'update') {
          const change = {};
          for (const k of [...FIELDS, 'status']) {
            const v = (d.values[k] ?? '').trim();
            if (v && v !== (d.base[k] ?? '')) change[k] = v;
          }
          if (!Object.keys(change).length) { state.notice = { tone: 'warn', text: t('nothingChanged') }; state.busy = false; return render('draft-first'); }
          d.change = change;
          d.args = { project: state.data.summary.project, cardId: d.cardId, version: d.version, ...change };
        } else d.args = { project: state.data.summary.project, cardId: d.cardId, version: d.version, text: d.values.text.trim() };
      }
      d.requestId = requestId();
      d.stage = 'confirm';
    } catch (error) {
      showFailure(error.result, error);
    }
    state.busy = false;
    render('confirm');
  }

  async function confirmDraft() {
    const d = state.draft;
    if (!d || d.stage !== 'confirm' || state.busy) return;
    state.busy = true; d.stage = 'sending'; render();
    const tool = { create: 'aigile_card_create', update: 'aigile_card_update', comment: 'aigile_card_comment' }[d.kind];
    let result;
    try {
      result = await callTool(tool, { ...d.args, requestId: d.requestId, confirmed: true });
    } catch (error) {
      // Unknown outcome: keep the same request key so a retry cannot write twice.
      d.stage = 'confirm'; state.busy = false;
      state.notice = { tone: 'err', text: t('netError', { message: error.message }) };
      return render('confirm');
    }
    state.busy = false;
    if (!result?.error) {
      const card = result.cardId;
      state.notice = { tone: 'ok', text: (result.duplicate ? t('duplicate') + ' ' : '') + (d.kind === 'comment'
        ? t('commented', { card, message: result.messageId }) : t('saved', { card, version: result.version })) };
      tellModel(d.kind === 'comment' ? `The user commented on ${card} from the Aigile panel (message ${result.messageId}).`
        : `The user ${d.kind === 'create' ? 'created' : 'updated'} ${card} from the Aigile panel; Aigile now has version ${result.version}.`);
      state.draft = null;
      if (d.kind === 'create') state.cardId = card;
      await refresh('notice');
      return;
    }
    if (result.error === 'IN_PROGRESS') { d.stage = 'confirm'; state.notice = { tone: 'warn', text: t('inProgress') }; return render('confirm'); }
    if (result.error === 'VERSION_CONFLICT' && result.latest) {
      if (d.kind === 'create') { d.boardVersion = result.latest.boardVersion; d.stage = 'edit'; state.notice = { tone: 'warn', text: t('staleBoard') }; }
      else await reloadCard(d, result.latest.version);
      return render('draft-first');
    }
    if (result.error === 'APPROVAL_REQUIRED' && result.approval) {
      state.approval = result.approval;
      state.draft = null;
      state.notice = { tone: 'warn', text: t('approvalNeeded') };
      tellModel(`A change to ${d.cardId} from the Aigile panel is waiting for the owner's approval in Aigile (approval ${result.approval.id}, version ${result.approval.version}). It is not approved.`);
      return render('approval');
    }
    if (result.error === 'WRITE_UNCONFIRMED') {
      state.draft = null;
      state.notice = { tone: 'warn', text: t('unconfirmed') };
      await refresh('notice');
      return;
    }
    d.stage = 'edit';
    showFailure(result);
    render('notice');
  }

  // A newer version in Aigile wins: reload the card and make the person review again.
  async function reloadCard(d, version) {
    await refresh();
    const c = findCard(d.cardId);
    d.version = c && c.version >= version ? c.version : version;
    if (c) {
      const base = { title: c.title, next: c.next || '', blocker: c.blocker || '', status: c.status };
      // Fields the person did not touch follow Aigile; their own edits stay for review.
      if (d.kind === 'update') for (const k of Object.keys(base)) if (d.values[k] === d.base[k]) d.values[k] = base[k];
      d.base = base;
    }
    d.stage = 'edit';
    d.requestId = null;
    state.notice = { tone: 'warn', text: t('stale', { version: d.version }) + (c ? ` ${t('title')}${colon()}${c.title} · ${t('status')}${colon()}${statusName(c.status)}` : '') };
  }

  function showFailure(result, error) {
    if (result?.error === 'NOT_FOUND') state.notice = { tone: 'err', text: t('notFound', { card: state.draft?.cardId || '' }) };
    else if (result?.error) state.notice = { tone: 'err', text: t('refused', { code: result.code || result.error, next: result.next || '' }) };
    else state.notice = { tone: 'err', text: t('netError', { message: error?.message || 'error' }) };
  }

  async function checkApproval() {
    const a = state.approval;
    if (!a || state.busy) return;
    state.busy = true; render();
    try {
      const out = await callTool('aigile_resume_approval', { id: a.id, version: a.version });
      if (out?.error && !out.current) state.notice = { tone: 'err', text: t('refused', { code: out.error, next: out.next || '' }) };
      else {
        state.approval = out.current || out;
        const s = state.approval.state;
        state.notice = s === 'completed' ? { tone: 'ok', text: t('approvalDone') } : s === 'rejected' ? { tone: 'warn', text: t('approvalRejected') }
          : ['expired', 'invalidated'].includes(s) ? { tone: 'warn', text: t('approvalClosed') } : { tone: 'warn', text: t('approvalOnly') };
        if (s === 'completed') { state.busy = false; await refresh('approval'); return; }
      }
    } catch (error) {
      state.notice = { tone: 'err', text: t('netError', { message: error.message }) };
    }
    state.busy = false;
    render('approval');
  }

  async function loadWorkflows() {
    state.busy = true; render();
    try {
      const out = await callTool('aigile_workflow_read', { project: state.data.summary.project });
      if (out?.error) state.notice = { tone: 'err', text: t('refused', { code: out.code || out.error, next: out.next || '' }) };
      else state.workflows = out;
    } catch (error) {
      state.notice = { tone: 'err', text: t('netError', { message: error.message }) };
    }
    state.busy = false;
    render('workflows');
  }

  // ---- Rendering ----------------------------------------------------------
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'key') el.dataset.key = v;
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  const button = (label, onclick, extra = {}) => h('button', { type: 'button', ...extra, on: { click: onclick } }, label);

  function render(focusKey) {
    const active = focusKey || document.activeElement?.dataset?.key;
    root.replaceChildren(view());
    const target = active && root.querySelector(`[data-key="${CSS.escape(active)}"]`);
    if (target) {
      target.focus();
      if (typeof target.setSelectionRange === 'function' && typeof target.value === 'string') target.setSelectionRange(target.value.length, target.value.length);
    }
  }

  function view() {
    if (state.error) return h('main', { 'aria-labelledby': 'title' },
      h('h1', { id: 'title' }, t('failed')), h('p', { role: 'alert', class: 'err' }, state.error), h('p', {}, t('textHint')),
      state.data || bridge || openai()?.callTool ? button(t('retry'), () => refresh('retry'), { key: 'retry' }) : null);
    if (!state.data) return h('main', {}, h('p', { role: 'status' }, t('loading')));
    const s = state.data.summary;
    return h('main', { 'aria-labelledby': 'title' },
      h('div', { class: 'row spread' },
        h('div', {}, h('h1', { id: 'title' }, projectTitle()),
          h('p', { class: 'meta' }, `${t('updated')}${colon()}${when(s.lastUpdatedAt)} · ${t('read')}${colon()}${when(s.generatedAt)}`)),
        h('div', { class: 'row' }, button(t('refresh'), () => refresh('refresh'), { key: 'refresh', disabled: state.busy }),
          button(t('openAigile'), () => openLink(state.data.links.board), { key: 'open-board' }))),
      coverage(s),
      approvalBox(),
      notice(),
      tabs(),
      h('p', { class: 'meta' }, t('untrusted')));
  }

  function coverage(s) {
    const gaps = s.gaps || [];
    return h('section', { class: 'box', 'aria-label': s.complete ? t('complete') : t('incomplete') },
      h('p', { class: s.complete ? 'ok' : 'warn' }, s.complete ? t('complete') : t('incomplete')),
      gaps.length ? h('ul', {}, gaps.map(g => h('li', {}, g.reason === 'not_fully_read'
        ? t('gapRead', { stream: t('streams.' + g.stream), read: g.read, total: g.total }) : t('gapShared', { stream: t('streams.' + g.stream) })))) : null,
      gaps.some(g => g.reason === 'not_fully_read') && s.nextCursor ? button(t('continueRead'), continueReading, { key: 'continue', disabled: state.busy }) : null);
  }

  function notice() {
    const n = state.notice;
    return h('div', { 'aria-live': 'polite', role: 'status', key: 'notice', tabindex: n ? '-1' : null }, n ? h('p', { class: n.tone }, n.text) : null);
  }

  function approvalBox() {
    const a = state.approval;
    if (!a) return null;
    const review = a.reviewUrl || `${state.data.links.app}/secretary/approval?id=${encodeURIComponent(a.id)}&version=${a.version}`;
    const change = a.change && typeof a.change === 'object' ? a.change : null;
    return h('section', { class: 'box', 'aria-labelledby': 'approval-title', key: 'approval', tabindex: '-1' },
      h('h2', { id: 'approval-title' }, t('approval')),
      a.state ? h('p', {}, t('approvalState', { state: t('states.' + a.state) })) : null,
      change?.cardId ? h('p', {}, t('planCard', { card: change.cardId, version: change.version })) : null,
      Array.isArray(change?.items) ? buildPlan(change, a.result) : change?.preview?.steps ? flowPreview(change.preview) : change ? h('dl', {}, Object.entries(change.change && typeof change.change === 'object' ? change.change : change)
        .filter(([k]) => !(change.change && ['cardId', 'version'].includes(k)))
        .flatMap(([k, v]) => [h('dt', {}, TEXT[lang][k] && typeof TEXT[lang][k] === 'string' ? t(k) : k), h('dd', {}, k === 'status' ? statusName(v) : typeof v === 'object' ? JSON.stringify(v, null, 1) : String(v))])) : null,
      a.result && !Array.isArray(a.result.items) ? h('p', { class: 'ok' }, a.result.cardId ? t('planResult', { card: a.result.cardId, version: a.result.version ?? '' }) : JSON.stringify(a.result)) : null,
      h('p', { class: 'meta' }, t('approvalOnly')),
      h('div', { class: 'row' },
        a.state === 'pending' || a.state == null ? button(t('openApproval'), () => openLink(review), { key: 'open-approval' }) : null,
        state.data.can.resume ? button(t('checkApproval'), checkApproval, { key: 'check-approval', disabled: state.busy }) : null));
  }

  function tabs() {
    const list = [['overview', t('overview')], ['members', t('members')], ['cards', t('cards')], ...(state.data.can.workflows ? [['workflows', t('workflows')]] : [])];
    const select = (id, focus) => { state.tab = id; state.cardId = id === 'cards' ? state.cardId : null; render(focus ? 'tab-' + id : undefined); };
    const keys = event => {
      const i = list.findIndex(([id]) => id === state.tab);
      const move = { ArrowRight: 1, ArrowLeft: -1, Home: -i, End: list.length - 1 - i }[event.key];
      if (move === undefined) return;
      event.preventDefault();
      select(list[(i + move + list.length) % list.length][0], true);
    };
    const body = { overview, members, cards: state.cardId ? detail : cardList, workflows }[state.tab]();
    return [
      h('div', { role: 'tablist', 'aria-label': t('overview'), on: { keydown: keys } }, list.map(([id, label]) => h('button', {
        type: 'button', role: 'tab', id: 'tab-' + id, key: 'tab-' + id, 'aria-selected': String(state.tab === id), 'aria-controls': 'panel',
        tabindex: state.tab === id ? '0' : '-1', on: { click: () => select(id) } }, label))),
      h('section', { role: 'tabpanel', id: 'panel', 'aria-labelledby': 'tab-' + state.tab }, body),
    ];
  }

  const cardButton = (c, extra) => h('button', { type: 'button', class: 'card-btn', key: 'card-' + c.cardId,
    on: { click: () => { state.tab = 'cards'; state.cardId = c.cardId; state.draft = null; render('back'); } } },
  h('b', {}, c.cardId), ' ', c.title, ' ', h('span', { class: 'badge' + (c.status === '受阻' ? ' blocked' : '') }, statusName(c.status)), extra ? [' — ', extra] : null);

  function overview() {
    const s = state.data.summary, all = cards(), open = all.filter(c => OPEN.includes(c.status)), gap = cardGap();
    const blocked = open.filter(c => c.status === '受阻');
    // null: cards or workflows are withheld, so who waits on the owner is unknown, never "None".
    const waiting = (s.waitingOnOwner || []).map(findCard).filter(Boolean);
    const flowGap = (s.gaps || []).find(g => g.stream === 'workflows');
    const waitingUnknown = s.waitingOnOwner == null
      ? gap ? cardGapText(gap) : h('p', { class: 'warn' }, flowGap ? t('gapShared', { stream: t('streams.workflows') }) : t('unknown'))
      : null;
    const recent = [...all].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 5);
    const stat = (label, value) => h('div', { class: 'stat' }, h('b', {}, gap ? t('unknown') : value), label);
    const list = (items, extra) => (items.length ? h('ul', {}, items.map(c => h('li', {}, cardButton(c, extra?.(c)))))
      : gap ? cardGapText(gap) : h('p', { class: 'meta' }, t('none')));
    return [
      h('div', { class: 'stats' }, stat(t('open'), open.length), stat(t('blockedCount'), s.blockedCount ?? t('unknown')),
        ...OPEN.filter(st => st !== '受阻').map(st => stat(statusName(st), open.filter(c => c.status === st).length)), stat(t('done'), all.filter(c => c.status === '已完成').length)),
      h('h2', {}, t('blockedList')), list(blocked, c => c.blocker),
      h('h2', {}, t('waitingMe')), waitingUnknown || list(waiting),
      h('h2', {}, t('recent')), list(recent, c => when(c.updatedAt)),
    ];
  }

  function members() {
    const list = state.data.summary.members || [];
    if (!list.length) return h('p', { class: 'meta' }, t('noMembers'));
    const open = cards().filter(c => OPEN.includes(c.status)), gap = cardGap();
    return h('ul', {}, list.map(m => {
      const mine = open.filter(c => c.ownerId === m.participantId);
      return h('li', {}, h('div', { class: 'row spread' },
        h('div', {}, h('b', {}, m.name), ' ', h('span', { class: 'badge' }, m.kind === 'ai' ? t('ai') : t('human')), ' ',
          h('span', { class: 'meta' }, [m.role, m.status].filter(Boolean).join(' · ')),
          h('div', { class: 'meta' }, gap ? t('ownedUnknown') : t('ownedCards', { n: mine.length }), mine.some(c => c.status === '受阻') ? h('span', { class: 'blocked' }, ` · ${t('blockedCount')} ${mine.filter(c => c.status === '受阻').length}`) : null)),
        button(t('showCards'), () => { state.tab = 'cards'; state.owner = m.participantId; state.cardId = null; render('filter-status'); }, { key: 'member-' + m.participantId })));
    }));
  }

  function cardList() {
    const all = cards(), gap = cardGap();
    const q = state.q.trim().toLowerCase();
    const shown = all.filter(c => (state.status === 'all' || (state.status === 'open' ? OPEN.includes(c.status) : c.status === state.status))
      && (!state.owner || c.ownerId === state.owner) && (!q || c.cardId.toLowerCase().includes(q) || String(c.title).toLowerCase().includes(q)));
    const statuses = [...OPEN, '已完成', '已封存'];
    return [
      h('div', { class: 'row' },
        h('label', { for: 'f-status', class: 'sr' }, t('status')),
        h('select', { id: 'f-status', key: 'filter-status', class: 'auto', on: { change: e => { state.status = e.target.value; render('filter-status'); } } },
          [['open', t('allOpen')], ['all', t('all')], ...statuses.map(s => [s, statusName(s)])].map(([v, l]) => h('option', { value: v, selected: state.status === v }, l))),
        state.owner ? button(`${t('owner')}: ${nameOf(state.owner)} ✕`, () => { state.owner = ''; render('filter-status'); }, { key: 'owner-clear' }) : null,
        h('label', { for: 'f-q', class: 'sr' }, t('search')),
        h('input', { id: 'f-q', key: 'filter-q', type: 'search', placeholder: t('search'), value: state.q, class: 'grow',
          on: { input: e => { state.q = e.target.value; const pos = e.target.selectionStart; render('filter-q'); const el = root.querySelector('#f-q'); if (el) el.setSelectionRange(pos, pos); } } }),
        state.data.can.create ? button(t('newCard'), () => startDraft('create'), { key: 'new-card' }) : null),
      state.draft?.kind === 'create' ? draftForm() : null,
      gap?.reason === 'not_shared' || (gap && !shown.length) ? cardGapText(gap)
        : !all.length ? h('p', { class: 'meta' }, t('noCards')) : !shown.length ? h('p', { class: 'meta' }, t('noMatch'))
        : h('ul', {}, shown.map(c => h('li', {}, cardButton(c, nameOf(c.ownerId))))),
    ];
  }

  function detail() {
    const c = findCard(state.cardId);
    const back = button(t('back'), () => { const id = state.cardId; state.cardId = null; state.draft = null; render('card-' + id); }, { key: 'back' });
    if (!c) return [back, h('p', { class: 'err' }, t('notFound', { card: state.cardId }))];
    const related = (state.data.summary.messages || []).filter(m => (m.cardIds || []).includes(c.cardId));
    const field = (label, value) => (value == null || value === '' ? null : [h('dt', {}, label), h('dd', {}, value)]);
    const step = c.step;
    return [
      back,
      h('h2', {}, `${c.cardId} ${c.title}`),
      h('dl', {},
        field(t('status'), statusName(c.status)), field(t('version'), c.version), field(t('owner'), nameOf(c.ownerId)),
        field(t('claimer'), c.claimedBy ? `${nameOf(c.claimedBy.id)} · ${when(c.claimedBy.at)}` : null), field(t('waitFor'), c.waitForId ? nameOf(c.waitForId) : null),
        field(t('step'), step ? [step.name || step.stepId, step.state ? ` (${step.state})` : ''].join('') : null),
        field(t('executors'), step?.executorIds?.length ? step.executorIds.map(nameOf).join('、') : null),
        field(t('approvers'), step?.approverIds?.length ? step.approverIds.map(nameOf).join('、') : null),
        field(t('blocker'), c.blocker), field(t('next'), c.next), field(t('updatedAt'), when(c.updatedAt))),
      h('div', { class: 'row' }, button(t('openCard'), () => openLink(link(state.data.links.card, 'cardId', c.cardId)), { key: 'open-card' }),
        state.data.can.update ? button(t('edit'), () => startDraft('update', c), { key: 'edit' }) : null,
        state.data.can.comment ? button(t('comment'), () => startDraft('comment', c), { key: 'comment' }) : null),
      state.data.can.update || state.data.can.comment ? null : h('p', { class: 'meta' }, t('readOnly')),
      state.draft && state.draft.cardId === c.cardId ? draftForm() : null,
      h('h3', {}, t('related')),
      related.length ? h('ul', {}, related.map(m => h('li', {},
        h('div', { class: 'meta' }, `${nameOf(m.fromId)} · ${when(m.at)} · ${m.messageId}`),
        h('div', { class: 'msg' }, m.deleted ? '—' : m.text + (m.truncated ? '…' : '')),
        button(t('openMsg'), () => openLink(link(state.data.links.message, 'messageId', m.messageId)), { class: 'link', key: 'msg-' + m.messageId }))))
        : h('p', { class: 'meta' }, t('noRelated')),
    ];
  }

  function startDraft(kind, c) {
    state.notice = null;
    state.draft = kind === 'create'
      ? { kind, stage: 'edit', values: { title: '', next: '', criteria: '' }, boardVersion: state.data.context?.boardVersion }
      : { kind, stage: 'edit', cardId: c.cardId, version: c.version, base: { title: c.title, next: c.next || '', blocker: c.blocker || '', status: c.status },
        values: kind === 'update' ? { title: c.title, next: c.next || '', blocker: c.blocker || '', status: c.status } : { text: '' } };
    render('draft-first');
  }

  function draftForm() {
    const d = state.draft;
    const cancel = button(t('cancel'), () => { const k = d.cardId ? (d.kind === 'update' ? 'edit' : 'comment') : 'new-card'; state.draft = null; render(k); }, { key: 'draft-cancel' });
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); cancel.click(); } };
    if (d.stage !== 'edit') {
      const project = projectTitle();
      const lines = d.kind === 'update' ? Object.entries(d.change).map(([k, v]) => `${t(k === 'status' ? 'status' : k)}: ${k === 'status' ? statusName(d.base[k]) : d.base[k] || '—'} → ${k === 'status' ? statusName(v) : v}`)
        : d.kind === 'create' ? [`${t('title')}: ${d.args.title}`, d.args.next ? `${t('next')}: ${d.args.next}` : null, d.args.criteria ? `${t('criteria')}: ${d.args.criteria}` : null].filter(Boolean)
          : [d.args.text];
      return h('section', { class: 'box', 'aria-labelledby': 'confirm-title', on: { keydown: onKey } },
        h('h3', { id: 'confirm-title' }, d.kind === 'update' ? t('confirmUpdate', { card: d.cardId, version: d.version })
          : d.kind === 'create' ? t('confirmCreate', { project }) : t('confirmComment', { card: d.cardId })),
        h('ul', {}, lines.map(l => h('li', { class: 'msg' }, l))),
        d.kind === 'update' && d.editable === false ? h('p', { class: 'warn' }, t('foreign')) : null,
        h('div', { class: 'row' }, button(d.stage === 'sending' ? t('sending') : t('confirm'), confirmDraft, { class: 'primary', key: 'confirm', disabled: d.stage === 'sending' || state.busy }), cancel));
    }
    const input = (name, label, multi) => [
      h('label', { for: 'd-' + name }, label),
      h(multi ? 'textarea' : 'input', { id: 'd-' + name, key: d.kind === 'comment' || name === 'title' ? 'draft-first' : 'draft-' + name, value: d.values[name] ?? '',
        on: { input: e => { d.values[name] = e.target.value; } } }),
    ];
    const statuses = state.data.context?.statuses || OPEN;
    // Sandboxed hosts may block form submission, so Enter in a one-line field reviews explicitly.
    const keys = event => {
      onKey(event);
      if (event.key === 'Enter' && event.target.tagName === 'INPUT' && !state.busy) { event.preventDefault(); reviewDraft(); }
    };
    return h('div', { class: 'box', role: 'group', 'aria-label': d.kind === 'create' ? t('newCard') : d.kind === 'update' ? t('edit') : t('comment'), on: { keydown: keys } },
      d.kind === 'create' ? [input('title', t('title')), input('next', t('next'), true), input('criteria', t('criteria'), true)] : null,
      d.kind === 'update' ? [input('title', t('title')), input('next', t('next'), true), input('blocker', t('blocker'), true),
        h('label', { for: 'd-status' }, t('status')),
        h('select', { id: 'd-status', key: 'draft-status', on: { change: e => { d.values.status = e.target.value; } } },
          [...new Set([d.base.status, ...statuses])].map(s => h('option', { value: s, selected: d.values.status === s }, statusName(s))))] : null,
      d.kind === 'comment' ? [input('text', t('comment'), true),
        (state.data.context?.members || []).length ? h('div', { class: 'row', 'aria-label': t('mention') }, state.data.context.members.map(m =>
          button(m.mention, () => { d.values.text = `${d.values.text || ''}${d.values.text ? ' ' : ''}${m.mention} `; render('draft-first'); }, { key: 'mention-' + m.mention }))) : null] : null,
      h('div', { class: 'row mt' }, button(t('review'), reviewDraft, { class: 'primary', key: 'draft-review', disabled: state.busy }), cancel));
  }

  // A one-request build: every item with its state, dependencies and reasons, the costs and each result.
  function buildPlan(change, result) {
    const byKey = new Map(change.items.map(i => [i.key, i]));
    const label = i => {
      const c = i.change || {};
      return t('kinds.' + i.kind) + ' ' + (c.name || c.title || [c.member, c.need].filter(Boolean).join(' · ')) + (c.assignee ? ' → ' + c.assignee.name : '');
    };
    const results = new Map((result?.items || []).map(r => [r.key, r]));
    return h('div', {},
      h('p', {}, t('buildSummary', change.summary)), h('p', { class: 'meta' }, t('buildCosts', { n: change.costs?.separateDecisions ?? 0 })),
      h('ol', { 'aria-label': t('buildItems') }, change.items.map(i => {
        const r = results.get(i.key);
        return h('li', {}, h('b', {}, label(i)), ' · ',
          h('span', { class: i.state === 'not_executable' ? 'warn' : i.state === 'needs_approval' ? 'meta' : 'ok' }, t('itemStates.' + i.state)),
          i.dependsOn?.length ? h('div', { class: 'meta' }, t('dependsOn', { names: joined(i.dependsOn.map(k => (byKey.has(k) ? label(byKey.get(k)) : k))) })) : null,
          i.reasons?.length ? h('div', { class: 'meta' }, t('reasons', { codes: joined(i.reasons.map(x => x.code + (x.item ? ' (' + x.item + ')' : ''))) })) : null,
          r ? h('div', { class: ['created', 'existing', 'requested'].includes(r.result) ? 'ok' : 'warn' }, t('itemResult', { result: t('results.' + r.result), card: r.ref?.cardId || '' })) : null);
      })));
  }

  const whoName = w => (w ? w.name || w.id || w.kind || '' : '');
  const joined = list => list.filter(Boolean).join(lang === 'zh' ? '、' : ', ');
  // A workflow plan as the owner will see it in Aigile; the plan text tool returns the same facts.
  function flowPreview(p) {
    return h('div', {},
      h('h3', {}, p.flow?.name || ''), h('p', { class: 'meta' }, t('flowRevision', { from: p.revision?.from, to: p.revision?.to })),
      h('ol', {}, p.steps.map(st => h('li', {},
        h('b', {}, st.name), ` [${st.action}] · ${joined((st.owners || [st.owner]).map(whoName))}`,
        st.after?.length ? h('div', { class: 'meta' }, t('after', { names: joined(st.after.map(a => a.name)) })) : null,
        ...(st.approvals || []).map(a => h('div', { class: 'meta' }, t('approvers2', { names: joined(a.by.map(whoName)) }))),
        st.humanApproval ? h('div', { class: 'warn' }, t('humanApproval')) : null))),
      (p.warnings || []).map(w => h('p', { class: 'warn' }, t('warning', { text: w.message }))));
  }

  function workflows() {
    const w = state.workflows;
    const load = button(t('loadWorkflows'), loadWorkflows, { key: 'workflows', disabled: state.busy });
    if (!w) return load;
    const flows = w.flows || [];
    if (!flows.length) return [load, h('p', { class: 'meta' }, t('noWorkflows'))];
    const names = new Map([...(w.roles || []).map(r => ['role:' + r.id, r.name]), ...(w.people || []).map(p => ['person:' + p.id, p.name])]);
    const named = a => (a ? names.get(a.kind + ':' + a.id) || a.id || a.kind : '');
    const steps = new Map(flows.flatMap(f => (f.steps || []).map(st => [st.id, st.name])));
    return [load, h('p', { class: 'meta' }, t('flowAt', { n: w.revision })), flows.map(f => h('div', { class: 'box' },
      h('h3', {}, f.name || f.id, f.isDefault ? h('span', { class: 'badge' }, t('defaultFlow')) : null),
      h('ol', {}, (f.steps || []).map(st => h('li', {}, h('b', {}, st.name || st.id), ` [${st.action}] · ${named(st.assignee)}`,
        st.dependsOn?.length ? h('div', { class: 'meta' }, t('after', { names: joined(st.dependsOn.map(d => steps.get(d) || d)) })) : null,
        st.humanApproval ? h('div', { class: 'warn' }, t('humanApproval')) : null)))))];
  }

  // ---- Start --------------------------------------------------------------
  // Report the content's own height so the host can shrink the frame as well as grow it.
  let reported = 0;
  new ResizeObserver(() => {
    const height = Math.ceil(root.getBoundingClientRect().height);
    if (!bridge || height === reported) return;
    reported = height;
    send({ method: 'ui/notifications/size-changed', params: { width: document.documentElement.clientWidth, height } });
  }).observe(root);
  applyHost({});
  request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'aigile-project-panel', version: '1' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } }, 4000).then(result => {
    bridge = true;
    send({ method: 'ui/notifications/initialized', params: {} });
    applyHost(result?.hostContext || {});
  }).catch(() => {
    // Hosts without the MCP Apps bridge may still provide ChatGPT's own bridge.
    const o = openai();
    if (o) {
      applyHost({ locale: o.locale, theme: o.theme });
      if (o.toolOutput) receive({ structuredContent: o.toolOutput });
      window.addEventListener('openai:set_globals', () => { if (openai()?.toolOutput && !state.data) receive({ structuredContent: openai().toolOutput }); });
    }
  });
  setTimeout(() => { if (!state.data && !state.error) fail(t('noData')); }, 20000);
}

export function panelHtml() {
  const script = `(${panelMain.toString()})();`.replace(/<\/(script)/gi, '<\\/$1');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>Aigile project panel</title><style>${STYLE}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
}
