const MAX_FILES = 3000;
const MAX_LINES = 500;
const MAX_CONTENT = 2 * 1024 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;

async function readPage(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    size += value.byteLength;
    if (size > MAX_RESPONSE) {
      await reader.cancel();
      throw new Error('Git 主機回應超過大小上限');
    }
    text += decoder.decode(value, { stream: true });
  }
}

// 讀取金鑰（程式庫設定填的唯讀 Token）只放在 Authorization 標頭送給固定的 api.github.com，不放網址、不轉送、不寫進錯誤訊息
const ghHeaders = (token, extra = {}) => ({ ...extra, 'User-Agent': 'Aigile-review', ...(token ? { Authorization: 'Bearer ' + token } : {}) });
// 沒有金鑰時 GitHub 對私有庫回 404（不說是私有），所以沒金鑰的 404 一律提示「私有庫請填唯讀金鑰」
function ghError(status, token, what) {
  if (status === 401) return '讀取金鑰無效或已過期（HTTP 401），請到程式庫設定換一把唯讀金鑰';
  if (status === 404) return token ? what + '，或讀取金鑰沒有這個程式庫的讀取權限（HTTP 404）' : what + '；如果這是私有庫，請到程式庫設定填唯讀的讀取金鑰（HTTP 404）';
  if (status === 403 || status === 429) return token ? '讀取金鑰沒有權限，或 GitHub 查詢次數已達上限（HTTP ' + status + '）' : 'GitHub 查詢次數已達上限（HTTP ' + status + '）；在程式庫設定填讀取金鑰可提高上限';
  return 'Git 主機讀取失敗（HTTP ' + status + '）';
}

// 不跟隨轉址。用 manual：拿到 3xx（或瀏覽器式的 opaqueredirect）就停，所以讀取金鑰只會送到 api.github.com
const MANUAL = 'manual';
function noRedirect(response) {
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) throw new Error('Git 主機要求轉址（HTTP ' + (response.status || '3xx') + '），為了不把讀取金鑰送到別處，已停止讀取');
  return response;
}

function githubRepoApi(repo) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)\/?$/.exec(repo?.url || '');
  if (!match) throw new Error('這個程式庫尚未設定支援的唯讀 Git 連線');
  const slug = match[2].replace(/\.git$/, '');
  if (!slug || slug === '.' || slug === '..') throw new Error('程式庫網址無效');
  return 'https://api.github.com/repos/' + match[1] + '/' + slug;
}

export async function includesCommit(repo, childSha, deploymentSha, { fetchImpl = fetch, token = '' } = {}) {
  if (![childSha, deploymentSha].every(sha => /^[a-f0-9]{40}$/.test(sha))) throw new Error('需要完整的 commit SHA');
  if (childSha === deploymentSha) return true;
  const response = noRedirect(await fetchImpl(githubRepoApi(repo) + '/compare/' + childSha + '...' + deploymentSha + '?per_page=1', {
    signal: AbortSignal.timeout(15000), redirect: MANUAL, headers: ghHeaders(token, { Accept: 'application/vnd.github+json' })
  }));
  if (!response.ok) throw new Error(ghError(response.status, token, '找不到要核對的提交'));
  const result = await readPage(response);
  if (result.base_commit?.sha !== childSha || !['ahead', 'identical', 'behind', 'diverged'].includes(result.status)) {
    throw new Error('Git 主機回傳的比較版本不符');
  }
  return result.merge_base_commit?.sha === childSha && ['ahead', 'identical'].includes(result.status);
}

