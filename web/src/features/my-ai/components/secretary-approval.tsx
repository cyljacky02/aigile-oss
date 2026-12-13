import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api/api';
import { keys } from '../../../shared/api/keys';
import { L, t } from '../../../shared/i18n';
import { BuildPlan, type BuildChange, type BuildResult } from './build-plan';
import { DispatchPlan, type DispatchChange } from './dispatch-plan';
import { SecretaryWorkflowPreview, type WorkflowPreview } from './secretary-workflow-preview';

interface Blocker {
  code: string;
  field?: string;
  roleKey?: string;
}

interface TeamMember {
  name: string | null;
  roleKey?: string;
  role?: string;
  duties?: string;
  handoff?: string;
  state: 'executable' | 'blocked' | 'created';
  blockers: Blocker[];
  separate: { need: string; projects?: string[] }[];
}

interface Approval {
  id: string;
  version: number;
  state: 'pending' | 'approved' | 'rejected' | 'executing' | 'completed' | 'expired' | 'invalidated';
  action: string;
  agent: string;
  projectName: string;
  change: {
    title?: string;
    cardId?: string;
    version?: number;
    change?: Record<string, string>;
    owner?: { name: string };
    members?: TeamMember[];
    kept?: { name: string; memberId: string }[];
    preview?: WorkflowPreview;
    fromName?: string | null;
    toName?: string;
    text?: string;
    target?: { project: string; cardId?: string };
  } & Partial<ProjectChange> &
    Partial<DispatchChange>;
  expiresAt: string;
  result?: {
    cardId?: string;
    mode?: ProjectChange['mode'];
    projectId?: string;
    memberIds?: string[];
    revision?: number;
  } & Partial<BuildResult>;
}

interface ProjectChange {
  mode: 'create' | 'request';
  name: string;
  goal: string;
  visibility: string;
  columns: { name: string; category: string }[];
  delegation: 'included' | 'excluded' | 'future' | 'on_approval';
}

const ACTIONS: Record<string, string> = {
  'card.create': '建立未指派工作卡',
  'card.update': '修改其他成員的卡片',
  'card.dispatch': '派新工作給成員',
  'project.create': '建立專案',
  'team.create': '建立 AI 成員',
  'workflow.apply': '套用工作流程',
  'project.build': '一次建置新專案',
  'improvement.reassign': '改派工作卡（改善建議的後續）',
  'cross_project.publish': '在 Aigile 分享跨專案摘要',
};
// Field labels for a change to an existing card, in board order.
const FIELDS: [string, string][] = [
  ['title', '標題'],
  ['reason', '原因'],
  ['next', '下一步'],
  ['blocker', '阻礙'],
  ['criteria', '完成條件'],
  ['status', '狀態'],
];
const MODES: Record<ProjectChange['mode'], string> = {
  create: '核准後直接建立專案',
  request: '核准後只提交建案申請，由工作區管理員審核',
};
const DELEGATION: Record<ProjectChange['delegation'], string> = {
  included: '納入祕書委託',
  excluded: '不納入祕書委託',
  future: '依「包含日後新增專案」設定納入祕書委託',
  on_approval: '管理員核准建案後納入祕書委託',
};
const RESULTS: Record<ProjectChange['mode'], string> = { create: '專案已建立', request: '已提交建案申請' };

