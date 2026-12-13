import { L, t } from '../../../shared/i18n';
import { SecretaryWorkflowPreview, type WorkflowPreview } from './secretary-workflow-preview';

type ItemState = 'executable' | 'needs_approval' | 'not_executable' | 'done';
interface Reason {
  code: string;
  item?: string;
  action?: string;
  name?: string;
  field?: string;
  message?: string;
  to?: string[];
}
interface BuildItem {
  key: string;
  kind: 'project' | 'member' | 'authorization' | 'workflow' | 'card' | 'dispatch';
  state: ItemState;
  dependsOn: string[];
  reasons: Reason[];
  change: {
    name?: string | null;
    mode?: 'create' | 'request';
    columns?: { name: string; category: string }[];
    delegation?: 'included' | 'excluded' | 'future' | 'on_approval';
    role?: string;
    roleKey?: string;
    duties?: string;
    member?: string | null;
    need?: string;
    title?: string;
    assignee?: { kind: 'owner' | 'member'; name: string };
    preview?: WorkflowPreview;
  };
}
export interface BuildChange {
  projectName: string;
  round: number;
  summary: { executable: number; needsApproval: number; notExecutable: number; done: number };
  costs: { tokens: number; launches: number; paidResources: number; separateDecisions: number };
  items: BuildItem[];
}
export interface BuildResult {
  items: { key: string; result: string; ref?: { cardId?: string }; code?: string }[];
  remaining: number;
}

const STATES: Record<ItemState, string> = {
  executable: '這次核准後執行',
  needs_approval: '待另外核准，本次不會執行',
  not_executable: '不可執行',
  done: '已完成，不會重建',
};
const KINDS: Record<BuildItem['kind'], string> = {
  project: '專案與看板',
  member: 'AI 成員',
  authorization: '另需授權',
  workflow: '工作流程',
  card: '未指派工作卡',
  dispatch: '派工',
};
const NEEDS: Record<string, string> = {
  credentials: '金鑰或 Token',
  billing: '費用',
  resources: '額外資源',
  permissions: '敏感權限',
  launch: '啟動執行環境',
  otherProjects: '加入其他專案',
};
const REASONS: Record<string, string> = {
  ADMIN_REVIEW: '需工作區管理員審核建案申請',
  PROJECT_NOT_DELEGATED: '新專案不在祕書委託內',
  PROJECT_NOT_ALLOWED: '祕書或你目前不能建立專案',
  PROJECT_GONE: '專案已不存在',
  CREATION_REQUEST_CLOSED: '建案申請已結束',
  PLAN_INVALID: '計畫內容需要修正',
  SECRETARY_NOT_ALLOWED: '祕書委託不包含這項操作',
  SEPARATE_DECISION: '請另外在「我的 AI」決定',
  UNKNOWN_MEMBER: '指定的成員不在這個計畫裡',
  WORKFLOW_NOT_SHARED: '工作流程未開放分享給外部 AI',
  WORKFLOW_INVALID: '工作流程未通過檢查',
  WORKFLOW_ASSIGNS: '工作流程會把這張卡交給第一步的負責人',
  OWNER_CANNOT_APPLY: '你目前不能變更這個專案的工作流程',
  DEPENDS_ON: '前置項目不可執行',
  WAITING_FOR: '等待前置項目',
  ROLE_NOT_DEFINED: '角色未定義',
  NAME_INVALID: '名稱不符合規則',
  NAME_DUPLICATE: '名稱重複',
  NAME_TAKEN: '名稱已被使用',
  FIELD_INVALID: '設定欄位不完整',
  SECRET_IN_TEXT: '內容含金鑰或 Token，已隱藏',
};
const RESULTS: Record<string, string> = {
  created: '已建立',
  existing: '已存在，未重建',
  requested: '已提交建案申請',
  skipped: '未執行',
  blocked: '前置未完成，未執行',
  refused: '權限不足，未執行',
  failed: '失敗',
};
const CATEGORY_NOTE = '看板欄位只是顯示分類，不變更工作流程或核准條件。';

