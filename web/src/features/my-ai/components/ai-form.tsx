// 新增／編輯 AI 的視窗
import { useState } from 'react';
import { L, t } from '../../../shared/i18n';
import { Avatar } from '../../../shared/ui/avatar';
import { AvatarDialog } from '../../../shared/ui/avatar-dialog';
import { Modal } from '../../../shared/ui/modal';
import { Select, type SelectOption } from '../../../shared/ui/select';
import { COMMON_ROLES, type RoleDef } from '../form-logic';
import { useAiAvatar } from '../use-ai-avatar';
import { useAiForm, type AiFormProps, type SavedAi } from '../use-ai-form';
import { useCloudOptions } from '../use-cloud-options';
import { FieldError, ProjectField, WhereField } from './ai-form-fields';
import { ExternalAgentForm } from './external-agent';

interface Props extends AiFormProps {
  token: string;
  fileTtl: string;
  /** 能不能在這些專案建新角色（管理員或專案負責人） */
  canMakeRole: boolean;
  onClose: () => void;
  readOnlyIn: string[];
  onSaved: (saved: SavedAi, where: 'local' | 'cloud' | 'external') => void | Promise<void>;
  onReload: () => void;
  /** 私訊在別區，由外層打開 */
  onAskAvatar: (aiId: string) => void;
  onAskRole: (checked: string[]) => void;
  /** 沒有模型設定時帶去那個專案的模型設定 */
  onProjectModels?: (project: string) => void;
}

function roleOptions(roles: RoleDef[], name: (id: string) => string, canMake: boolean): SelectOption[] {
  const builtIn = roles.filter(r => !r.project);
  const common = COMMON_ROLES.map(k => builtIn.find(r => r.key === k)).filter(r => !!r);
  const option = (r: RoleDef, group?: string): SelectOption => ({ value: r.key, label: r.option, group });
  return [
    ...common.map(r => option(r)),
    ...builtIn.filter(r => !COMMON_ROLES.includes(r.key)).map(r => option(r, t('其他角色'))),
    ...roles
      .filter(r => r.project)
      .map(r => ({
        ...option(r, L(`本專案角色（${name(r.project!)}）`, `Project roles (${name(r.project!)})`)),
        keep: true,
      })),
    canMake
      ? { value: '__ai', label: '＋ 跟 AI 討論新角色…' }
      : { value: '__ai_no', label: '新角色請專案負責人建立', disabled: true },
  ];
}