// A project plan shows exactly what will exist: name, goal, each display column and its system category.
function ProjectPlan({ change }: { change: ProjectChange }) {
  return (
    <>
      <div>
        <dt>{t('方式')}</dt>
        <dd>{t(MODES[change.mode])}</dd>
      </div>
      <div>
        <dt>{t('專案名稱')}</dt>
        <dd>{change.name}</dd>
      </div>
      {change.goal && (
        <div>
          <dt>{t('專案目標')}</dt>
          <dd>{change.goal}</dd>
        </div>
      )}
      <div>
        <dt>{t('看板欄位')}</dt>
        <dd>
          <ul aria-label={t('看板欄位')}>
            {change.columns.map(column => (
              <li key={column.name}>
                {column.name} → {t(column.category)}
              </li>
            ))}
          </ul>
          <p>{t('看板欄位只是顯示分類，不變更工作流程或核准條件。')}</p>
        </dd>
      </div>
      <div>
        <dt>{t('祕書委託')}</dt>
        <dd>{t(DELEGATION[change.delegation])}</dd>
      </div>
    </>
  );
}
const STATES: Record<Approval['state'], string> = {
  pending: '待你決定',
  approved: '已核准，請回 ChatGPT 接續原計畫。',
  rejected: '已拒絕，不會執行。',
  executing: '執行中',
  completed: '已完成',
  expired: '已過期，請在 ChatGPT 重新預覽。',
  invalidated: '核准已失效，請重新預覽。',
};
const MEMBER_STATES: Record<TeamMember['state'], string> = {
  executable: '核准後建立',
  blocked: '不會建立',
  created: '已建立，不會重建',
};
const BLOCKERS: Record<string, string> = {
  ROLE_NOT_DEFINED: '角色未定義',
  NAME_INVALID: '名稱不符合規則',
  NAME_DUPLICATE: '名稱重複',
  NAME_TAKEN: '名稱已被使用',
  FIELD_INVALID: '設定欄位不完整',
  SECRET_IN_TEXT: '內容含金鑰或 Token，已隱藏',
};
const NEEDS: Record<string, string> = {
  credentials: '金鑰或 Token',
  billing: '費用',
  resources: '額外資源',
  permissions: '敏感權限',
  launch: '啟動執行環境',
  otherProjects: '加入其他專案',
};

