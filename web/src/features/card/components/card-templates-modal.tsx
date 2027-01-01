// 卡片範本管理與編輯彈窗（openCardTemplates / openCardTemplateEditor）
import { useState, type FormEvent } from 'react';
import { t } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Modal } from '../../../shared/ui/modal';
import { toast } from '../../../shared/ui/toast';
import { templateLabel } from '../logic';
import { useProjectCardTemplates, useTemplateMutation } from '../queries';
import type { CardTemplate } from '../types';

export function CardTemplatesModal({
  project,
  projectName,
  onClose,
}: {
  project: string;
  projectName: string;
  onClose: () => void;
}) {
  const { data, isLoading } = useProjectCardTemplates(project);
  const mutation = useTemplateMutation(project);
  const [editing, setEditing] = useState<CardTemplate | 'new' | null>(null);

  if (editing !== null) {
    return (
      <TemplateEditorModal
        project={project}
        template={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
      />
    );
  }

  const list = data?.templates ?? [];

  async function handleToggle(tpl: CardTemplate) {
    await mutation.mutateAsync({
      method: 'PATCH',
      templateId: tpl.id,
      body: { enabled: tpl.enabled === false },
    });
  }

  async function handleDelete(tpl: CardTemplate) {
    const ok = await confirmDialog({
      title: t('刪除卡片範本？'),
      confirmText: t('刪除這個範本'),
      danger: true,
      message: t('刪除「{name}」後，新增卡片時就選不到；已建立的卡片不受影響。刪除後不能復原。', {
        name: tpl.name,
      }),
    });
    if (!ok) return;
    await mutation.mutateAsync({ method: 'DELETE', templateId: tpl.id });
    toast(t('已刪除範本「{name}」', { name: tpl.name }));
  }

  return (
    <Modal
      title={`${projectName} · ${t('卡片範本')}`}
      size="form"
      onClose={onClose}
      foot={
        <button type="button" className="btn" onClick={onClose}>
          {t('關閉')}
        </button>
      }
    >
      <div className="stack" data-testid="card-templates-modal">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <p className="muted small" style={{ margin: 0 }}>
            {t('內建範本不能刪除，可以改文字、停用或回復預設；自訂範本停用後才可刪除。')}
          </p>
          <button
            type="button"
            className="btn primary small"
            data-testid="ctpl-add"
            onClick={() => setEditing('new')}
          >
            {t('＋ 新增範本')}
          </button>
        </div>

        {isLoading && <p className="muted">{t('載入中…')}</p>}

        <div className="ctpl-list">
          {list.map(tpl => {
            const off = tpl.enabled === false;
            return (
              <div key={tpl.id} className={`ctpl-row${off ? ' off' : ''}`}>
                <button type="button" className="ctpl-row-main" onClick={() => setEditing(tpl)}>
                  <b>{templateLabel(tpl)}</b>
                  {tpl.builtin && <span className="pill-tag blue">{t('內建')}</span>}
                  {off && <span className="pill-tag">{t('已停用')}</span>}
                </button>
                <div className="ctpl-row-meta">
                  <span className="muted small">{t('用過 {n} 次', { n: tpl.usedCount ?? 0 })}</span>
                  <button type="button" className="btn small" onClick={() => setEditing(tpl)}>
                    {t('編輯')}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    disabled={mutation.isPending}
                    onClick={() => void handleToggle(tpl)}
                  >
                    {off ? t('啟用') : t('停用')}
                  </button>
                  {!tpl.builtin && off && (
                    <button
                      type="button"
                      className="btn small danger-outline"
                      disabled={mutation.isPending}
                      onClick={() => void handleDelete(tpl)}
                    >
                      {t('✕ 刪除')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

function TemplateEditorModal({
  project,
  template,
  onClose,
}: {
  project: string;
  template: CardTemplate | null;
  onClose: () => void;
}) {
  const isNew = !template;
  const mutation = useTemplateMutation(project);
  const [name, setName] = useState(template?.name ?? '');
  const [type, setType] = useState(template?.type ?? '工作');
  const [titlePrefix, setTitlePrefix] = useState(template?.titlePrefix ?? '');
  const [reason, setReason] = useState(template?.reason ?? '');
  const [criteria, setCriteria] = useState(template?.criteria ?? '');

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    const body = { name: name.trim(), type, titlePrefix, reason, criteria };
    await mutation.mutateAsync({
      method: isNew ? 'POST' : 'PATCH',
      templateId: template?.id,
      body: template ? { ...body, expectedUpdatedAt: template.updatedAt ?? null } : body,
    });
    toast(
      isNew ? t('已新增範本「{name}」', { name: body.name }) : t('已儲存範本「{name}」', { name: body.name }),
    );
    onClose();
  }

  async function handleRestore() {
    if (!template) return;
    await mutation.mutateAsync({
      method: 'POST',
      templateId: template.id,
      suffix: '/restore',
    });
    toast(t('已回復預設內容'));
    onClose();
  }

  return (
    <Modal
      title={isNew ? t('新增範本') : t('編輯範本')}
      size="form"
      onClose={onClose}
      foot={
        <div className="ctpl-foot-split">
          {template?.builtin ? (
            <button
              type="button"
              className="btn"
              disabled={mutation.isPending}
              onClick={() => void handleRestore()}
            >
              {t('回復預設')}
            </button>
          ) : (
            <span />
          )}
          <div className="ctpl-foot-right">
            <button type="button" className="btn" onClick={onClose}>
              {t('取消')}
            </button>
            <button type="submit" form="ctpl-ed-form" className="btn primary" disabled={mutation.isPending}>
              {t('儲存')}
            </button>
          </div>
        </div>
      }
    >
      <form id="ctpl-ed-form" className="stack" onSubmit={e => void handleSave(e)}>
        <label>
          {t('名稱')}
          <input
            required
            maxLength={40}
            value={name}
            placeholder={t('例如：客戶需求')}
            onChange={e => setName(e.target.value)}
          />
        </label>
        <div className="field">
          <span className="field-label">{t('預設類型')}</span>
          <div className="seg-scope full" role="group">
            {['工作', '決策'].map(val => (
              <button key={val} type="button" aria-pressed={type === val} onClick={() => setType(val)}>
                {t(val)}
              </button>
            ))}
          </div>
        </div>
        <label>
          {t('標題前綴')}
          <input
            maxLength={30}
            value={titlePrefix}
            placeholder="[Bug] "
            onChange={e => setTitlePrefix(e.target.value)}
          />
        </label>
        <label>
          {t('原因預填')}
          <textarea
            rows={5}
            maxLength={500}
            value={reason}
            placeholder={t('每段用「段落名：」開頭，例如「重現步驟：」')}
            onChange={e => setReason(e.target.value)}
          />
        </label>
        <label>
          {t('完成條件預填')}
          <textarea rows={3} maxLength={500} value={criteria} onChange={e => setCriteria(e.target.value)} />
        </label>
      </form>
    </Modal>
  );
}
