// 技能庫的一張卡
import { formatMonthDay, L, t } from '../../../shared/i18n';
import { SkillIcon, skillStatus } from '../../../shared/ui/skill-bits';
import type { SkillItem, SkillsLibraryResponse } from '../types';

type Project = SkillsLibraryResponse['projects'][number];

function Recipients({ skill: s, project }: { skill: SkillItem; project?: Project }) {
  if (s.aiIds?.length)
    return (
      <span className="pill-tag blue" title={(s.ais ?? []).map(a => a.name).join('、')}>
        {L(`指定 ${s.aiIds.length} 隻 AI`, `${s.aiIds.length} chosen AIs`)}
      </span>
    );
  if (!s.roles?.length) return <span className="pill-tag grey">{t('所有 AI')}</span>;
  return s.roles.map(key => (
    <span key={key} className="pill-tag blue">
      {project?.roles?.find(o => o.key === key)?.label ?? key}
    </span>
  ));
}

function FromShared({ skill: s }: { skill: SkillItem }) {
  if (!s.shared) return null;
  return (
    <>
      {' '}
      <span className="pill-tag blue" data-testid="skill-from-shared">
        {L(`🔗 來自平台共用 v${s.version}`, `🔗 From shared v${s.version}`)}
      </span>
    </>
  );
}

function Kind({ skill: s }: { skill: SkillItem }) {
  return (
    <>
      {s.kind === 'pack' && (
        <span className="pill-tag blue">
          {L(`技能包 · ${s.pack?.skills ?? 0} 個技能`, `Skill pack · ${s.pack?.skills ?? 0} skills`)}
        </span>
      )}{' '}
      {s.hasScripts ? (
        <span className="pill-tag purple">{L(`含腳本 ${s.scripts}`, `${s.scripts} scripts`)}</span>
      ) : (
        <span className="pill-tag grey">{t('純文字')}</span>
      )}
    </>
  );
}

function FromTemplate({ skill: s, project }: { skill: SkillItem; project?: Project }) {
  if (!s.template) return null;
  return (
    <>
      {' '}
      <span className="pill-tag grey" title={`${s.template.name} v${s.template.version}`}>
        {L(`📚 來自範本 v${s.template.version}`, `📚 From template v${s.template.version}`)}
      </span>{' '}
      {s.template.outdated && project?.canManage && (
        <span className="pill-tag yellow">{t('範本有新版')}</span>
      )}
    </>
  );
}

function Foot({ skill: s }: { skill: SkillItem }) {
  const look = <span className="sk-go">{t('看內容 ›')}</span>;
  if (s.scope === 'platform' && s.status === 'published')
    return (
      <>
        {L(`被 ${s.usedBy ?? 0} 個專案選用`, `Used by ${s.usedBy ?? 0} projects`)}
        {look}
      </>
    );
  if (s.status === 'pending')
    return (
      <>
        {s.scope === 'platform' ? L('上架後才能被選用', 'Can be picked once live') : t('上架後才會發給 AI')}
        {s.canReview ? <span className="sk-go">{t('看腳本並核准 ›')}</span> : look}
      </>
    );
  if (s.status === 'rejected')
    return (
      <>
        {t('已退回')}
        {s.reviewNote ? `：${s.reviewNote}` : ''}
        {look}
      </>
    );
  const target = s.install?.target ?? 0;
  const installed = s.install?.installed ?? 0;
  const waiting = s.install?.waitingOwner ?? 0;
  return (
    <>
      {L(`已裝 ${installed}／${target} 台`, `Installed on ${installed}/${target}`)}
      {!!waiting && (
        <>
          {' · '}
          <span className="warn-text">
            {L(`${waiting} 台等主人允許`, `${waiting} waiting for the owner`)}
          </span>
        </>
      )}
      {look}
    </>
  );
}

const monthDay = (iso: string) => formatMonthDay(iso);

interface Props {
  skill: SkillItem;
  project?: Project;
  onOpen: () => void;
}

export function SkillCard({ skill: s, project, onOpen }: Props) {
  const [label, tone] = skillStatus(s.status);
  const share = (n = 0) => (s.install?.target ? Math.round((n / s.install.target) * 100) : 0);
  return (
    <button type="button" className="sk-card" data-skc={s.skillId} onClick={onOpen}>
      <span className="sk-ct">
        <SkillIcon name={s.name} />
        <span className="sk-tt">
          <b className="sk-nm">{s.name}</b>
          <span className="muted small">
            v{s.version} · {s.uploadedBy.name} · {monthDay(s.uploadedAt)}
          </span>
        </span>
        <span className={`pill-tag ${tone}`}>{t(label)}</span>
      </span>
      <span className="sk-ds">{s.description}</span>
      <span className="sk-tags">
        {s.scope === 'platform' ? (
          <span className="pill-tag blue">{L('共用', 'Shared')}</span>
        ) : (
          <>
            <span className="pill-tag grey">{project?.name ?? s.project}</span>{' '}
            <Recipients skill={s} project={project} />
          </>
        )}{' '}
        <Kind skill={s} />
        <FromShared skill={s} />
        <FromTemplate skill={s} project={project} />
      </span>
      <span className="sk-meter" aria-hidden="true">
        <i style={{ width: `${share(s.install?.installed)}%` }} className="ok" />
        <i style={{ width: `${share(s.install?.waitingOwner)}%` }} className="wait" />
      </span>
      <span className="sk-foot">
        <Foot skill={s} />
      </span>
    </button>
  );
}
