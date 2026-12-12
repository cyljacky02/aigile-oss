import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { L, t } from '../../../shared/i18n';
import { hasFieldSizing } from '../../../shared/ui/field-sizing';
import { toast } from '../../../shared/ui/toast';

export interface RepoItem {
  name?: string;
  url: string;
  branch?: string;
  primary?: boolean;
  hasReadKey?: boolean;
  readKey?: string;
  clearReadKey?: boolean;
}

export interface ProjectRepoInfo {
  id: string;
  name: string;
  repo?: RepoItem | null;
  repositories?: RepoItem[];
}

// 存完的列只留「有沒有金鑰」，金鑰原文不留在畫面上
function afterSave<T extends RepoItem>({ readKey, clearReadKey, ...item }: T) {
  return { ...item, hasReadKey: !!readKey || (!!item.hasReadKey && !clearReadKey) };
}

interface TestState {
  pending?: boolean;
  error?: boolean;
  message?: string;
}

export function SettingsRepositoriesSection({
  project,
  editable,
  onDirtyChange,
}: {
  project: ProjectRepoInfo;
  editable: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const qc = useQueryClient();
  const initial = (
    project.repositories || (project.repo ? [{ ...project.repo, name: '', primary: true }] : [])
  ).map(item => ({ ...item }));
  const [orderMessage, setOrderMessage] = useState('');
  const [items, setItems] = useState(() => initial.map((item, id) => ({ ...item, id })));
  const nextId = useRef(initial.length);
  const dragId = useRef<number | null>(null);
  const reorderTrigger = useRef<HTMLButtonElement | null>(null);
  const requestIds = useRef(new Map<number, symbol>());
  const [tests, setTests] = useState<Record<number, TestState>>({});
  const [savedItems, setSavedItems] = useState(items);
  const dirty = JSON.stringify(items) !== JSON.stringify(savedItems);
  useLayoutEffect(() => {
    const trigger = reorderTrigger.current;
    reorderTrigger.current = null;
    trigger?.focus({ preventScroll: true });
  }, [items]);
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  if (!editable) {
    if (!initial.length) return <p className="muted">{L('尚無程式庫', 'No repositories yet')}</p>;
    return (
      <div className="stack">
        {initial.map((r, i) => (
          <div key={i} className="settings-detail">
            <b>{r.name || r.url}</b>
            <span>
              {[r.name ? r.url : '', r.branch, r.primary ? L('主要', 'Primary') : '']
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
        ))}
      </div>
    );
  }

  function updateItem(idx: number, patch: Partial<RepoItem>) {
    const id = items[idx].id;
    if ('url' in patch || 'branch' in patch || 'readKey' in patch || 'clearReadKey' in patch) {
      requestIds.current.delete(id);
      setTests(prev => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    setItems(prev => prev.map(it => (it.id === id ? { ...it, ...patch } : it)));
  }

  function setPrimary(idx: number) {
    setItems(prev => prev.map((it, i) => ({ ...it, primary: i === idx })));
  }

  function moveRow(id: number, to: number, trigger?: HTMLButtonElement) {
    const from = items.findIndex(item => item.id === id);
    if (from < 0 || to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    reorderTrigger.current = trigger ?? null;
    setItems(next);
    const name = item.name || item.url || L('程式庫', 'Repository');
    setOrderMessage(
      L(
        `${name} 已移到第 ${to + 1} 個，共 ${next.length} 個`,
        `${name} moved to position ${to + 1} of ${next.length}`,
      ),
    );
  }

  async function testRepo(item: (typeof items)[number]) {
    const id = item.id;
    const requestId = Symbol();
    requestIds.current.set(id, requestId);
    setTests(prev => ({ ...prev, [id]: { pending: true, message: L('測試中…', 'Testing…') } }));
    try {
      const r = await api<{
        repository?: string;
        branch?: string;
        sha?: string;
        private?: boolean;
        usedKey?: boolean;
      }>(`/api/projects/${encodeURIComponent(project.id)}/repo/test`, {
        method: 'POST',
        body: {
          url: item.url,
          branch: item.branch,
          ...(item.readKey ? { readKey: item.readKey } : {}),
        },
      });
      const msg = [
        L('連得到', 'Connected'),
        r.repository,
        r.branch,
        r.sha?.slice(0, 7),
        r.private ? L('私有庫', 'Private repository') : '',
        r.usedKey ? L('用讀取金鑰', 'Used read key') : '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (requestIds.current.get(id) === requestId) {
        setTests(prev => ({ ...prev, [id]: { pending: false, message: msg } }));
      }
    } catch (err) {
      if (requestIds.current.get(id) !== requestId) return;
      setTests(prev => ({
        ...prev,
        [id]: {
          pending: false,
          error: true,
          message: L('連不到：', 'Unable to connect: ') + (err as Error).message,
        },
      }));
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const sent = items;
      const send = sent.map(({ name, url, branch, primary, readKey, clearReadKey }) => ({
        name: name || '',
        url,
        branch: branch || '',
        primary: !!primary,
        ...(readKey ? { readKey } : {}),
        ...(clearReadKey && !readKey ? { clearReadKey: true } : {}),
      }));
      await api(`/api/projects/${encodeURIComponent(project.id)}/repo`, {
        method: 'PUT',
        body: { items: send },
      });
      const saved = sent.map(afterSave);
      setSavedItems(saved);
      // 儲存途中又改過的列保留原樣
      setItems(prev => prev.map(item => saved[sent.indexOf(item)] ?? item));
      await qc.invalidateQueries({ queryKey: keys.projects() });
      toast(L('已儲存程式庫設定', 'Repository settings saved'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="stack" id="repo-form" onSubmit={e => void save(e)}>
      <div className="sr-only" role="status" aria-atomic="true">
        {orderMessage}
      </div>
      <div className="repo-list">
        {items.length === 0 && <span className="muted">{L('尚無程式庫', 'No repositories yet')}</span>}
        {items.map((item, i) => {
          const test = tests[item.id];
          return (
            <div key={item.id} className="repo-row repo-card" data-row={i}>
              <div className="repo-r1">
                <button
                  type="button"
                  className="btn icon repo-grip"
                  aria-label={L('\u79fb\u52d5\u7a0b\u5f0f\u5eab', 'Move repository')}
                  onKeyDown={event => {
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    moveRow(item.id, i + (event.key === 'ArrowUp' ? -1 : 1), event.currentTarget);
                  }}
                  onPointerDown={event => {
                    if (event.button !== 0) return;
                    dragId.current = item.id;
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerCancel={() => (dragId.current = null)}
                  onPointerUp={event => {
                    const target = document
                      .elementFromPoint(event.clientX, event.clientY)
                      ?.closest<HTMLElement>('#repo-form [data-row]');
                    if (target && dragId.current !== null)
                      moveRow(dragId.current, Number(target.dataset.row));
                    dragId.current = null;
                  }}
                >
                  <span aria-hidden="true">{'☰'}</span>
                </button>
                <label className="field repo-name">
                  <span>{L('名稱', 'Name')}</span>
                  <input
                    name="name"
                    placeholder={L('名稱', 'Name')}
                    required={items.length > 1}
                    value={item.name || ''}
                    onChange={e => updateItem(i, { name: e.target.value })}
                  />
                </label>
                <label className="field repo-url">
                  <span>{L('連結', 'URL')}</span>
                  <textarea
                    name="url"
                    className="repo-url-input"
                    required
                    rows={Math.max(1, Math.min(4, Math.ceil((item.url || '').length / 26)))}
                    maxLength={300}
                    title={item.url}
                    placeholder="https://github.com/org/repo"
                    value={item.url}
                    ref={el => {
                      if (!el || hasFieldSizing) return;
                      el.style.height = 'auto';
                      el.style.height = `${el.scrollHeight}px`;
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') e.preventDefault();
                    }}
                    onChange={e => updateItem(i, { url: e.target.value.replace(/[\r\n]+/g, '') })}
                  />
                </label>
                <label className="field repo-branch">
                  <span>{L('分支', 'Branch')}</span>
                  <input
                    name="branch"
                    maxLength={100}
                    placeholder="main"
                    value={item.branch || ''}
                    onChange={e => updateItem(i, { branch: e.target.value })}
                  />
                </label>
                <label className="repo-primary">
                  <input
                    type="radio"
                    name="primary"
                    checked={!!item.primary}
                    onChange={() => setPrimary(i)}
                  />
                  <span>{L('主要', 'Primary')}</span>
                </label>
              </div>
              <div className="repo-r2">
                <label className="field repo-key">
                  <span className="repo-key-label">{L('讀取金鑰', 'Read key')}</span>
                  <input
                    name="readKey"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    maxLength={255}
                    disabled={!!(item.hasReadKey && item.clearReadKey)}
                    value={item.readKey || ''}
                    placeholder={
                      item.hasReadKey && !item.clearReadKey
                        ? L('已設定，留空＝不變', 'Set, leave blank to keep')
                        : L('讀取金鑰（私有庫才需要，選填）', 'Read key (optional, for private repos)')
                    }
                    onChange={e => updateItem(i, { readKey: e.target.value })}
                  />
                </label>
                {item.hasReadKey && !item.readKey && (
                  <label className="repo-keyclear-chk small">
                    <input
                      type="checkbox"
                      checked={!!item.clearReadKey}
                      onChange={e => updateItem(i, { clearReadKey: e.target.checked })}
                    />
                    <span>{L('清除金鑰', 'Clear key')}</span>
                  </label>
                )}
                <div className="repo-actions">
                  {[-1, 1].map(direction => {
                    const label = direction < 0 ? L('上移', 'Move up') : L('下移', 'Move down');
                    const target = i + direction;
                    return (
                      <button
                        key={direction}
                        type="button"
                        className="btn icon repo-order"
                        title={label}
                        aria-label={label}
                        aria-disabled={target < 0 || target >= items.length}
                        onClick={event => moveRow(item.id, target, event.currentTarget)}
                      >
                        <span aria-hidden="true">{direction < 0 ? '↑' : '↓'}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="btn small"
                    disabled={test?.pending}
                    data-repo-test
                    onClick={() => void testRepo(item)}
                  >
                    {L('測試連線', 'Test connection')}
                  </button>
                  <button
                    type="button"
                    className="btn icon repo-remove"
                    data-remove
                    title={L('\u79fb\u9664\u7a0b\u5f0f\u5eab', 'Remove repository')}
                    aria-label={L('移除這個程式庫', 'Remove repository')}
                    onClick={() =>
                      setItems(prev => {
                        const next = prev.filter((_, idx) => idx !== i);
                        if (item.primary && next[0]) next[0] = { ...next[0], primary: true };
                        return next;
                      })
                    }
                  >
                    ✕
                  </button>
                </div>
              </div>
              {test?.message && (
                <div
                  className={`repo-test-result small${test.error ? ' error' : !test.pending ? ' connected' : ''}`}
                  role="status"
                  data-repo-result
                >
                  {test.message}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="muted small" data-repo-key-note>
        {L(
          '拖 ☰ 排順序；點「主要」設成卡片預設用的那個。最多 5 個。連結只放網址；私有庫請在「讀取金鑰」填唯讀 Token（只存不顯示，可換、可清）。',
          'Drag ☰ to reorder; click Primary to set the default. Up to 5. Links only; for a private repository, put a read-only token in Read key (stored, never shown; you can replace or clear it).',
        )}
      </p>
      <div className="repo-add-row">
        <button
          type="button"
          className="btn add repo-add"
          disabled={items.length >= 5}
          onClick={() => {
            const id = nextId.current++;
            setItems(prev => [...prev, { id, url: '', branch: '', name: '', primary: !prev.length }]);
          }}
        >
          {items.length >= 5 ? L('最多 5 個', 'Up to 5') : L('＋ 加一個程式庫', '+ Add repository')}
        </button>
        <span className="muted small">{items.length} / 5</span>
      </div>
      <div className="repo-save-bar save-sticky">
        {dirty && (
          <span className="settings-save-status dirty small">{L('有未儲存的變更', 'Unsaved changes')}</span>
        )}
        <span className="grow" />
        <button
          type="button"
          className="btn"
          disabled={saving || !dirty}
          onClick={() => {
            setItems(savedItems);
            setError('');
          }}
        >
          {t('取消')}
        </button>
        <button type="submit" className="btn primary" data-settings-save disabled={saving || !dirty}>
          {saving ? t('儲存中…') : t('儲存')}
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