function TeamPlan({
  owner,
  members,
  kept = [],
}: {
  owner?: { name: string };
  members: TeamMember[];
  kept?: { name: string; memberId: string }[];
}) {
  return (
    <>
      <div>
        <dt>{t('所屬人類')}</dt>
        <dd>{owner?.name}</dd>
      </div>
      <div>
        <dt>{t('AI 成員')}</dt>
        <dd>
          <ul className="stack" data-testid="team-members">
            {members.map((m, i) => (
              <li key={i}>
                <strong>{m.name ?? t('（已隱藏）')}</strong>
                {m.role && ` · ${m.role}`}
                {m.roleKey && ` (${m.roleKey})`} · {t(MEMBER_STATES[m.state])}
                {m.duties && (
                  <div>
                    {t('職責：')}
                    {m.duties}
                  </div>
                )}
                {m.handoff && (
                  <div>
                    {t('協作與交接：')}
                    {m.handoff}
                  </div>
                )}
                {m.blockers.length > 0 && (
                  <div>
                    {t('待處理：')}
                    {m.blockers.map(b => t(BLOCKERS[b.code] ?? b.code)).join(L('、', ', '))}
                  </div>
                )}
                {m.separate.length > 0 && (
                  <div>
                    {t('需另外授權，本次不會執行：')}
                    {m.separate.map(s => t(NEEDS[s.need] ?? s.need)).join(L('、', ', '))}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {kept.length > 0 && (
            <p data-testid="team-kept">
              {t('先前版本已建立、這次不會改名或移除（請到「我的 AI」修改）：')}
              {kept.map(m => m.name).join(L('、', ', '))}
            </p>
          )}
          <p>
            {t(
              '建立 AI 成員不會發出 Token 或金鑰、啟動執行環境、產生費用、使用額外資源或授予敏感權限；這些請另外在「我的 AI」決定。',
            )}
          </p>
        </dd>
      </div>
    </>
  );
}

// The link only locates the plan; the decision is the authenticated POST below.
export function SecretaryApproval() {
  const query = new URLSearchParams(location.search);
  const id = query.get('id') ?? '';
  const version = Number(query.get('version'));
  const client = useQueryClient();
  const key = keys.secretaryApproval(id);
  const plan = useQuery({
    queryKey: key,
    queryFn: () => api<Approval>('/api/secretary/approvals/' + encodeURIComponent(id)),
    enabled: !!id,
    retry: false,
  });
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') =>
      api<Approval>('/api/secretary/approvals/' + encodeURIComponent(id), {
        method: 'POST',
        body: { decision, version },
      }),
    onSuccess: data => client.setQueryData(key, data),
    onError: () => void client.invalidateQueries({ queryKey: key }),
  });
  const p = plan.data;
  const current = p && p.version === version;
  return (
    <main className="stack chatgpt-consent">
      <h1>{t('核准祕書操作')}</h1>
      <p>{t('只有你在這裡按下核准才算同意。ChatGPT 的允許提示或對話中的同意都不算。')}</p>
      {(plan.error || !id) && <p role="alert">{t('找不到這項核准，或你不是它的所屬人類。')}</p>}
      {p && (
        <dl className="stack" data-testid="approval-plan">
          <div>
            <dt>{t('祕書')}</dt>
            <dd>{p.agent}</dd>
          </div>
          <div>
            <dt>{t('專案')}</dt>
            <dd>{p.projectName}</dd>
          </div>
          <div>
            <dt>{t('動作')}</dt>
            <dd>{t(ACTIONS[p.action] ?? p.action)}</dd>
          </div>
          {p.action === 'project.build' ? (
            <BuildPlan
              change={p.change as unknown as BuildChange}
              result={p.result?.items ? (p.result as BuildResult) : undefined}
            />
          ) : p.action === 'project.create' ? (
            <ProjectPlan change={p.change as ProjectChange} />
          ) : p.action === 'cross_project.publish' && p.change.text !== undefined ? (
            <>
              <div>
                <dt>{t('分享到')}</dt>
                <dd>{p.change.target?.cardId ?? p.change.target?.project}</dd>
              </div>
              <div>
                <dt>{t('分享內容')}</dt>
                <dd>
                  <pre data-testid="share-text">{p.change.text}</pre>
                  <p>{t('核准後以祕書身分發出這段由 Aigile 產生的文字；發送前會再檢查收件人與內容。')}</p>
                </dd>
              </div>
            </>
          ) : p.action === 'card.dispatch' && p.change.assignee ? (
            <DispatchPlan change={p.change as DispatchChange} />
          ) : p.change.members ? (
            <TeamPlan owner={p.change.owner} members={p.change.members} kept={p.change.kept} />
          ) : p.change.change ? (
            <>
              <div>
                <dt>{t('卡號')}</dt>
                <dd>{p.change.cardId}</dd>
              </div>
              <div>
                <dt>{t('卡片版本')}</dt>
                <dd>{p.change.version}</dd>
              </div>
              {FIELDS.filter(([key]) => p.change.change?.[key] !== undefined).map(([key, label]) => (
                <div key={key}>
                  <dt>{t('改為') + ' ' + t(label)}</dt>
                  <dd>{p.change.change?.[key]}</dd>
                </div>
              ))}
            </>
          ) : (
            <>
              {p.change.cardId && (
                <div>
                  <dt>{t('卡號')}</dt>
                  <dd>{p.change.cardId}</dd>
                </div>
              )}
              {p.change.title !== undefined && (
                <div>
                  <dt>{t('標題')}</dt>
                  <dd>{p.change.title}</dd>
                </div>
              )}
              {p.change.toName && (
                <div>
                  <dt>{t('負責人')}</dt>
                  <dd>
                    {p.change.fromName ?? t('未指派')} → {p.change.toName}
                  </dd>
                </div>
              )}
            </>
          )}
          <div>
            <dt>{t('版本')}</dt>
            <dd>{p.version}</dd>
          </div>
          <div>
            <dt>{t('期限')}</dt>
            <dd>{new Date(p.expiresAt).toLocaleString()}</dd>
          </div>
          <div>
            <dt>{t('狀態')}</dt>
            <dd role="status">
              {t(STATES[p.state])}
              {p.action === 'project.build' ? (
                p.result?.remaining ? (
                  ' ' + t('尚有 {n} 項未完成，可在 ChatGPT 用同一個請求接續。', { n: p.result.remaining })
                ) : null
              ) : (
                <>
                  {p.result?.cardId && ' ' + p.result.cardId}
                  {p.result?.mode && ' ' + t(RESULTS[p.result.mode])}
                  {p.result?.memberIds && ' ' + t('AI 成員') + ' ' + p.result.memberIds.length}
                  {p.result?.revision !== undefined && ' v' + p.result.revision}
                </>
              )}
            </dd>
          </div>
        </dl>
      )}
      {p?.change.preview && <SecretaryWorkflowPreview preview={p.change.preview} />}
      {p && !current && <p role="alert">{t('此連結的版本已變更，請在 ChatGPT 重新預覽。')}</p>}
      {decide.error && <p role="alert">{t('核准已失效，請重新預覽。')}</p>}
      {p?.state === 'pending' && current && (
        <div className="row">
          <button className="btn" disabled={decide.isPending} onClick={() => decide.mutate('reject')}>
            {t('拒絕')}
          </button>
          <button
            className="btn primary"
            disabled={decide.isPending}
            onClick={() => decide.mutate('approve')}
          >
            {t('核准')}
          </button>
        </div>
      )}
    </main>
  );
}