// The origin is fixed. Never forward a project URL, user credentials, or a redirect.
export async function fetchReviewChanges(repo, version, { fetchImpl = fetch, allowContent = false, token = '' } = {}) {
  if (!/^[a-f0-9]{40}$/.test(version)) throw new Error('這是差異指紋，Git 主機需要完整的 commit SHA');
  const baseUrl = githubRepoApi(repo) + '/commits/' + version;
  const files = [], patches = [];
  const encoder = new TextEncoder();
  const signal = AbortSignal.timeout(15000);
  let byteLimit = false;
  let base = null, remaining = MAX_CONTENT;
  for (let page = 1; page <= 30; page++) {
    const response = noRedirect(await fetchImpl(baseUrl + '?per_page=100&page=' + page, {
      signal, redirect: MANUAL, headers: ghHeaders(token, { Accept: 'application/vnd.github+json' })
    }));
    if (!response.ok) throw new Error(ghError(response.status, token, '主機找不到這個提交'));
    const data = await readPage(response);
    if (data.sha !== version || !Array.isArray(data.files)) throw new Error('Git 主機回傳的版本或檔案清單不符');
    base = data.parents?.[0]?.sha || null;
    for (const f of data.files) {
      if (typeof f.filename !== 'string' || ![f.additions,f.deletions].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Git 主機回傳的統計格式不符');
      const file = { name:f.filename, previousName:f.previous_filename, status:({ added:'A',removed:'D',renamed:'R',modified:'M' })[f.status] || f.status,
        added:f.additions, removed:f.deletions };
      if (typeof f.patch === 'string' && allowContent) {
        const lines = f.patch.split('\n');
        const kept = [];
        for (const line of lines.slice(0, MAX_LINES)) {
          const bytes = encoder.encode(JSON.stringify(line)).length + 1;
          if (bytes > remaining) { byteLimit = true; break; }
          if (bytes > 60000) break;
          remaining -= bytes;
          kept.push(line);
        }
        file.totalLines = lines.length;
        file.truncated = kept.length < lines.length;
        if (kept.length) patches.push({ index: files.length, lines: kept });
      }
      files.push(file);
    }
    const more = /;\s*rel="next"/.test(response.headers.get('link') || '');
    if (!more) return { manifest: { base, version, files, byteLimit, contentAllowed: allowContent }, patches };
    if (files.length >= MAX_FILES) break;
  }
  throw new Error('檔案數超過支援上限');
}

export async function testGitHubRepo(input, branch, fetchImpl = fetch, token = '') {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)\/?$/.exec(String(input || ''));
  if (!match) throw new Error('請填完整的 GitHub 程式庫網址');
  const slug = match[2].replace(/\.git$/, '');
  if (!slug || slug === '.' || slug === '..') throw new Error('程式庫網址無效');
  const url = 'https://api.github.com/repos/' + match[1] + '/' + slug;
  const opts = { redirect: MANUAL, signal: AbortSignal.timeout(8000), headers: ghHeaders(token) };
  const response = noRedirect(await fetchImpl(url, opts));
  if (!response.ok) throw new Error(ghError(response.status, token, '讀不到這個程式庫，請確認網址'));
  const repo = await readPage(response);
  const selected = branch || repo.default_branch;
  if (!selected || !repo.full_name) throw new Error('Git 主機未回傳程式庫與分支');
  const result = noRedirect(await fetchImpl(url + '/branches/' + encodeURIComponent(selected), opts));
  if (!result.ok) throw new Error('找不到分支，請檢查設定（HTTP ' + result.status + '）');
  const head = await readPage(result);
  if (!/^[a-f0-9]{40}$/.test(head.commit?.sha || '')) throw new Error('分支沒有可驗證的最新提交');
  return { repository: repo.full_name, branch: selected, sha: head.commit.sha, private: repo.private === true, usedKey: !!token };
}

export function localSnapshot(body, version, origins, content, invalid) {
  if (body.version !== version || !Array.isArray(body.files) || body.files.length > 3000) throw invalid('版本或檔案數不符');
  const files = [], patches = [];
  let size = 0;
  for (const f of body.files) {
    if (!origins.includes(f?.origin) || typeof f.name !== 'string' || !f.name || f.name.length > 2048 ||
        !['A','M','R','D','T'].includes(f.status) || ![f.added,f.removed].every(n=>Number.isSafeInteger(n) && n >= 0)) throw invalid('檔案統計格式不符');
    if (f.lines !== undefined) {
      if (!content || !Array.isArray(f.lines) || f.lines.length > 500) throw invalid('這次送審不接受這份程式差異');
      for (const line of f.lines) {
        if (typeof line !== 'string') throw invalid('差異格式不符');
        const bytes = new TextEncoder().encode(JSON.stringify(line)).length + 1;
        if (bytes > 60000) throw invalid('單行超過大小上限');
        size += bytes;
      }
      if (size > MAX_CONTENT) throw invalid('這次差異超過 2 MB');
      patches.push({ index:files.length, lines:f.lines });
    }
    files.push({ name:f.name, origin:f.origin, status:f.status, added:f.added, removed:f.removed,
      previousName:typeof f.previousName === 'string' ? f.previousName.slice(0,2048) : undefined, binary:f.binary === true, truncated:f.truncated === true, totalLines:Number.isSafeInteger(f.totalLines) ? f.totalLines : undefined });
  }
  const repositories = origins.map(origin => {
    const entry = body.repositories?.find(r => r.origin === origin);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.fingerprint)) throw invalid('缺少工作樹指紋');
    // 腳本算的已提交範圍：各庫的基底與 SHA（基底 null＝第一個提交）；一個庫時 SHA 就是送審版本
    const sha40 = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
    if (entry.sha !== undefined && (!sha40(entry.sha) || (entry.base !== null && !sha40(entry.base)) || (origins.length === 1 && entry.sha !== version))) throw invalid('提交範圍格式不符');
    return { origin, fingerprint:entry.fingerprint, ...(entry.sha !== undefined ? { base:entry.base, sha:entry.sha } : {}) };
  });
  const single = repositories.length === 1 && repositories[0].sha ? { base:repositories[0].base } : {};
  const manifest = { version, ...single, repositories, source:'local', byteLimit:body.byteLimit === true, files, contentAllowed:content };
  if (new TextEncoder().encode(JSON.stringify(manifest)).length > 500000) throw invalid('檔案清單超過大小上限');
  return { manifest, patches };
}
