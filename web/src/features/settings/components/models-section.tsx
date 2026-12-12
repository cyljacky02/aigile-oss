// 專案設定 › 模型設定（舊版 projModelsHtml）：清單、今天用量、測試連線、變更紀錄；表單在 model-form
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { L, lang, t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import { ModelForm } from './model-form';
import { fmtK, mcLogText, mcTime, STATUS, type ModelConn, type ProjectModelsRes } from './model-types';

export function SettingsModelsSection({
  projectId,
  projectName,
  editable,
}: {
  projectId: string;
  projectName: string;
  editable: boolean;
}) {
  const qc = useQueryClient();
  const base = `/api/projects/${encodeURIComponent(projectId)}/model-connections`;
  const queryKey = [...keys.projects(), projectId, 'model-connections'];
  const q = useQuery({ queryKey, queryFn: () => api<ProjectModelsRes>(base) });
  const [editing, setEditing] = useState<ModelConn | 'new' | null>(null);
  const reload = () => qc.invalidateQueries({ queryKey });

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (!q.data) return <p className="error">{(q.error as Error)?.message}</p>;
  const data = q.data;

  if (editing)
    return (
      <ModelForm
        base={base}
        projectName={projectName}
        data={data}
        initial={editing === 'new' ? null : editing}
        onSaved={() => void reload()}
        onBack={() => {
          setEditing(null);
          void reload();
        }}
      />
    );

  return (
    <ModelList
      base={base}
      data={data}
      edit={editable && data.canEdit}
      projectName={projectName}
      onNew={() => setEditing('new')}
      onEdit={setEditing}
      reload={reload}
    />
  );
}

function ModelList({
  base,
  data,
  edit,
  projectName,
  onNew,
  onEdit,
  reload,
}: {
  base: string;
  data: ProjectModelsRes;
  edit: boolean;
  projectName: string;
  onNew: () => void;
  onEdit: (conn: ModelConn) => void;
  reload: () => Promise<void>;
}) {
  const leads = data.leaders?.length ? data.leaders.join('、') : t('未設定');
  // 中文名字沒帶「專案」才補上；英文句型自己有 project，不補
  const label = lang() === 'en' || projectName.endsWith('專案') ? projectName : projectName + '專案'; // i18n-ok
  const empty = edit
    ? t(`${label}還沒有模型設定，雲端 AI 要先有一組金鑰才能用。`)
    : t(`${label}還沒有模型設定，請找專案負責人（${leads}）或管理員設定。`);
  return (
    <div className="mc-page" id="mc-proj">
      {edit && data.masterKey !== 'ok' && (
        <div className="cl-alert" role="alert">
          {t(
            '⚠ 還不能存 API 金鑰：伺服器沒有地方放主密鑰（金鑰要用它加密）。平台版要先開通專案文件區（R2）；或請負責部署的人設定 AIGILE_MASTER_KEY（32 個以上隨機字元），重開服務。設好重新整理這頁。',
          )}
        </div>
      )}
      <div className="row mc-head">
        <p className="muted small">
          {edit
            ? t('只有專案負責人和管理員能新增、換金鑰、刪除。這個專案的雲端 AI 只能用這裡的設定。')
            : t(`只有專案負責人（${leads}）和管理員能改。要新增或換金鑰請找他們。`)}
        </p>
        {edit && (
          <>
            <span className="grow" />
            <button type="button" className="btn primary small" data-mc="new" onClick={onNew}>
              {t('＋ 新增')}
            </button>
          </>
        )}
      </div>
      {edit && data.hosted && (
        <p className="muted small">
          {t('平台版只能用 Gemini、OpenAI、Anthropic 的官方網址；要接公司地端模型請用開源版。')}
        </p>
      )}
      {data.connections.length ? (
        data.connections.map(c => (
          <ConnectionRow key={c.id} base={base} conn={c} edit={edit} onEdit={onEdit} reload={reload} />
        ))
      ) : (
        <p className="mc-empty">{empty}</p>
      )}
      <p className="mc-bill">{t('費用算在這個專案貼的金鑰上，用量也記在本專案。')}</p>
      {edit && <ChangeLog data={data} />}
    </div>
  );
}

function ConnectionRow({
  base,
  conn,
  edit,
  onEdit,
  reload,
}: {
  base: string;
  conn: ModelConn;
  edit: boolean;
  onEdit: (conn: ModelConn) => void;
  reload: () => Promise<void>;
}) {
  const [testing, setTesting] = useState(false);
  const path = `${base}/${encodeURIComponent(conn.id)}`;
  const [tone, status] = STATUS[conn.status ?? 'untested'] ?? STATUS.untested!;
  const used = conn.usedBy ?? 0;

  async function test() {
    setTesting(true);
    try {
      const r = await api<{ ok: boolean; message: string }>(`${path}/test`, { method: 'POST', body: {} });
      toast((r.ok ? '✓ ' : '⚠ ') + t(r.message));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setTesting(false);
      await reload();
    }
  }

  async function remove() {
    const ok = await confirmDialog({
      title: t(`刪除「${conn.name}」？`),
      danger: true,
      confirmText: t('刪除整組設定'),
      message: used
        ? L(
            `刪除後用這組的 ${used} 隻 AI 會叫不醒。不能復原，要用得重新設定一組。`,
            `After deleting, the ${used} AIs using it can't be woken. This can't be undone.`,
          )
        : t('還沒有 AI 用這組設定。刪除後不能復原，要用得重新設定一組。'),
    });
    if (!ok) return;
    try {
      await api(path, { method: 'DELETE' });
      toast(t('已刪除'));
    } catch (err) {
      toast((err as Error).message);
    }
    await reload();
  }

  return (
    <div className="pm-card mc-row" data-mc-id={conn.id}>
      <div className="mc-top">
        <b>{conn.name}</b>
        {conn.official ? (
          <span className="pill-tag blue">{t('官方')}</span>
        ) : (
          <span className="pill-tag purple">{t('私人模型')}</span>
        )}
        {conn.insecure && <span className="pill-tag yellow">{t('未加密')}</span>}
        <span className={`pill-tag ${tone}`}>{t(status)}</span>
        <span className="grow" />
        <span className="muted small">{t(`${used} 隻 AI`)}</span>
      </div>
      <p className="muted small mc-line">
        <span>{t(conn.kindLabel)}</span>
        {edit && <span> · {conn.hasKey ? t(`金鑰 ••••${conn.keyLast4}`) : t('不需金鑰')}</span>}
        {' · '}
        <span>{conn.models.join('、') || t('還沒勾模型')}</span>
      </p>
      <p className="small mc-today">
        {t(`今天 ${conn.today?.runs ?? 0} 輪 · ${fmtK(conn.today?.tokens ?? 0)} ${L('token', 'tokens')}`)}
      </p>
      {edit && conn.lastTest && (
        <p className={`small mc-test ${conn.status === 'ok' ? 'ok' : 'bad'}`}>
          {t(`${mcTime(conn.lastTestAt)} 測試：${conn.lastTest}`)}
        </p>
      )}
      {edit && (
        <div className="row">
          <button type="button" className="btn small" data-mc="test" disabled={testing} onClick={test}>
            {testing ? t('測試中…') : t('測試連線')}
          </button>
          <button type="button" className="btn small" data-mc="edit" onClick={() => onEdit(conn)}>
            {t('編輯')}
          </button>
          <button type="button" className="btn small danger-outline" data-mc="delete" onClick={remove}>
            {t('刪除')}
          </button>
        </div>
      )}
    </div>
  );
}

function ChangeLog({ data }: { data: ProjectModelsRes }) {
  const log = data.log ?? [];
  return (
    <div className="pm-card">
      <div className="pm-card-head">
        <strong>{t('變更紀錄')}</strong>
      </div>
      {log.length ? (
        <>
          <table className="pm-table mc-log mc-wide">
            <caption className="sr-only">{t('變更紀錄')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('時間')}</th>
                <th scope="col">{t('誰')}</th>
                <th scope="col">{t('做了什麼')}</th>
              </tr>
            </thead>
            <tbody>
              {log.map((entry, i) => (
                <tr key={i}>
                  <td>{mcTime(entry.at)}</td>
                  <td>{entry.byName === '系統' ? t('系統') : entry.byName}</td>
                  <td>{mcLogText(entry)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="mc-log-list mc-narrow">
            {log.map((entry, i) => (
              <li key={i}>
                <span className="muted small">
                  {mcTime(entry.at)} · {entry.byName === '系統' ? t('系統') : entry.byName}
                </span>
                <span>{mcLogText(entry)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small pm-pad">{t('還沒有紀錄。')}</p>
      )}
    </div>
  );
}
