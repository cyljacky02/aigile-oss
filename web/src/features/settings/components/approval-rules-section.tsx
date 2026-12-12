import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { formatDateTime, L, t } from '../../../shared/i18n';
import { toast } from '../../../shared/ui/toast';

interface ApprovalRule {
  id?: string;
  name?: string;
  method: string;
}

interface ApprovalConfig {
  editable: boolean;
  flowV2?: boolean;
  revision: number;
  rules: ApprovalRule[];
  custom: ApprovalRule[];
  history: { revision: number; by: string; at: string }[];
}

const getOperations = (): [string, string][] => [
  ['commit', L('提交', 'Commit')],
  ['pushMain', L('推主分支', 'Push to main')],
  ['deploy', L('部署', 'Deploy')],
  ['migrate', L('正式資料庫遷移', 'Production database migration')],
  ['deleteData', L('刪資料', 'Delete data')],
  ['publishOrPay', L('對外發布與付費', 'Publish externally or pay')],
  ['personalData', L('上傳個資', 'Upload personal data')],
  ['otherCards', L('改別人的卡', 'Change another member’s card')],
];

const getMethods = (): [string, string][] => [
  ['existing', L('照目前規則', 'Keep existing rules')],
  ['card', L('在卡片流程按', 'Approve in the card workflow')],
  ['group', L('在群組請示按', 'Approve in the group request')],
  ['agent', L('在 AI 視窗問', 'Ask in the AI session')],
  ['announce', L('先公告', 'Announce first')],
  ['notify', L('不用先問，做完通知', 'Notify afterward')],
];

const getTemplates = (): [string, string][] => [
  ['existing', L('照現在', 'Keep current rules')],
  ['platform', L('都在平台按', 'Approve in Aigile')],
  ['quiet', L('少打擾', 'Fewer interruptions')],
  ['strict', L('最嚴', 'Strictest')],
];

const STRICTNESS: Record<string, number> = {
  existing: 4,
  card: 4,
  group: 4,
  agent: 3,
  announce: 2,
  notify: 1,
};

const CARD_IDS = new Set(['commit', 'pushMain', 'deploy', 'migrate']);

export function SettingsApprovalRulesSection({
  projectId,
  projectName,
  editable,
}: {
  projectId: string;
  projectName: string;
  editable: boolean;
}) {
  const qc = useQueryClient();
  const path = `/api/projects/${encodeURIComponent(projectId)}/approval-rules`;
  const q = useQuery({
    queryKey: [...keys.projects(), projectId, 'approval-rules'],
    queryFn: () => api<ApprovalConfig>(path),
  });

  if (q.isLoading) return <p className="muted">{t('載入中…')}</p>;
  if (!q.data) return <p className="error">{(q.error as Error)?.message}</p>;

  return (
    <ApprovalRulesForm
      key={q.data.revision}
      config={q.data}
      path={path}
      projectName={projectName}
      canEdit={editable && q.data.editable}
      onSaved={() =>
        void qc.invalidateQueries({ queryKey: [...keys.projects(), projectId, 'approval-rules'] })
      }
    />
  );
}

