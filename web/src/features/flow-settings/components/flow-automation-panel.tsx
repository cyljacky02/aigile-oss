// 專案設定「連線與腳本」
// 秘密存了就看不到；一般成員只看名稱、類型、什麼時候用、狀態；腳本只能在本機登記
import { useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { useParticipants } from '../../../shared/api/queries';
import { L, t } from '../../../shared/i18n';
import { memberIn } from '../../../shared/permissions/members';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import { useWorkflowConfig } from '../queries';
import automationStyles from './automation/flow-automation.css?url&no-inline';
import { ConnectionDialog, type DialogRequest } from './automation/connection-dialog';
import { ConnectionDrawer, type DrawerTab } from './automation/connection-drawer';
import { ConnectionList } from './automation/connection-list';
import { DeliveryHistory } from './automation/delivery-history';
import { MoreIcon } from './automation/icons';
import { usesOf } from './automation/labels';
import { ScriptsTab } from './automation/scripts-tab';
import type { FlowAutomationResponse, FlowConnection, TestResult, UsageFlow } from './automation/types';
import { FlowTemplatesTab, type TemplateEditing } from './flow-templates-tab';

type Tab = 'conns' | 'scripts' | 'templates' | 'history';
const connPath = (c: FlowConnection) => `/connections/${encodeURIComponent(c.id)}`;

export function FlowAutomationPanel({ project }: { project: string }) {
  const base = `/api/projects/${encodeURIComponent(project)}/flow-ext`;
  const key = ['flow-ext', project];
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: () => api<FlowAutomationResponse>(base),
    staleTime: 30_000,
  });
  const workflow = useWorkflowConfig(project);
  const participants = useParticipants();
  const [tab, setTab] = useState<Tab>('conns');
  const [selected, setSelected] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('log');
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [editing, setEditing] = useState<TemplateEditing | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [testing, setTesting] = useState('');
  const [busy, setBusy] = useState(false);

  const data = query.data;
  if (query.error) return <p className="error">{(query.error as Error).message}</p>;
  if (!data) return <p className="muted">{t('讀取中…')}</p>;

  const can = data.canManage;
  const flows = ((workflow.data?.flows ?? []) as unknown as UsageFlow[]).filter(f =>
    f.steps?.some(s => s.version === 2),
  );
  const people = (participants.data ?? [])
    .filter(p => p.memberType === 'human' && p.status !== 'deleted' && memberIn(p, project))
    .map(p => ({ id: p.participantId, name: p.name }));
  const conn = data.connections.find(c => c.id === selected) ?? null;

  const apply = (next: FlowAutomationResponse) => qc.setQueryData(key, next);
  const reload = () => qc.invalidateQueries({ queryKey: key });

  /** 寫入後伺服器回整頁資料 */
  async function write(path: string, method: string, body: unknown, done: string) {
    setBusy(true);
    try {
      apply(await api<FlowAutomationResponse>(base + path, { method, body }));
      toast(done);
    } catch (error) {
      toast((error as Error).message);
    }
    setBusy(false);
  }

  async function setOn(on: boolean) {
    if (!on) {
      const ok = await confirmDialog({
        title: L('全部暫停？', 'Pause all?'),
        message: L(
          '暫停後通知不會送；自動步驟會直接改找人處理。',
          'Nothing is sent while paused; automatic steps go straight to a person.',
        ),
        confirmText: L('全部暫停', 'Pause all'),
      });
      if (!ok) return;
    }
    await write('', 'PUT', { on }, on ? L('已恢復', 'Resumed') : L('已全部暫停', 'All paused'));
  }

  async function remove(c: FlowConnection) {
    const auto = usesOf(c, flows).filter(u => u.auto);
    const ok = await confirmDialog({
      title: L(`刪除「${c.name}」？`, `Delete "${c.name}"?`),
      message: (
        <ul className="fa-ul">
          {auto.length > 0 && (
            <li>
              {L('這幾步會改找人處理：', 'These steps will ask a person instead: ') +
                auto.map(u => u.full).join(L('、', ', '))}
            </li>
          )}
          <li>
            {L(
              '用到它的通知不會再送。紀錄仍保留 30 天。',
              'Its notifications stop. Delivery records stay for 30 days.',
            )}
          </li>
          <li>{L('不能復原。', 'This cannot be undone.')}</li>
        </ul>
      ),
      confirmText: t('刪除'),
      danger: true,
    });
    if (!ok) return;
    setSelected(null);
    await write(connPath(c), 'DELETE', undefined, L('已刪除', 'Deleted'));
  }

  async function test(c: FlowConnection) {
    setTesting(c.id);
    const result = await api<TestResult>(`${base}${connPath(c)}/test`, { method: 'POST', body: {} }).catch(
      (error: Error): TestResult => ({ ok: false, error: error.message }),
    );
    setTests(all => ({ ...all, [c.id]: result }));
    setTesting('');
    void qc.invalidateQueries({ queryKey: ['flow-ext-deliveries', project] });
    void reload();
  }

  const tabs: Array<[Tab, string, number | '']> = [
    ['conns', L('連線', 'Connections'), data.connections.length],
    ['scripts', L('電腦上的腳本', 'Scripts on computers'), data.scripts.length],
  ];
  if (can) tabs.push(['templates', L('範本', 'Templates'), data.templates?.length ?? 0]);
  tabs.push(['history', L('送出紀錄', 'Delivery history'), '']);

  return (
    <div className="fa" data-testid="flow-automation-panel">
      <link rel="stylesheet" href={automationStyles} precedence="default" />
      <div className="fa-top">
        <div className="fa-tabs" role="tablist">
          {tabs.map(([k, name, count]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              data-fa-tab={k}
              data-testid={`flow-tab-${k}`}
              onClick={() => setTab(k)}
            >
              {name} <span className="muted">{count}</span>
            </button>
          ))}
        </div>
        {tab === 'conns' && (
          <button
            type="button"
            className={`btn small${can ? ' primary' : ''}`}
            data-fa="new"
            data-testid="flow-conn-add"
            disabled={!can}
            title={can ? undefined : L('只有管理員能建連線', 'Only admins can add connections')}
            onClick={() => setDialog({})}
          >
            {L('＋ 新增連線', '+ Add connection')}
          </button>
        )}
        {tab === 'templates' && (
          <button
            type="button"
            className="btn small primary"
            onClick={() => setEditing({ template: null, isEdit: false })}
          >
            {L('＋ 新增範本', '+ Add template')}
          </button>
        )}
        {can && (
          <PanelMenu
            on={data.on}
            sendTitle={data.sendTitle}
            onToggle={() => void setOn(!data.on)}
            onTitle={sendTitle => void write('', 'PUT', { sendTitle }, L('已儲存', 'Saved'))}
          />
        )}
      </div>
      <div className={`fa-two${conn && tab === 'conns' ? '' : ' solo'}`}>
        <section className="fa-mainc">
          {tab === 'conns' ? (
            <ConnectionList
              data={data}
              flows={flows}
              people={people}
              selected={selected}
              busy={busy}
              onSelect={id => {
                setSelected(selected === id ? null : id);
                setDrawerTab('log');
              }}
              onToggle={c =>
                void write(
                  connPath(c),
                  'PUT',
                  { enabled: !c.enabled },
                  c.enabled ? L('已暫停', 'Paused') : L('已打開', 'Turned on'),
                )
              }
              onUpgrade={c => {
                const latest = data.templates?.find(x => x.id === c.template?.id);
                if (latest) setDialog({ conn: c, only: 2, upgrade: latest });
              }}
              onPreset={preset => setDialog({ preset })}
              onScripts={() => setTab('scripts')}
              onResume={() => void setOn(true)}
              onFailTo={failTo => void write('', 'PUT', { failTo }, L('已儲存', 'Saved'))}
            />
          ) : tab === 'scripts' ? (
            <ScriptsTab project={project} scripts={data.scripts} />
          ) : tab === 'templates' ? (
            <FlowTemplatesTab
              endpoint={`${base}/templates`}
              own="project"
              templates={data.templates ?? []}
              editing={editing}
              onEditing={setEditing}
              onSaved={reload}
            />
          ) : (
            <DeliveryHistory project={project} connection="" canManage={can} />
          )}
        </section>
        {conn && tab === 'conns' && (
          <ConnectionDrawer
            key={conn.id}
            project={project}
            conn={conn}
            flows={flows}
            canManage={can}
            tab={drawerTab}
            test={tests[conn.id]}
            testing={testing === conn.id}
            busy={busy}
            onTab={setDrawerTab}
            onClose={() => setSelected(null)}
            onEdit={only => setDialog({ conn, only })}
            onTest={() => void test(conn)}
            onDelete={() => void remove(conn)}
            onPolicy={patch => void write(connPath(conn), 'PUT', patch, L('已儲存', 'Saved'))}
          />
        )}
      </div>
      {dialog && (
        <ConnectionDialog
          {...dialog}
          base={base}
          data={data}
          flows={flows}
          onClose={() => setDialog(null)}
          onSaved={next => {
            apply(next);
            if (!dialog.conn && next.created) {
              setSelected(next.created);
              setDrawerTab('log');
            }
            setDialog(null);
            void qc.invalidateQueries({ queryKey: ['flow-ext-deliveries', project] });
          }}
        />
      )}
    </div>
  );
}

function PanelMenu(props: {
  on: boolean;
  sendTitle: boolean;
  onToggle: () => void;
  onTitle: (on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="fa-menu">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button type="button" className="ic" data-fa="menu" aria-label={L('更多', 'More')}>
            <MoreIcon />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content align="end" sideOffset={4} style={{ zIndex: 20 }}>
            <div className="fa-pop" role="menu" style={{ position: 'static' }}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  props.onToggle();
                }}
              >
                {props.on ? L('全部暫停', 'Pause all') : L('全部恢復', 'Resume all')}
              </button>
              <label className="chk">
                <input
                  type="checkbox"
                  data-fa-m="title"
                  checked={props.sendTitle}
                  onChange={e => {
                    setOpen(false);
                    props.onTitle(e.target.checked);
                  }}
                />{' '}
                {L('沒設內容的舊連線也帶標題', 'Old connections without content settings include the title')}
              </label>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