export function AiForm(props: Props) {
  const { ai, roles, fields, projects, onClose } = props;
  const editing = !!ai;
  const form = useAiForm(props);
  const { options: cloud, pick } = useCloudOptions(!editing, props.here);
  const avatar = useAiAvatar(ai, props.token, props.onReload);
  const [changing, setChanging] = useState(false);
  const [external, setExternal] = useState(false);
  const role = roles.find(r => r.key === form.roleKey);
  const autoText =
    form.roleKey !== 'custom' ? form.roleKey : [...(form.values.role || 'AI')].slice(0, 2).join('');
  const person = {
    participantId: ai?.participantId ?? '',
    name: form.values.name,
    memberType: 'ai' as const,
    roleKey: form.roleKey,
    role: form.values.role,
    avatar: avatar.text,
    imgUrl: avatar.url ?? undefined,
  };
  const noModel = !editing && form.where === 'cloud' && !pick.current?.choices.length;
  const choices = !editing && (
    <WhereField
      where={external ? 'external' : form.where}
      onWhere={value => {
        setExternal(value === 'external');
        if (value !== 'external') form.setWhere(value);
      }}
      options={cloud}
      pick={pick}
      projectName={projects.name}
      error={form.errorOf('cloudChoice')}
      onProjectModels={props.onProjectModels}
    />
  );
  if (external)
    return (
      <ExternalAgentForm
        owner={props.owner}
        projects={projects}
        readOnlyIn={props.readOnlyIn}
        here={props.here}
        onClose={onClose}
        onSaved={saved => props.onSaved(saved, 'external')}
      >
        {choices}
      </ExternalAgentForm>
    );

  return (
    <>
      <Modal
        title={t(editing ? '編輯 AI' : '新增 AI')}
        size="form"
        onClose={onClose}
        foot={
          <>
            <button className="btn" type="button" data-close onClick={onClose}>
              {t('取消')}
            </button>
            <button
              className="btn primary"
              type="submit"
              form="ai-form"
              data-testid="ai-save"
              disabled={form.busy || noModel}
            >
              {t(editing ? '儲存變更' : '建立 AI')}
            </button>
          </>
        }
      >
        <form
          id="ai-form"
          data-new={editing ? undefined : '1'}
          className="stack"
          onSubmit={e => void form.submit(e, { pick, saveAvatar: avatar.save, onSaved: props.onSaved })}
        >
          {choices}
          <label data-field="roleKey">
            {t('角色範本')}
            <Select
              label={t('角色範本')}
              testId="ai-role-template"
              value={form.roleKey}
              options={roleOptions(roles, projects.name, props.canMakeRole)}
              onChange={v => (v === '__ai' ? props.onAskRole(form.checked) : form.pickRole(v))}
            />
            <span className="field-hint">
              {t(editing ? '切換範本會覆蓋下方六題內容（名稱不變）。' : '選取後自動預填下方六題，可再修改。')}
              {role?.resident === false && t('試用者不常駐，被叫醒才跑一輪；回饋只發給 PO。')}
            </span>
            <FieldError text={form.errorOf('roleKey')} />
          </label>
          {(editing || form.where === 'local') && (
            <ProjectField
              projects={projects}
              checked={form.checked}
              onChange={form.setChecked}
              cloud={!!ai?.cloud}
              cross={props.cross}
              error={form.errorOf('proj')}
            />
          )}
          <div className="field" data-field="role">
            <label>
              {t('角色顯示名稱')}
              <input
                name="role"
                required
                maxLength={30}
                value={form.values.role}
                onChange={e => form.set('role', e.target.value)}
              />
            </label>
            <div className="avatar-row compact">
              <span className="av-48">
                <Avatar of={person} />
              </span>
              <div>
                <b>{t('頭像')}</b>
                <span className="muted small">{t('未設定時顯示角色代碼')}</span>
              </div>
              <button className="btn small" type="button" onClick={() => setChanging(true)}>
                {t('更換')}
              </button>
              <input type="hidden" name="avatar" value={avatar.text} />
            </div>
            <FieldError text={form.errorOf('role')} />
          </div>
          <hr />
          <div>
            <div className="group-title flush">{t('AI 設定六題')}</div>
            <span className="field-hint">{t('皆為必填，每題上限 1000 字。')}</span>
          </div>
          <label data-field="name">
            {t('1. AI 名稱')}
            <input
              name="name"
              required
              maxLength={40}
              value={form.values.name}
              onChange={e => form.set('name', e.target.value)}
            />
            <FieldError text={form.errorOf('name')} />
          </label>
          {fields.map(f => {
            const key = f.key as keyof typeof form.values;
            return (
              <label key={f.key} className="ta-field" data-field={f.key}>
                <span className="ta-head">
                  <span>{t(f.label)}</span>
                  <span className="counter">{form.values[key].length}/1000</span>
                </span>
                <textarea
                  autoComplete="off"
                  autoCorrect="on"
                  name={f.key}
                  rows={4}
                  required
                  maxLength={1000}
                  value={form.values[key]}
                  onChange={e => form.set(key, e.target.value)}
                />
                <FieldError text={form.errorOf(f.key)} />
              </label>
            );
          })}
          <p className="error" id="ai-error" role="alert">
            {form.error.field ? '' : form.error.text}
          </p>
        </form>
      </Modal>
      {changing && (
        <AvatarDialog
          title={t('更換 AI 頭像')}
          isAi
          fallback={autoText}
          current={{ text: avatar.text, imgUrl: avatar.url }}
          ai={
            ai
              ? {
                  askLabel: t('請它幫自己做'),
                  prevPath: `/api/my-ais/${encodeURIComponent(ai.participantId)}/avatar/prev`,
                }
              : undefined
          }
          fileTtl={props.fileTtl}
          onDone={result => {
            setChanging(false);
            if (result?.kind === 'ask') props.onAskAvatar(ai!.participantId);
            else avatar.apply(result);
          }}
        />
      )}
    </>
  );
}