function ApprovalRulesForm({
  config,
  path,
  projectName,
  canEdit,
  onSaved,
}: {
  config: ApprovalConfig;
  path: string;
  projectName: string;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const original = [...config.rules, ...config.custom].map(r => ({ ...r }));
  const [rules, setRules] = useState<ApprovalRule[]>(() => original.map(r => ({ ...r })));
  const [confirmName, setConfirmName] = useState('');
  const [saving, setSaving] = useState(false);

  const keyOf = (r: ApprovalRule) => r.id ?? (r.name || '').trim();
  const clean = (all: ApprovalRule[]) =>
    all.map(r => (r.id ? { id: r.id, method: r.method } : { name: (r.name || '').trim(), method: r.method }));

  const changed = JSON.stringify(clean(rules)) !== JSON.stringify(clean(original));

  const loosens = (() => {
    const before = new Map(original.map(r => [keyOf(r), r.method]));
    return (
      rules.some(r => (STRICTNESS[r.method] ?? 4) < (STRICTNESS[before.get(keyOf(r)) || 'existing'] ?? 4)) ||
      original.some(r => !r.id && r.method !== 'existing' && !rules.some(n => keyOf(n) === keyOf(r)))
    );
  })();

  function applyTemplate(tpl: string) {
    const chosen = (id?: string) => {
      const flowCommit = id === 'commit' && config.flowV2;
      if (tpl === 'existing') return flowCommit ? 'card' : 'existing';
      if (tpl === 'platform') return 'group';
      if (tpl === 'strict') return id && CARD_IDS.has(id) ? 'card' : 'group';
      return flowCommit ? 'card' : 'announce';
    };
    setRules(prev => prev.map(r => ({ ...r, method: chosen(r.id) })));
  }

  async function save() {
    if (loosens && confirmName.trim() !== projectName) {
      toast(
        L(
          '請輸入完整專案名稱以確認放寬規則',
          'Enter the full project name to confirm less restrictive rules',
        ),
      );
      return;
    }
    setSaving(true);
    try {
      await api(path, {
        method: 'PUT',
        body: {
          revision: config.revision,
          rules: rules.filter(r => r.id),
          custom: rules.filter(r => !r.id && (r.name || '').trim()),
          ...(loosens ? { confirmProjectName: confirmName.trim() } : {}),
        },
      });
      onSaved();
      toast(L('已儲存', 'Saved'));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const operations = getOperations();
  const methods = getMethods();
  const templates = getTemplates();

  const methodName = (m: string) => {
    const f = methods.find(([id]) => id === m) ?? methods[0]!;
    return f[1];
  };

  return (
    <div className="approval-rules stack">
      <h3>{L('起點範本', 'Starting templates')}</h3>
      <div className="approval-rule-templates row wrap">
        {templates.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="btn"
            data-rule-template={id}
            disabled={!canEdit}
            onClick={() => applyTemplate(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <h3>{L('平常怎麼問', 'How to ask')}</h3>
      <div className="stack">
        {rules.map((rule, i) => {
          const op = operations.find(([id]) => id === rule.id);
          const choices = methods.filter(([id]) => id !== 'card' || (rule.id && CARD_IDS.has(rule.id)));
          return (
            <div key={i} className="approval-rule-row" data-rule-row={i}>
              {op ? (
                <label htmlFor={`approval-method-${i}`}>{op[1]}</label>
              ) : (
                <input
                  data-rule-name
                  aria-label={L('自訂事項', 'Custom action')}
                  maxLength={80}
                  disabled={!canEdit}
                  value={rule.name || ''}
                  onChange={e =>
                    setRules(prev => prev.map((r, idx) => (idx === i ? { ...r, name: e.target.value } : r)))
                  }
                />
              )}
              <select
                id={`approval-method-${i}`}
                data-rule-method
                aria-label={op ? undefined : L('怎麼問', 'How to ask')}
                value={rule.method}
                disabled={!canEdit}
                onChange={e =>
                  setRules(prev => prev.map((r, idx) => (idx === i ? { ...r, method: e.target.value } : r)))
                }
              >
                {choices.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              {!op && canEdit && (
                <button
                  type="button"
                  className="btn small"
                  data-rule-remove
                  onClick={() => setRules(prev => prev.filter((_, idx) => idx !== i))}
                >
                  {L('移除', 'Remove')}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {canEdit && (
        <div className="row">
          <button
            type="button"
            className="btn small"
            data-rule-add
            onClick={() => setRules(prev => [...prev, { name: '', method: 'existing' }])}
          >
            {L('新增事項', 'Add an action')}
          </button>
          {changed && (
            <>
              <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
                {saving ? t('儲存中…') : t('儲存')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => setRules(original.map(r => ({ ...r })))}
              >
                {t('取消')}
              </button>
            </>
          )}
        </div>
      )}
      <p className="muted small">
        {L(
          '未設定的專案沿用原本的規則。新版流程的提交由卡片同意。',
          'Projects without settings keep their existing rules. New workflows use card approval for commits.',
        )}
      </p>
      {canEdit && loosens && (
        <label className="field approval-rule-confirm">
          <span>
            {L(
              '放寬規則前，輸入完整專案名稱',
              'Enter the full project name to confirm less restrictive rules',
            )}
          </span>
          <input
            data-rule-confirm
            autoComplete="off"
            value={confirmName}
            onChange={e => setConfirmName(e.target.value)}
          />
        </label>
      )}
      <h3>{L('AI 會讀到的規則', 'Rules the AI will read')}</h3>
      <ul>
        {rules
          .map(r => {
            const op = operations.find(([id]) => id === r.id);
            const name = op ? op[1] : (r.name || '').trim();
            return name ? { name, method: methodName(r.method) } : null;
          })
          .filter((x): x is { name: string; method: string } => !!x)
          .map((item, i) => (
            <li key={i}>
              <strong>{item.name}</strong> · {item.method}
            </li>
          ))}
      </ul>
      <h3>{L('修改紀錄', 'Change history')}</h3>
      <ul>
        {config.history.length ? (
          config.history.map((entry, i) => (
            <li key={i}>
              {L(`第 ${entry.revision} 版`, `Revision ${entry.revision}`)} · {entry.by} ·{' '}
              {formatDateTime(entry.at)}
            </li>
          ))
        ) : (
          <li>{L('目前沒有修改紀錄。', 'No changes yet.')}</li>
        )}
      </ul>
    </div>
  );
}
