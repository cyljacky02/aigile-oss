import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Modal } from '../../../shared/ui/modal';
import type { MyAiItem } from '../types';

type Trigger = { type: 'schedule'; days: number[]; time: string } | { type: 'event'; event: string };
interface RuleFields {
  name?: string;
  project: string;
  trigger: Trigger;
  timezone: string;
  action: 'summary' | 'blocked' | 'anomalies';
  notify: ('owner' | 'agent')[];
  timeoutMinutes: number;
  onTimeout: 'notify_owner' | 'renotify' | 'expire';
}
interface Run {
  runId: string;
  slot: string;
  state: string;
  digest: {
    complete: boolean;
    openCount?: number | null;
    blockedCount?: number | null;
    blocked?: string[];
    anomalyCount?: number;
    anomalies?: Record<string, string[]>;
  } | null;
}
interface Rule extends RuleFields {
  id: string;
  name: string;
  status: 'active' | 'paused' | 'suspended';
  reason: string | null;
  effective: boolean;
  source: string;
  version: number;
  nextRuns: { at: string; local: string }[];
  lastRun: Run | null;
}
interface Preview {
  needsClarification: boolean;
  questions?: { field: string; reason: string }[];
  previewId?: string;
  rule?: RuleFields & { name: string };
  nextRuns?: { local: string }[];
  allowed?: boolean;
  paused?: boolean;
}

const weekdays = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'];
const actions = { summary: '進度摘要', blocked: '受阻檢查', anomalies: '異常檢查' };
const targets = { owner: '通知我（Aigile）', agent: '交給外部代理' };
const dispositions = {
  notify_owner: '逾時通知我',
  renotify: '逾時再通知祕書一次，仍未處理再通知我',
  expire: '逾時直接結束',
};
const statuses = { active: '生效中', paused: '已暫停', suspended: '已停用（權限不足）' };
const runStates: Record<string, string> = {
  pending: '待處理',
  delivered: '已送達 Aigile',
  completed: '已完成',
  failed: '處理失敗',
  timed_out: '逾時未處理',
  missed: '已錯過',
  resolved: '條件已解除',
  stopped: '已停止',
};
const fieldNames: Record<string, string> = {
  project: '專案',
  trigger: '觸發方式',
  'trigger.days': '星期',
  'trigger.time': '時間',
  'trigger.event': '條件',
  timezone: '時區',
  action: '工作',
  notify: '通知對象',
  timeoutMinutes: '時限（分鐘）',
  onTimeout: '逾時處置',
};

function when(rule: RuleFields) {
  if (rule.trigger.type === 'event') return t('卡片受阻時');
  return `${rule.trigger.days.map(d => t(weekdays[d - 1])).join('、')} ${rule.trigger.time} (${rule.timezone})`;
}

export function SecretaryRules({ ai, projects }: { ai: MyAiItem; projects: MyProjects }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn small" onClick={() => setOpen(true)}>
        {t('長期管理規則')}
      </button>
      {open && <RulesDialog ai={ai} projects={projects} close={() => setOpen(false)} />}
    </>
  );
}

