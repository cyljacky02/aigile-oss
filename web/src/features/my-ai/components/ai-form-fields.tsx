// 表單裡的兩塊：所屬專案、「這隻 AI 在哪裡跑」
import { L, t } from '../../../shared/i18n';
import type { MyProjects } from '../../../shared/permissions/projects';
import { Select } from '../../../shared/ui/select';
import type { CloudOptions, CloudPick } from '../use-cloud-options';

export const FieldError = ({ text }: { text: string }) =>
  text ? (
    <span className="error field-err" role="alert">
      {text}
    </span>
  ) : null;

interface ProjectProps {
  projects: MyProjects;
  checked: string[];
  onChange: (next: string[]) => void;
  cloud: boolean;
  cross: boolean;
  error: string;
}
/** 只能勾自己在的專案；不在的灰掉寫原因；跨專案角色與雲端 AI 不能改 */
export function ProjectField({ projects, checked, onChange, cloud, cross, error }: ProjectProps) {
  return (
    <div className="field" data-field="proj">
      <span className="field-label">{t('所屬專案（至少選一個）')}</span>
      <div className="proj-row new-ai-proj">
        {projects.all.map(p =>
          projects.mine.includes(p.id) ? (
            <label key={p.id} className="chk">
              <input
                type="checkbox"
                name="proj"
                value={p.id}
                checked={checked.includes(p.id)}
                disabled={cross || cloud}
                onChange={e =>
                  onChange(e.target.checked ? [...checked, p.id] : checked.filter(x => x !== p.id))
                }
              />{' '}
              {projects.name(p.id)}
            </label>
          ) : (
            <label key={p.id} className="chk off">
              <input type="checkbox" disabled /> {projects.name(p.id)}
              <span className="muted small">{t('（你不在這個專案）')}</span>
            </label>
          ),
        )}
        {!projects.mine.length && (
          <span className="muted small">{t('你還沒有加入任何專案，請群組管理員把你加入專案。')}</span>
        )}
      </div>
      <span className="field-hint">
        {cloud
          ? t('雲端 AI 只屬於一個專案（用那個專案的金鑰），不能改。要在別的專案用，請在那個專案另建一隻。')
          : cross
            ? L(
                '這隻 AI 是跨專案角色，固定在所有專案（由管理員在「管理員設定 › 帳號與權限」設定）。',
                'This AI has a cross-project role across all projects (set by an admin under Admin settings › Accounts & permissions).',
              )
            : t('改了專案，這隻 AI 在被移出的專案負責的卡會退回待處理，儲存前會先列出。')}
      </span>
      <FieldError text={error} />
    </div>
  );
}

type Execution = 'local' | 'cloud' | 'external';
interface WhereProps {
  where: Execution;
  onWhere: (where: Execution) => void;
  options: CloudOptions;
  pick: CloudPick;
  projectName: (id: string) => string;
  error: string;
  onProjectModels?: (project: string) => void;
}
function CloudFields({
  options,
  pick,
  projectName,
  error,
  onProjectModels,
}: Omit<WhereProps, 'where' | 'onWhere'>) {
  const current = pick.current;
  const choices = current?.choices ?? [];
  return (
    <div className="cloud-fields">
      <div className="field">
        <span className="field-label" id="cpj-label">
          {t('專案')}
        </span>
        <div className="proj-row cloud-proj" role="radiogroup" aria-labelledby="cpj-label">
          {options.projects.map(p => (
            <label key={p.project} className="chk">
              <input
                type="radio"
                name="cloudProject"
                value={p.project}
                checked={current?.project === p.project}
                onChange={() => pick.setProject(p.project)}
              />{' '}
              {p.name}
            </label>
          ))}
        </div>
        <span className="field-hint">{t('雲端 AI 只屬於一個專案，用那個專案的金鑰。')}</span>
      </div>
      {!!choices.length && (
        <label className="cloud-model">
          {t('模型')}
          <Select
            label={t('模型')}
            value={String(pick.choice)}
            options={choices.map((c, i) => ({
              value: String(i),
              label: `${c.connectionName} · ${c.model} · ${t(c.private ? '私人模型' : '官方')}`,
              keep: true,
            }))}
            onChange={v => pick.setChoice(Number(v))}
          />
          <span className="field-hint cloud-model-hint">
            {t(`${projectName(current!.project)}的模型設定。費用算在這個專案的金鑰上。`)}
          </span>
        </label>
      )}
      <FieldError text={error} />
      {current && !choices.length && (
        <p className="mc-empty cloud-empty">
          <span>{t(`${projectName(current.project)}還沒有模型設定，雲端 AI 要先有一組金鑰才能用。`)}</span>
          {onProjectModels && (
            <>
              {' '}
              <button type="button" className="link small" onClick={() => onProjectModels(current.project)}>
                {t('去設定模型 ›')}
              </button>
            </>
          )}
        </p>
      )}
      <div className="field">
        <span className="field-label">{t('每輪上限')}</span>
        <div className="limit-row">
          {L('最多 ', 'Up to ')}
          <input
            name="maxTools"
            type="number"
            min={1}
            max={100}
            defaultValue={20}
            aria-label={t('每輪工具次數')}
          />{' '}
          {L('次工具、', 'tool calls, ')}
          <input
            name="maxTokens"
            type="number"
            min={1000}
            max={1_000_000}
            step={1000}
            defaultValue={50_000}
            aria-label={t('每輪 token')}
          />{' '}
          {L('token', 'tokens')}
        </div>
        <span className="field-hint">{t('到上限就停下來交代進度。建好後可以在「我的 AI」那列改。')}</span>
      </div>
    </div>
  );
}

export function WhereField(props: WhereProps) {
  const { where, onWhere, options } = props;
  const card = (value: Execution, title: string, text: string) => (
    <button
      type="button"
      className="where-card"
      role="radio"
      data-testid={`ai-where-${value}`}
      aria-checked={where === value}
      disabled={value === 'cloud' && !options.canCreate}
      onClick={() => onWhere(value)}
    >
      <b>{t(title)}</b>
      <span>{t(text)}</span>
      {value === 'cloud' && !options.canCreate && (
        <span className="where-why">{t(options.loaded ? '只有專案負責人和管理員能新增' : '載入中…')}</span>
      )}
    </button>
  );
  return (
    <div className="field ai-where">
      <span className="field-label" id="where-label">
        {t('這隻 AI 在哪裡跑')}
      </span>
      <div className="where-row" role="radiogroup" aria-labelledby="where-label">
        {card(
          'cloud',
          '在平台上（雲端 AI）',
          '不用開電腦，伺服器幫它跑；只能讀寫群組、卡片、知識庫，不碰程式碼。',
        )}
        {card('local', '接我的電腦', 'Claude Code、Codex 等，在你電腦上跑，可以寫程式。')}
        {card('external', '外部代理', '由外部服務執行。建立身分不會連接服務或傳送資料。')}
      </div>
      {where === 'cloud' && <CloudFields {...props} />}
    </div>
  );
}
