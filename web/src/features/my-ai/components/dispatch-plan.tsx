import { t } from '../../../shared/i18n';

export interface DispatchChange {
  assignee: { name: string; mention?: string };
  title: string;
  reason?: string;
  next?: string;
  criteria?: string;
  why?: string;
}

const FIELDS: [keyof DispatchChange, string][] = [
  ['title', '標題'],
  ['reason', '原因'],
  ['next', '下一步'],
  ['criteria', '完成條件'],
  ['why', '派工理由'],
];

// New work for another member: who receives it and exactly what the to-do card will say.
export function DispatchPlan({ change }: { change: DispatchChange }) {
  return (
    <>
      <div>
        <dt>{t('指派給')}</dt>
        <dd>
          {change.assignee.name}
          {change.assignee.mention && ` (${change.assignee.mention})`}
        </dd>
      </div>
      {FIELDS.filter(([key]) => change[key]).map(([key, label]) => (
        <div key={key}>
          <dt>{t(label)}</dt>
          <dd>{change[key] as string}</dd>
        </div>
      ))}
      <div>
        <dt>{t('核准後')}</dt>
        <dd>{t('建立一張待處理的工作卡，由對方負責並通知對方；對方接單前不算開工。')}</dd>
      </div>
    </>
  );
}
