// 模型設定表單（舊版 openModelForm）：在設定內容區裡編輯；存好後立刻測試一次
import { useEffect, useId, useState, type FormEvent } from 'react';
import { api } from '../../../shared/api/api';
import { L, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import type { ModelConn, ModelKind, ProjectModelsRes } from './model-types';

interface UrlCheck {
  ok: boolean;
  official?: boolean;
  insecure?: boolean;
  host?: string;
  error?: string;
}

function useUrlCheck(base: string, kind: string, url: string) {
  const [check, setCheck] = useState<UrlCheck | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api<UrlCheck>(`${base}/check-url`, { method: 'POST', body: { kind, url } })
        .catch((err: Error) => ({ ok: false, error: err.message }))
        .then(r => {
          if (live) setCheck(r);
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [base, kind, url]);
  return check;
}

function UrlNote({
  check,
  kind,
  onOfficial,
}: {
  check: UrlCheck | null;
  kind: ModelKind | undefined;
  onOfficial: () => void;
}) {
  if (!check) return null;
  if (!check.ok) return <p className="mc-bad">⛔ {t(check.error ?? '')}</p>;
  if (check.official)
    return <p className="field-hint">{t('不改就直接用官方服務。改成自己的網址，就當成「私人模型」。')}</p>;
  return (
    <>
      <p className="mc-priv">
        <span>{t('私人模型：對話內容會送到')}</span> <b>{check.host}</b>{' '}
        <span>{t('（你們自己的機器），不會送到外部供應者。')}</span>
      </p>
      {check.insecure && (
        <p className="mc-warn">
          <span className="pill-tag yellow">{t('未加密')}</span>{' '}
          <span>{t('金鑰和內容會用明文傳送，只建議在公司內網用。')}</span>
        </p>
      )}
      {kind?.official && (
        <button type="button" className="link small" onClick={onOfficial}>
          {t('↺ 改回官方網址')}
        </button>
      )}
    </>
  );
}

interface Result {
  ok: boolean;
  keyNote: string;
  message: string;
}

export function ModelForm({
  base,
  projectName,
  data,
  initial,
  onSaved,
  onBack,
}: {
  base: string;
  projectName: string;
  data: ProjectModelsRes;
  initial: ModelConn | null;
  onSaved: () => void;
  onBack: () => void;
}) {
  const [conn, setConn] = useState(initial);
  const [kind, setKind] = useState(initial?.kind || 'gemini');
  const kindOf = (key: string) => data.kinds.find(k => k.key === key);
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url || kindOf(kind)?.url || '');
  const [replacing, setReplacing] = useState(!initial?.hasKey);
  const [key, setKey] = useState('');
  // found：null＝還沒讀；[]＝供應者沒有清單
  const [found, setFound] = useState<string[] | null>(null);
  const [checked, setChecked] = useState<string[]>(initial?.models ?? []);
  const [text, setText] = useState((initial?.models ?? []).join('\n'));
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [saving, setSaving] = useState(false);
  const check = useUrlCheck(base, kind, url);
  const fieldId = useId();
  const keyId = `${fieldId}-key`;
  const keyHint =
    conn?.hasKey && url.trim() !== conn.url
      ? t('換了網址要重貼金鑰')
      : kind === 'ollama' || kind === 'custom'
        ? t('不需要金鑰可以留空')
        : t('貼上 API 金鑰');
  const list = found ?? initial?.models ?? [];
  const useChecks = list.length > 0;
  const path = conn ? `${base}/${encodeURIComponent(conn.id)}` : '';

  function pickKind(next: string) {
    setKind(next);
    setUrl(kindOf(next)?.url ?? '');
    setFound(null);
  }

  function changeUrl(next: string) {
    setUrl(next);
    // 存好的金鑰只送到原本的網址：換了網址就要重貼
    if (conn?.hasKey && next.trim() !== conn.url) setReplacing(true);
  }

  async function removeKey() {
    const ok = await confirmDialog({
      title: t('刪除金鑰？'),
      danger: true,
      confirmText: t('刪除金鑰'),
      message: L(
        `刪除後用這組設定的 ${conn?.usedBy ?? 0} 隻 AI 會叫不醒，直到重貼金鑰。刪掉的金鑰不能復原。`,
        `After deleting, the ${conn?.usedBy ?? 0} AIs using it can't be woken until a key is pasted again.`,
      ),
    });
    if (!ok) return;
    try {
      await api(path, { method: 'PATCH', body: { removeKey: true } });
      setConn(c => c && { ...c, hasKey: false });
      setReplacing(true);
      onSaved();
      toast(t('已刪除金鑰'));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function discover() {
    setError('');
    try {
      const r = await api<{ models?: string[]; error?: string }>(`${base}/discover`, {
        method: 'POST',
        body: { id: conn?.id, kind, url, key: key || undefined },
      });
      const models = r.models ?? [];
      setFound(models);
      if (models.length) setChecked(c => (c.length ? c : [models[0]!]));
      if (r.error) setError(r.error);
    } catch (err) {
      setFound([]);
      setError((err as Error).message);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setError('');
    const models = useChecks
      ? list.filter(m => checked.includes(m))
      : text
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean);
    if (!models.length) return setError(t('至少勾選或輸入一個模型'));
    const payload = {
      name: name.trim(),
      url: url.trim(),
      models,
      ...(replacing && key.trim() ? { key: key.trim() } : {}),
    };
    setSaving(true);
    try {
      const saved = conn
        ? await api<{ connection: ModelConn }>(path, { method: 'PATCH', body: payload })
        : await api<{ connection: ModelConn }>(base, { method: 'POST', body: { kind, ...payload } });
      const next = { ...saved.connection, usedBy: conn?.usedBy ?? 0 };
      setConn(next);
      setKey('');
      setReplacing(!next.hasKey);
      const test = await api<{ ok: boolean; message: string }>(
        `${base}/${encodeURIComponent(next.id)}/test`,
        {
          method: 'POST',
          body: {},
        },
      );
      setResult({
        ok: test.ok,
        keyNote: next.hasKey ? t(`已存好（••••${next.keyLast4}）。`) : t('已存好。'),
        message: t(test.message),
      });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-editor">
      <div className="modal-body">
        <h3>{initial ? t(`編輯模型設定：${initial.name}`) : t(`新增模型設定 · ${projectName}`)}</h3>
        <form id="mc-form" className="stack" autoComplete="off" onSubmit={e => void save(e)}>
          {conn ? (
            <p className="muted small">{t(`種類：${conn.kindLabel}`)}</p>
          ) : (
            <div className="field">
              <span className="field-label">{t('種類')}</span>
              <div className="seg-scope mc-kinds" role="group">
                {data.kinds.map(k => (
                  <button
                    key={k.key}
                    type="button"
                    data-kind={k.key}
                    aria-pressed={k.key === kind}
                    onClick={() => pickKind(k.key)}
                  >
                    {k.key === 'ollama' ? t('Ollama（地端）') : t(k.label)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <label>
            {t('名稱（AI 選設定時看到的）')}
            <input
              name="name"
              maxLength={40}
              required
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={t('例如：Gemini 免費額度')}
            />
          </label>
          <div className="field">
            <label htmlFor="mc-url" className="field-label">
              {t('網址')}
            </label>
            <div className="mc-urlrow">
              <input
                id="mc-url"
                name="url"
                value={url}
                spellCheck={false}
                aria-invalid={check ? !check.ok : undefined}
                aria-describedby={`${fieldId}-url-note`}
                onChange={e => changeUrl(e.target.value)}
              />
              <span className="mc-urltag">
                {check?.ok && (
                  <>
                    <span className={`pill-tag ${check.official ? 'blue' : 'purple'}`}>
                      {check.official ? t('官方') : t('私人模型')}
                    </span>
                    {check.insecure && <span className="pill-tag yellow">{t('未加密')}</span>}
                  </>
                )}
              </span>
            </div>
            <div className="mc-urlnote" id={`${fieldId}-url-note`}>
              <UrlNote check={check} kind={kindOf(kind)} onOfficial={() => setUrl(kindOf(kind)?.url ?? '')} />
            </div>
          </div>
          <div className="field">
            <label htmlFor={keyId} className="field-label">
              {t('API 金鑰')}
            </label>
            <div className="mc-key">
              {data.masterKey !== 'ok' ? (
                <input
                  id={keyId}
                  aria-describedby={`${fieldId}-key-note`}
                  type="password"
                  disabled
                  placeholder={t('設好主密鑰才能貼')}
                />
              ) : !replacing && conn ? (
                <div className="mc-keyrow">
                  <input
                    id={keyId}
                    aria-describedby={`${fieldId}-key-note`}
                    value={`••••${conn.keyLast4 ?? ''}`}
                    disabled
                  />
                  <button type="button" className="btn small" onClick={() => setReplacing(true)}>
                    {t('換金鑰')}
                  </button>
                  <button type="button" className="btn small danger-outline" onClick={removeKey}>
                    {t('刪除')}
                  </button>
                </div>
              ) : (
                <input
                  id={keyId}
                  aria-describedby={`${fieldId}-key-note ${fieldId}-key-format`}
                  type="password"
                  name="key"
                  autoComplete="new-password"
                  value={key}
                  onChange={e => setKey(e.target.value)}
                  placeholder={keyHint}
                />
              )}
            </div>
            <span id={`${fieldId}-key-format`} className="sr-only">
              {keyHint}
            </span>
            <span id={`${fieldId}-key-note`} className="field-hint">
              {t(
                '只有專案負責人和管理員能貼。會加密後存在伺服器，之後只顯示末 4 碼，看不到也拿不回完整金鑰。費用算在這把金鑰上。',
              )}
            </span>
          </div>
          <div className="field">
            <span className="field-label">{t('可用模型')}</span>
            <div className="mc-models">
              <div className="row">
                <span className="muted small">
                  {found?.length ? t(`從供應者讀到 ${found.length} 個`) : ''}
                </span>
                <span className="grow" />
                <button type="button" className="link small" onClick={() => void discover()}>
                  {t('從供應者讀取 ↻')}
                </button>
              </div>
              {found && !found.length && (
                <p className="muted small">{t('這台沒有提供模型清單，請手動輸入，一行一個')}</p>
              )}
              {useChecks ? (
                <>
                  <div className="mc-checks">
                    {list.map(m => (
                      <label key={m} className="chk">
                        <input
                          type="checkbox"
                          name="model"
                          value={m}
                          checked={checked.includes(m)}
                          onChange={e =>
                            setChecked(c => (e.target.checked ? [...c, m] : c.filter(x => x !== m)))
                          }
                        />{' '}
                        {m}
                      </label>
                    ))}
                  </div>
                  <span className="field-hint">{t('勾的才給 AI 選。')}</span>
                </>
              ) : (
                <textarea
                  name="modelsText"
                  rows={3}
                  value={text}
                  onChange={e => setText(e.target.value)}
                  placeholder={t('一行一個，例如 gemini-2.5-flash')}
                />
              )}
            </div>
          </div>
          <p className={`mc-result${result ? (result.ok ? ' ok' : ' bad') : ''}`} role="status">
            {result && (
              <>
                <span>{result.ok ? '✓' : '⚠'}</span> <span>{result.keyNote}</span>
                <span>{result.message}</span>
              </>
            )}
          </p>
          <p className="error" role="alert">
            {error}
          </p>
        </form>
      </div>
      <div className="settings-editor-actions">
        <button type="button" className="btn" data-mc="back" onClick={onBack}>
          {t('‹ 返回')}
        </button>
        <button type="submit" form="mc-form" className="btn primary" disabled={saving}>
          {t('儲存並測試')}
        </button>
      </div>
    </div>
  );
}