function RulesDialog({ ai, projects, close }: { ai: MyAiItem; projects: MyProjects; close: () => void }) {
  const path = `/api/my-ais/${encodeURIComponent(ai.participantId)}/secretary/rules`;
  const queryKey = keys.secretaryRules(ai.participantId);
  const list = useQuery({ queryKey, queryFn: () => api<{ items: Rule[] }>(path), gcTime: 0 });
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'pause' | 'resume' | 'delete' }) =>
      action === 'delete'
        ? api(`${path}/${id}`, { method: 'DELETE' })
        : api(`${path}/${id}/${action}`, { method: 'POST', body: {} }),
    onSuccess: async () => {
      setRemoving(null);
      await list.refetch();
    },
  });
  const error = act.error ?? list.error;
  return (
    <Modal title={t('長期管理規則')} sub={ai.name} onClose={close}>
      <div className="stack" style={{ overflowWrap: 'anywhere' }}>
        <p className="muted small">
          {t('規則只決定何時檢查與通知誰，不授予權限；每次執行都會重新檢查祕書委託與分享設定。')}
        </p>
        {error && (
          <p role="alert" className="error">
            {error.message}
          </p>
        )}
        {list.isPending && <p role="status">{t('載入中…')}</p>}
        {list.data && !list.data.items.length && <p>{t('尚無規則')}</p>}
        {list.data?.items.map(rule => (
          <section key={rule.id} className="field" data-testid="rule-row">
            <div>
              <b>{rule.name}</b> · {projects.name(rule.project)} · {t(statuses[rule.status])}
              {rule.status === 'active' && !rule.effective && ` · ${t('目前沒有權限，不會執行')}`}
            </div>
            <div className="muted small">
              {when(rule)} · {t(actions[rule.action])} · {rule.notify.map(n => t(targets[n])).join('、')} ·{' '}
              {t('時限')} {rule.timeoutMinutes} {t('分鐘')} · {t(dispositions[rule.onTimeout])}
              {rule.source === 'chatgpt' && ` · ${t('由 ChatGPT 建立')}`}
            </div>
            {rule.nextRuns[0] && (
              <div className="muted small">
                {t('下次執行')}：{rule.nextRuns[0].local}
              </div>
            )}
            {rule.lastRun && (
              <div className="muted small">
                {t('最近一次')}：{t(runStates[rule.lastRun.state] ?? rule.lastRun.state)}
              </div>
            )}
            <div>
              <button
                className="btn small"
                disabled={act.isPending}
                onClick={() =>
                  act.mutate({ id: rule.id, action: rule.status === 'active' ? 'pause' : 'resume' })
                }
              >
                {rule.status === 'active' ? t('暫停') : t('恢復')}
              </button>{' '}
              <button className="btn small" onClick={() => setEditing(rule)}>
                {t('修改')}
              </button>{' '}
              <button className="btn small" onClick={() => setHistory(history === rule.id ? null : rule.id)}>
                {t('執行紀錄')}
              </button>{' '}
              <button className="btn small" onClick={() => setRemoving(rule.id)}>
                {t('刪除')}
              </button>
            </div>
            {removing === rule.id && (
              <div role="alert">
                {t('刪除這條規則？已排定的工作會一併停止。')}{' '}
                <button
                  className="btn small"
                  disabled={act.isPending}
                  onClick={() => act.mutate({ id: rule.id, action: 'delete' })}
                >
                  {t('確認刪除')}
                </button>{' '}
                <button className="btn small" onClick={() => setRemoving(null)}>
                  {t('取消')}
                </button>
              </div>
            )}
            {history === rule.id && (
              <Runs aiId={ai.participantId} ruleId={rule.id} path={`${path}/${rule.id}/runs`} />
            )}
          </section>
        ))}
        {editing ? (
          <RuleForm
            path={path}
            ai={ai}
            projects={projects}
            rule={editing === 'new' ? null : editing}
            done={async () => {
              setEditing(null);
              await list.refetch();
            }}
          />
        ) : (
          <div>
            <button className="btn small" disabled={!ai.projects?.length} onClick={() => setEditing('new')}>
              {t('新增規則')}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

function Runs({ aiId, ruleId, path }: { aiId: string; ruleId: string; path: string }) {
  const runs = useQuery({
    queryKey: keys.secretaryRuleRuns(aiId, ruleId),
    queryFn: () => api<{ items: Run[] }>(path),
    gcTime: 0,
  });
  if (runs.error) return <p className="error">{runs.error.message}</p>;
  if (!runs.data) return <p role="status">{t('載入中…')}</p>;
  if (!runs.data.items.length) return <p className="muted small">{t('尚未執行')}</p>;
  return (
    <ul className="muted small">
      {runs.data.items.map(run => (
        <li key={run.runId}>
          {new Date(run.slot).toLocaleString()} · {t(runStates[run.state] ?? run.state)}
          {run.digest &&
            (run.digest.anomalies
              ? ` · ${t('異常')} ${run.digest.anomalyCount ?? 0}`
              : run.digest.complete
                ? ` · ${t('未完成')} ${run.digest.openCount} · ${t('受阻')} ${run.digest.blockedCount}`
                : ` · ${t('資料未讀完')}`)}
          {run.digest?.blocked?.length ? ` (${run.digest.blocked.join('、')})` : ''}
          {run.digest?.anomalies && run.digest.anomalyCount
            ? ` (${Object.values(run.digest.anomalies).flat().join('、')})`
            : ''}
        </li>
      ))}
    </ul>
  );
}

function RuleForm({
  path,
  ai,
  projects,
  rule,
  done,
}: {
  path: string;
  ai: MyAiItem;
  projects: MyProjects;
  rule: Rule | null;
  done: () => Promise<void>;
}) {
  const scope = ai.projects ?? [];
  const [fields, setFields] = useState<RuleFields>(() =>
    rule
      ? {
          name: rule.name,
          project: rule.project,
          trigger: rule.trigger,
          timezone: rule.timezone,
          action: rule.action,
          notify: rule.notify,
          timeoutMinutes: rule.timeoutMinutes,
          onTimeout: rule.onTimeout,
        }
      : {
          project: scope[0] ?? '',
          trigger: { type: 'schedule', days: [1, 2, 3, 4, 5], time: '09:00' },
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          action: 'summary',
          notify: ['owner'],
          timeoutMinutes: 60,
          onTimeout: 'notify_owner',
        },
  );
  const [preview, setPreview] = useState<Preview | null>(null);
  const change = (next: Partial<RuleFields>) => {
    setPreview(null);
    setFields({ ...fields, ...next });
  };
  const check = useMutation({
    mutationFn: () => api<Preview>(path + '/preview', { method: 'POST', body: fields }),
    onSuccess: setPreview,
  });
  const save = useMutation({
    mutationFn: () =>
      rule
        ? api(`${path}/${rule.id}`, { method: 'PATCH', body: { ...fields, version: rule.version } })
        : api(path, { method: 'POST', body: { ...fields, previewId: preview?.previewId } }),
    onSuccess: done,
  });
  const trigger = fields.trigger;
  const error = check.error ?? save.error;
  return (
    <form
      className="stack field"
      onSubmit={e => {
        e.preventDefault();
        check.mutate();
      }}
    >
      <div className="group-title">{rule ? t('修改規則') : t('新增規則')}</div>
      <label>
        {t('規則名稱（選填）')}
        <input maxLength={60} value={fields.name ?? ''} onChange={e => change({ name: e.target.value })} />
      </label>
      <label>
        {t('專案')}
        <select value={fields.project} onChange={e => change({ project: e.target.value })}>
          {scope.map(id => (
            <option key={id} value={id}>
              {projects.name(id)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('觸發方式')}
        <select
          value={trigger.type}
          onChange={e =>
            change({
              trigger:
                e.target.value === 'event'
                  ? { type: 'event', event: 'card.blocked' }
                  : { type: 'schedule', days: [1, 2, 3, 4, 5], time: '09:00' },
            })
          }
        >
          <option value="schedule">{t('定時')}</option>
          <option value="event">{t('卡片受阻時')}</option>
        </select>
      </label>
      {trigger.type === 'schedule' && (
        <>
          <fieldset className="field">
            <legend className="field-label">{t('星期')}</legend>
            {weekdays.map((day, i) => (
              <label className="chk" key={day}>
                <input
                  type="checkbox"
                  checked={trigger.days.includes(i + 1)}
                  onChange={e =>
                    change({
                      trigger: {
                        ...trigger,
                        days: e.target.checked
                          ? [...trigger.days, i + 1].sort()
                          : trigger.days.filter(d => d !== i + 1),
                      },
                    })
                  }
                />{' '}
                {t(day)}
              </label>
            ))}
          </fieldset>
          <label>
            {t('時間')}
            <input
              type="time"
              value={trigger.time}
              onChange={e => change({ trigger: { ...trigger, time: e.target.value } })}
            />
          </label>
        </>
      )}
      <label>
        {t('時區')}
        <input value={fields.timezone} onChange={e => change({ timezone: e.target.value.trim() })} />
      </label>
      <label>
        {t('工作')}
        <select
          value={fields.action}
          onChange={e => change({ action: e.target.value as RuleFields['action'] })}
        >
          {Object.entries(actions).map(([key, name]) => (
            <option key={key} value={key}>
              {t(name)}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="field">
        <legend className="field-label">{t('通知對象')}</legend>
        {(Object.keys(targets) as (keyof typeof targets)[]).map(key => (
          <label className="chk" key={key}>
            <input
              type="checkbox"
              checked={fields.notify.includes(key)}
              onChange={e =>
                change({
                  notify: e.target.checked ? [...fields.notify, key] : fields.notify.filter(n => n !== key),
                })
              }
            />{' '}
            {t(targets[key])}
          </label>
        ))}
      </fieldset>
      <label>
        {t('時限（分鐘）')}
        <input
          type="number"
          min={5}
          max={1440}
          value={fields.timeoutMinutes}
          onChange={e => change({ timeoutMinutes: Number(e.target.value) })}
        />
      </label>
      <label>
        {t('逾時處置')}
        <select
          value={fields.onTimeout}
          onChange={e => change({ onTimeout: e.target.value as RuleFields['onTimeout'] })}
        >
          {Object.entries(dispositions).map(([key, name]) => (
            <option key={key} value={key}>
              {t(name)}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p role="alert" className="error">
          {error.message}
        </p>
      )}
      {preview?.needsClarification && (
        <div role="alert">
          {t('請補齊或修正')}：{preview.questions?.map(q => t(fieldNames[q.field] ?? q.field)).join('、')}
        </div>
      )}
      {preview?.rule && (
        <div role="status" data-testid="rule-preview">
          <div>
            <b>{preview.rule.name}</b> · {projects.name(preview.rule.project)} · {when(preview.rule)}
          </div>
          <div>
            {t(actions[preview.rule.action])} · {preview.rule.notify.map(n => t(targets[n])).join('、')} ·{' '}
            {t('時限')} {preview.rule.timeoutMinutes} {t('分鐘')} · {t(dispositions[preview.rule.onTimeout])}
          </div>
          {!!preview.nextRuns?.length && (
            <div>
              {t('接下來')}：{preview.nextRuns.map(r => r.local).join('、')}
            </div>
          )}
          {!preview.allowed && (
            <div className="error">
              {preview.paused ? t('祕書自動化已暫停，無法啟用規則。') : t('祕書目前沒有這項工作的權限。')}
            </div>
          )}
        </div>
      )}
      <div>
        <button className="btn small" type="submit" disabled={check.isPending}>
          {t('預覽')}
        </button>{' '}
        <button
          className="btn small primary"
          type="button"
          disabled={!preview?.previewId || !preview.allowed || save.isPending}
          onClick={() => save.mutate()}
        >
          {rule ? t('確認修改') : t('確認建立')}
        </button>{' '}
        <button className="btn small" type="button" onClick={() => void done()}>
          {t('取消')}
        </button>
      </div>
    </form>
  );
}