function label(item: BuildItem) {
  const c = item.change;
  if (item.kind === 'authorization') {
    return (c.member ? c.member + ' · ' : '') + t(NEEDS[c.need ?? ''] ?? c.need ?? '');
  }
  if (item.kind === 'card' || item.kind === 'dispatch') {
    return (c.title ?? '') + (c.assignee ? ' → ' + c.assignee.name : '');
  }
  return c.name ?? t('（已隱藏）');
}

// Every item of the build with its dependencies and why it does or does not run with this decision.
export function BuildPlan({ change, result }: { change: BuildChange; result?: BuildResult }) {
  const byKey = new Map(change.items.map(i => [i.key, i]));
  const named = (key: string) => {
    const item = byKey.get(key);
    return item ? t(KINDS[item.kind]) + L('「', ' "') + label(item) + L('」', '"') : key;
  };
  const s = change.summary;
  return (
    <>
      <div>
        <dt>{t('新專案')}</dt>
        <dd>{change.projectName}</dd>
      </div>
      <div>
        <dt>{t('計畫摘要')}</dt>
        <dd>
          {t('可執行 {a} 項、待另外核准 {b} 項、不可執行 {c} 項、已完成 {d} 項', {
            a: s.executable,
            b: s.needsApproval,
            c: s.notExecutable,
            d: s.done,
          })}
        </dd>
      </div>
      <div>
        <dt>{t('費用與資源')}</dt>
        <dd>
          {t('不發 Token、不啟動、不使用付費資源；另需你決定的授權 {n} 項。', {
            n: change.costs.separateDecisions,
          })}
        </dd>
      </div>
      <div>
        <dt>{t('項目')}</dt>
        <dd>
          <ol className="stack" data-testid="build-items">
            {change.items.map(item => {
              const done = result?.items.find(r => r.key === item.key);
              return (
                <li key={item.key} data-state={item.state}>
                  <strong>{t(KINDS[item.kind])}</strong> {label(item)} · {t(STATES[item.state])}
                  {item.kind === 'project' && item.change.columns && (
                    <div>
                      {t('看板欄位')}
                      {L('：', ': ')}
                      {item.change.columns.map(c => c.name + ' → ' + t(c.category)).join(L('、', ', '))}
                      <div>{t(CATEGORY_NOTE)}</div>
                    </div>
                  )}
                  {item.kind === 'project' && item.change.mode === 'request' && (
                    <div>{t('核准後只提交建案申請，由工作區管理員審核')}</div>
                  )}
                  {item.kind === 'member' && item.change.duties && (
                    <div>
                      {t('職責：')}
                      {item.change.duties}
                    </div>
                  )}
                  {item.dependsOn.length > 0 && (
                    <div>
                      {t('依賴：')}
                      {item.dependsOn.map(named).join(L('、', ', '))}
                    </div>
                  )}
                  {item.reasons.length > 0 && (
                    <div>
                      {t('原因：')}
                      {item.reasons
                        .map(
                          r =>
                            t(REASONS[r.code] ?? r.code) +
                            (r.item ? ` (${named(r.item)})` : '') +
                            (r.message ? ` ${r.message}` : ''),
                        )
                        .join(L('、', ', '))}
                    </div>
                  )}
                  {done && (
                    <div role="status">
                      {t('結果：')}
                      {t(RESULTS[done.result] ?? done.result)}
                      {done.ref?.cardId && ' ' + done.ref.cardId}
                    </div>
                  )}
                  {item.kind === 'workflow' && item.change.preview && (
                    <SecretaryWorkflowPreview preview={item.change.preview} />
                  )}
                </li>
              );
            })}
          </ol>
          <p>
            {t(
              '這次核准只涵蓋標為「這次核准後執行」的項目。待另外核准的項目仍需各自決定；有項目失敗時，依賴它的項目不會執行。建立 AI 成員不會發出 Token、啟動執行環境或產生費用。',
            )}
          </p>
        </dd>
      </div>
    </>
  );
}
