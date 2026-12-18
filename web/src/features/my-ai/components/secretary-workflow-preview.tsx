import { t } from '../../../shared/i18n';

interface Who {
  kind: string;
  id?: string;
  name: string;
}
interface Item {
  key: string;
  label?: string;
}
interface Back {
  to: string;
  toName: string;
  max: number | null;
}
interface Step {
  id: string;
  name: string;
  action: string;
  owner: Who;
  owners?: Who[];
  after: { id: string; name: string }[];
  needs: { id: string; items: Item[] }[];
  handIn: { id: string; items: Item[] }[];
  approvals: { id: string; by: Who[]; mode: string; count?: number; back: Back }[];
  back?: Back;
  humanApproval: boolean;
  protected: boolean;
  fixed?: string[];
}
export interface WorkflowPreview {
  flow: { id: string; name: string; isDefault: boolean; cardTypes: string[] };
  revision: { from: number; to: number };
  steps: Step[];
  diff: {
    flow: 'added' | 'changed' | 'unchanged';
    flowFields?: string[];
    steps: { added: string[]; removed: string[]; changed: { id: string; fields: string[] }[] };
    mode: { from: string; to: string } | null;
    engine: { from: boolean; to: boolean } | null;
  };
  warnings: { code: string | null; message: string }[];
}

const ITEMS: Record<string, string> = {
  sha: '版本（SHA）',
  diff: '程式比較',
  tests: '測試報告',
  req: '確認過的需求',
  spec: '規格文件',
  link: '連結',
  image: '圖片',
};
const PEOPLE: Record<string, string> = { lead: '專案負責人', requester: '提出的人' };
const MODES: Record<string, string> = { all: '全部同意', any: '任一位同意' };
const CHANGE: Record<WorkflowPreview['diff']['flow'], string> = {
  added: '新增流程',
  changed: '修改流程',
  unchanged: '沒有變更',
};

const item = (i: Item) => i.label ?? t(ITEMS[i.key] ?? i.key);
const who = (w: Who) =>
  w.kind === 'role' ? `${w.name}（${w.id}）` : PEOPLE[w.kind] ? t(PEOPLE[w.kind]) : w.name;
const items = (list: { items: Item[] }[]) => list.flatMap(x => x.items.map(item)).join('、') || t('無');
const back = (b: Back) =>
  t('不同意退回「{to}」', { to: b.toName }) + (b.max ? t('，最多 {n} 次', { n: b.max }) : '');

// The same structured preview ChatGPT received, so the owner checks exactly what will be applied.
export function SecretaryWorkflowPreview({ preview }: { preview: WorkflowPreview }) {
  const { diff } = preview;
  const changed = new Map(diff.steps.changed.map(c => [c.id, c.fields]));
  return (
    <section className="stack" data-testid="workflow-preview">
      <h2>{preview.flow.name}</h2>
      <dl className="stack">
        <div>
          <dt>{t('變更')}</dt>
          <dd>{t(CHANGE[diff.flow])}</dd>
        </div>
        <div>
          <dt>{t('流程版本')}</dt>
          <dd>
            v{preview.revision.from} → v{preview.revision.to}
          </dd>
        </div>
        {diff.mode && (
          <div>
            <dt>{t('流程模式')}</dt>
            <dd>{t('自動 → 依設定')}</dd>
          </div>
        )}
        {diff.engine && (
          <div>
            <dt>{t('流程新版')}</dt>
            <dd>{t('關 → 開')}</dd>
          </div>
        )}
        {!!diff.steps.removed.length && (
          <div>
            <dt>{t('移除的步驟')}</dt>
            <dd data-testid="workflow-removed">{diff.steps.removed.join('、')}</dd>
          </div>
        )}
      </dl>
      <div className="table-scroll">
        <table className="audit-table">
          <thead>
            <tr>
              <th scope="col">{t('步驟')}</th>
              <th scope="col">{t('負責')}</th>
              <th scope="col">{t('前置步驟')}</th>
              <th scope="col">{t('開始前需要')}</th>
              <th scope="col">{t('交件')}</th>
              <th scope="col">{t('核准與退回')}</th>
            </tr>
          </thead>
          <tbody>
            {preview.steps.map(s => (
              <tr key={s.id} data-testid={'workflow-step-' + s.id}>
                <td>
                  {s.name}
                  {diff.steps.added.includes(s.id) && <span className="badge">{t('新增')}</span>}
                  {changed.has(s.id) && <span className="badge">{t('修改')}</span>}
                </td>
                <td>{(s.owners ?? [s.owner]).map(who).join('、')}</td>
                <td>{s.after.map(a => a.name).join('、') || t('無')}</td>
                <td>{items(s.needs)}</td>
                <td>{items(s.handIn)}</td>
                <td>
                  {s.approvals.map(a => (
                    <div key={a.id}>
                      {a.by.map(who).join('、')}（
                      {a.mode === 'count' ? t('{n} 位同意', { n: a.count ?? 1 }) : t(MODES[a.mode] ?? a.mode)}
                      ）；{back(a.back)}
                    </div>
                  ))}
                  {s.back && <div>{back(s.back)}</div>}
                  {s.humanApproval && <div>{t('要人同意')}</div>}
                  {s.fixed && <div>{t('保留不變：{list}', { list: s.fixed.join('、') })}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!!preview.warnings.length && (
        <ul>
          {preview.warnings.map((w, i) => (
            <li key={i}>{w.message}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
