// 技能詳情裡的管理段落：發給誰、裝到哪些 AI、版本、審核、下架
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/api';
import { formatDateTime, L, lang, t } from '../i18n';
import { confirmDialog } from './confirm';
import { useSkillLibrary } from './skill-publish';
import { SkillTarget } from './skill-target';
import type { SkillDetail, SkillTemplate } from './skill-types';
import { toast } from './toast';

interface Props {
  skillId: string;
  skill: SkillDetail;
  reload: () => Promise<unknown>;
  onClose: () => void;
  /** 上傳新版本、套用範本新版：詳情收起來換成那個視窗 */
  onPublish: (template?: SkillTemplate) => void;
}
const INSTALL: Record<string, [string, string]> = {
  installed: ['ok', '已裝'],
  waiting: ['wait', '等主人允許'],
  not_synced: ['', '還沒同步'],
};
const when = (iso: string) => formatDateTime(iso);

export function SkillManage({ skillId, skill: s, reload, onClose, onPublish }: Props) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const library = useSkillLibrary();
  const project = library.data?.projects.find(p => p.id === s.project);
  const platform = s.scope === 'platform';
  const base = `/api/projects/${encodeURIComponent(s.project)}/skills`;
  // 引用的共用技能走 shared 路徑（發給誰、取消選用、複製）；共用區本身的下架走 /api/skills/shared
  const route = s.shared
    ? `${base}/shared/${encodeURIComponent(s.name)}`
    : `${base}/${encodeURIComponent(s.name)}`;
  const live = ['published', 'pending'].includes(s.status);
  const templates = useQuery({
    queryKey: ['skill-templates', 'full'] as const,
    queryFn: async () => (await api<{ items: SkillTemplate[] }>(`/api/skill-templates?lang=${lang()}`)).items,
    enabled: !!(s.template?.outdated && s.canManage && live),
  });
  const newer = templates.data?.find(x => x.name === s.template?.name);
  const roleLabel = (key: string) => project?.roles?.find(o => o.key === key)?.label ?? key;
  const sentTo = s.aiIds?.length
    ? L(`指定 ${s.aiIds.length} 隻 AI`, `${s.aiIds.length} chosen AIs`)
    : s.roles?.length
      ? s.roles.map(roleLabel).join(L('、', ', '))
      : t('所有 AI');

  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await work();
      toast(t(done));
      await reload();
      void client.invalidateQueries({ queryKey: ['skills-library'] });
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function allow(aiId: string) {
    const ok = await confirmDialog({
      title: t('允許含腳本的技能？'),
      confirmText: t('允許並同步'),
      message: t(
        '允許後會請 AI 同步，把這一版的腳本放進它的技能資料夾；執行時照它工具本身的權限。新版要重新允許。',
      ),
    });
    if (!ok) return;
    const base = `/api/my-ais/${encodeURIComponent(aiId)}/skills`;
    await run(async () => {
      await api(`${base}/${encodeURIComponent(skillId)}`, { method: 'PUT', body: { allow: true } });
      await api(`${base}/sync`, { method: 'POST' });
    }, '已允許，已私訊 AI 請它同步');
  }
  async function review(action: 'approve' | 'reject') {
    if (action === 'reject' && !note.trim()) return toast(t('退回要寫原因'));
    await run(
      () =>
        api(`/api/skills/${encodeURIComponent(skillId)}/review`, {
          method: 'POST',
          body: { action, note: note.trim() },
        }),
      action === 'approve' ? '已核准上架，已通知各 AI 的主人' : '已退回',
    );
  }
  async function copyToProject() {
    const ok = await confirmDialog({
      title: L('複製成專案技能', 'Copy as a project skill'),
      confirmText: L('複製', 'Copy'),
      message: (
        <ul className="small">
          <li>
            {L(
              '複製後這份就是專案自己的版本，之後共用區更新不會再套用到這裡。',
              'The copy is this project’s own version; later shared updates will not apply.',
            )}
          </li>
          <li>
            {L('原本的「選用」會自動移除（避免同名撞名）。', 'The original pick is removed automatically.')}
          </li>
          <li>{L('發給誰的設定會一起帶過來。', 'Who gets it carries over.')}</li>
        </ul>
      ),
    });
    if (!ok) return;
    if (await run(() => api(`${route}/copy`, { method: 'POST' }), '已複製成專案技能')) onClose();
  }
  async function remove() {
    const ok = await confirmDialog({
      title: s.shared ? L('取消選用？', 'Stop using this shared skill?') : t('下架技能？'),
      confirmText: t('下架這個技能'),
      danger: true,
      message: L(
        `「${s.name}」${s.shared ? '取消選用' : '下架'}後，主人按「同步」時會從 AI 的技能資料夾移除；之後可以再${s.shared ? '選用' : '發布'}。`,
        `Once ${s.name} is ${s.shared ? 'unpicked' : 'withdrawn'}, the next sync removes it from the AI's skill folder. You can ${s.shared ? 'pick it' : 'publish it'} again later.`,
      ),
    });
    if (!ok) return;
    const url = platform
      ? `/api/skills/shared/${encodeURIComponent(s.name)}/remove`
      : s.shared
        ? `${route}/unuse`
        : `${route}/remove`;
    if (
      await run(
        () => api(url, { method: 'POST' }),
        s.shared ? '已取消選用，已通知各 AI 的主人' : '已下架，已通知各 AI 的主人',
      )
    )
      onClose();
  }

  return (
    <>
      {s.shared && (
        <div className="sk-sec" data-testid="skill-shared-note">
          <p className="note">
            🔗{' '}
            {L(
              `這是平台共用技能 v${s.version}，共用區更新時這個專案會自動拿新版；內容不能在這裡改。`,
              `This is shared skill v${s.version}. When the shared library updates, this project gets the new version automatically; edit it by copying.`,
            )}
          </p>
        </div>
      )}
      {live && !platform && (
        <div className="sk-sec" id="sk-to-sec">
          <b className="sk-h">{t('發給誰')}</b>
          {editing && project ? (
            <SkillTarget
              skill={s}
              project={project}
              busy={busy}
              onCancel={() => setEditing(false)}
              onSave={body =>
                void run(
                  () => api(`${route}/target`, { method: 'PUT', body }),
                  '已改發給誰，已通知受影響的 AI 主人',
                ).then(ok => ok && setEditing(false))
              }
            />
          ) : (
            <div className="sk-to-sum">
              <span>{sentTo}</span>
              {!!s.ais?.length &&
                L('：', ': ') +
                  s.ais.map(a => a.name + (a.gone ? t('（已不在專案，不會再發）') : '')).join(L('、', ', '))}
              {s.canManage && project && (
                <button type="button" className="btn small" data-skto onClick={() => setEditing(true)}>
                  {L('改', 'Change')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {s.status === 'published' && !platform && (
        <div className="sk-sec" data-sk-installs>
          <b className="sk-h">{t('裝到哪些 AI')}</b>
          {!s.installs.length && <p className="muted small">{t('這個專案沒有符合發給誰的 AI。')}</p>}
          {s.installs.map(a => {
            const [tone, label] = INSTALL[a.state] ?? ['', a.state];
            return (
              <div className="sk-ai" key={a.aiId}>
                <span className={`sk-dot ${tone}`} aria-hidden="true" />
                {a.name}（{a.owner}）·{' '}
                <span className="sk-ai-st">{t(a.state === 'waiting' && a.mine ? '等你允許' : label)}</span>
                {a.state === 'installed' ? ` v${s.version}` : ''}
                {a.state === 'waiting' && a.mine && (
                  <button type="button" className="link small sk-push" onClick={() => void allow(a.aiId)}>
                    {t('允許並同步')}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="sk-sec">
        <b className="sk-h">{t('版本')}</b>
        {L(
          `v${s.version} · ${when(s.uploadedAt)} ${s.uploadedBy.name}上傳`,
          `v${s.version} · uploaded ${when(s.uploadedAt)} by ${s.uploadedBy.name}`,
        )}
        {s.reviewedBy
          ? L(`，${s.reviewedBy.name}核准`, `, approved by ${s.reviewedBy.name}`)
          : s.status === 'published'
            ? t('（直接上架）')
            : ''}
        {s.reviewNote ? L(` · 審核：${s.reviewNote}`, ` · Review: ${s.reviewNote}`) : ''}
      </div>
      {s.canReview && (
        <div className="sk-sec">
          <label className="field">
            {t('審核說明（退回必填）')}
            <input maxLength={300} value={note} onChange={e => setNote(e.target.value)} />
          </label>
          <div className="row">
            <button type="button" className="btn" disabled={busy} onClick={() => void review('reject')}>
              {t('退回（寫原因）')}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void review('approve')}
            >
              {t('看過全文與差異，核准上架')}
            </button>
          </div>
        </div>
      )}
      <div className="sk-actions">
        {newer && (
          <button type="button" className="btn primary" data-sktplup onClick={() => onPublish(newer)}>
            {t('看範本新版')}
          </button>
        )}
        {s.shared && s.canManage && (
          <button
            type="button"
            className="btn"
            data-skcopy
            disabled={busy}
            onClick={() => void copyToProject()}
          >
            {L('複製成專案技能', 'Copy as a project skill')}
          </button>
        )}
        {!s.shared && !platform && project?.canUpload && (
          <button type="button" className="btn" data-skup onClick={() => onPublish()}>
            {t('上傳新版本')}
          </button>
        )}
        {s.canManage && live && (
          <button type="button" className="btn danger-outline" disabled={busy} onClick={() => void remove()}>
            {s.shared ? L('取消選用', 'Stop using') : t('下架')}
          </button>
        )}
      </div>
    </>
  );
}
