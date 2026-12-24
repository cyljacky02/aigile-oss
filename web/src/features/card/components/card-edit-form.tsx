// 卡片抽屜內的編輯表單（#card-edit：基本欄位、決策欄位、類型轉換確認、流程跳轉）
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useProjects } from '../../../shared/api/queries';
import type { Participant, Project } from '../../../shared/api/types';
import { NOTE_TYPE } from '../../../shared/cards';
import { L, t } from '../../../shared/i18n';
import { canAssignIn, joinedIn } from '../../../shared/permissions/members';
import { confirmDialog } from '../../../shared/ui/confirm';
import { Select } from '../../../shared/ui/select';
import { toast } from '../../../shared/ui/toast';
import { cardDisplayStatus } from '../logic';
import { useCardAction, usePatchCard } from '../queries';
import type { CardDetail } from '../types';

export function CardEditForm({
  card,
  projects,
  participants,
  initialStatus,
  focusField,
  onCancel,
  onSaved,
  onOpenFlowSwitch,
}: {
  card: CardDetail;
  projects: Project[];
  participants: Participant[];
  initialStatus?: string;
  focusField?: 'blocker';
  onCancel: () => void;
  onSaved: () => void;
  onOpenFlowSwitch?: () => void;
}) {
  const patchCard = usePatchCard();
  const cardAction = useCardAction();
  const blockerRef = useRef<HTMLInputElement | null>(null);

  const curStep = card.workflow?.steps?.find(s => ['ready', 'review', 'stuck'].includes(s.status));
  const [title, setTitle] = useState(card.title);
  const [type, setType] = useState(card.type);
  const [status, setStatus] = useState(initialStatus ?? card.status);

  useEffect(() => {
    if (focusField === 'blocker') blockerRef.current?.focus();
  }, [focusField]);
  const [project, setProject] = useState(card.project);
  const [ownerId, setOwnerId] = useState(card.owner?.participantId ?? '');
  const [waitForId, setWaitForId] = useState(card.waitFor?.participantId ?? '');
  const [reason, setReason] = useState(card.reason ?? '');
  const [next, setNext] = useState(card.next ?? '');
  const [blocker, setBlocker] = useState(card.blocker ?? '');
  const [criteria, setCriteria] = useState(card.criteria ?? '');

  // 決策欄位
  const [question, setQuestion] = useState(card.decision?.question ?? '');
  const [recommendation, setRecommendation] = useState(card.decision?.recommendation ?? '');
  const [optionsText, setOptionsText] = useState((card.decision?.options ?? []).join('\n'));
  const [impact, setImpact] = useState(card.decision?.impact ?? '');
  const [afterNext, setAfterNext] = useState(card.decision?.afterNext ?? '');
  const [deciderId, setDeciderId] = useState(card.decision?.decider?.participantId ?? '');

  // 流程跳轉
  const [flowStepId, setFlowStepId] = useState(curStep?.stepId ?? '');
  const [jumpReason, setJumpReason] = useState('');
  const [jumpNotify, setJumpNotify] = useState(false);

  const isNote = type === NOTE_TYPE;
  const jumping = !!(flowStepId && flowStepId !== (curStep?.stepId ?? ''));
  const projData = useProjects().data;
  // 只列這張卡（表單上選的）專案能接的人；原本選著、現在不能接的照樣列出並標明，才改得掉
  const peopleOptions = (current: string) =>
    participants
      .filter(p =>
        project
          ? p.participantId === current || canAssignIn(p, project, projData, isNote)
          : !isNote || p.memberType === 'human',
      )
      .map(p => {
        const outside = !!project && !joinedIn(p, project, projData);
        return outside
          ? {
              value: p.participantId,
              label: L(`${p.name}（不在這個專案）`, `${p.name} (not in this project)`),
              keep: true,
            }
          : { value: p.participantId, label: p.name };
      });
  const humans = participants.filter(p => p.memberType === 'human');

  const statusList = isNote
    ? ['待處理', '已完成', '已封存']
    : [
        ...(card.status === '待整理' ? ['待整理'] : []),
        '待處理',
        '進行中',
        '受阻',
        '待確認',
        '已完成',
        '已封存',
      ];

  const busy = patchCard.isPending || cardAction.isPending;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (jumping && !jumpReason.trim()) {
      toast(L('跳轉流程一定要寫原因', 'Jump reason is required'));
      return;
    }

    let publishNotes: boolean | undefined;
    if (type !== card.type) {
      if (type === NOTE_TYPE) {
        const aiSelected = [ownerId, waitForId]
          .map(id => participants.find(p => p.participantId === id))
          .find(p => p?.memberType === 'ai');
        if (aiSelected) {
          toast(
            t('{name} 是 AI：請先改成人負責人（等誰也是），才能改成人的紀錄。', {
              name: aiSelected.name,
            }),
          );
          return;
        }
        const ok = await confirmDialog({
          title: t('改成人的紀錄？'),
          confirmText: t('改成人的紀錄'),
          message: t(
            '改成人的紀錄後，AI 不會再主動看到這張卡。之前發到群組的相關訊息還在，之後可以再改回來。',
          ),
        });
        if (!ok) return;
      } else if (card.type === NOTE_TYPE) {
        const ok = await confirmDialog({
          title: t('改成{type}卡？', { type }),
          confirmText: t('改成{type}卡', { type }),
          message: t('改成{type}卡後，AI 會主動看到、也會收到通知（含既有紀錄）。確定嗎？', { type }),
        });
        if (!ok) return;
        publishNotes = true;
      }
    }

    const body: Record<string, unknown> = {
      title: title.trim(),
      type,
      status,
      project,
      ownerId: ownerId || null,
      waitForId: waitForId || null,
      reason: reason.trim(),
      next: next.trim(),
      blocker: blocker.trim(),
      criteria: criteria.trim(),
      version: card.version,
      ...(publishNotes !== undefined ? { publishNotes } : {}),
    };

    if (card.type === '決策' && !card.decision?.result) {
      body.question = question.trim();
      body.recommendation = recommendation.trim();
      body.options = optionsText
        .split('\n')
        .map(x => x.trim())
        .filter(Boolean);
      body.impact = impact.trim();
      body.afterNext = afterNext.trim();
      if (deciderId) body.deciderId = deciderId;
    }

    await patchCard.mutateAsync({ cardId: card.cardId, body });

    if (jumping) {
      await cardAction.mutateAsync({
        cardId: card.cardId,
        path: 'flow-jump',
        body: { stepId: flowStepId, reason: jumpReason.trim(), notifyMembers: jumpNotify },
      });
    }

    toast(t('已儲存'));
    onSaved();
  }

  return (
    <form id="card-edit" className="stack" data-testid="card-edit-form" onSubmit={e => void handleSubmit(e)}>
      <label>
        {t('標題')}
        <input name="title" required maxLength={100} value={title} onChange={e => setTitle(e.target.value)} />
      </label>

      {card.type !== '決策' && (
        <label>
          {t('類型')}
          <Select
            label={t('類型')}
            value={type}
            options={[
              { value: card.type === '阻塞' ? '阻塞' : '工作', label: '工作' },
              { value: NOTE_TYPE, label: '人的紀錄' },
            ]}
            onChange={setType}
          />
        </label>
      )}

      <label>
        {t('狀態')}
        <Select
          label={t('狀態')}
          value={status}
          options={statusList.map(st => ({
            value: st,
            label: cardDisplayStatus({ type, status: st }),
            disabled:
              (card.type === '決策' && st === '已完成') ||
              (!!card.flow && card.status !== '已封存' && st !== card.status && st !== '已封存'),
          }))}
          onChange={setStatus}
        />
        {card.flow && card.status !== '已封存' && (
          <small className="muted">{t('由流程決定；可選「已封存」或改下方「流程走到」')}</small>
        )}
      </label>

      {card.workflow?.flowV2?.canIntervene && (card.workflow.flowV2.jumpSteps?.length ?? 0) > 0 && (
        <div className="edit-flow-box stack">
          <label>
            {t('流程走到')}
            <Select
              label={t('流程走到')}
              value={flowStepId}
              options={[
                ...(!curStep ? [{ value: '', label: L('（流程走完了）', '(finished)'), keep: true }] : []),
                ...(card.workflow.flowV2.jumpSteps ?? []).map(s => ({
                  value: s.id,
                  label:
                    s.id === curStep?.stepId
                      ? `${s.name}${t('（目前）')}`
                      : s.otherBranch
                        ? s.name + L('（另一條分支）', ' (another branch)')
                        : s.name,
                  keep: true,
                })),
              ]}
              onChange={setFlowStepId}
            />
          </label>
          {onOpenFlowSwitch && (
            <div>
              <button type="button" className="link small" onClick={onOpenFlowSwitch}>
                {L('換流程…', 'Switch workflow…')}
              </button>
            </div>
          )}
          {jumping && (
            <div className="stack">
              <label>
                {t('跳轉原因（必填）')}
                <textarea
                  name="jumpReason"
                  rows={2}
                  maxLength={500}
                  value={jumpReason}
                  placeholder={t('說明為什麼要跳到這一步')}
                  onChange={e => setJumpReason(e.target.value)}
                />
              </label>
              <label className="small flow-chk">
                <input type="checkbox" checked={jumpNotify} onChange={e => setJumpNotify(e.target.checked)} />
                <span>{t('同時通知專案成員')}</span>
              </label>
            </div>
          )}
        </div>
      )}

      {card.type === '決策' && !card.decision?.result && (
        <>
          <label>
            {t('決策問題')}
            <input
              name="question"
              required
              maxLength={200}
              value={question}
              onChange={e => setQuestion(e.target.value)}
            />
          </label>
          <label>
            {t('建議方案')}
            <textarea
              name="recommendation"
              rows={2}
              maxLength={500}
              value={recommendation}
              onChange={e => setRecommendation(e.target.value)}
            />
          </label>
          <label>
            {t('選項')}
            <textarea
              name="options"
              rows={2}
              value={optionsText}
              placeholder={t('每行一個，最多 4 個；留白＝「同意」')}
              onChange={e => setOptionsText(e.target.value)}
            />
          </label>
          <label>
            {t('影響')}
            <input name="impact" maxLength={200} value={impact} onChange={e => setImpact(e.target.value)} />
          </label>
          <label>
            {t('決定後')}
            <input
              name="afterNext"
              maxLength={300}
              value={afterNext}
              onChange={e => setAfterNext(e.target.value)}
            />
          </label>
          <label>
            {t('決策者')}
            <Select
              label={t('決策者')}
              member
              value={deciderId}
              options={humans.map(p => ({ value: p.participantId, label: p.name }))}
              onChange={setDeciderId}
            />
          </label>
        </>
      )}

      <label>
        {t('專案')}
        <Select
          label={t('專案')}
          value={project}
          options={projects.map(p => ({ value: p.id, label: p.name, keep: true }))}
          onChange={setProject}
        />
      </label>

      <label>
        {isNote ? t('內容') : t('背景／緣由')}
        <textarea
          name="reason"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={e => setReason(e.target.value)}
        />
      </label>

      <label>
        {t('負責人')}
        <Select
          label={t('負責人')}
          member
          value={ownerId}
          options={[{ value: '', label: '未指派' }, ...peopleOptions(ownerId)]}
          onChange={setOwnerId}
        />
      </label>

      <label>
        {t('下一步')}
        <textarea name="next" rows={2} maxLength={300} value={next} onChange={e => setNext(e.target.value)} />
      </label>

      {!card.flow && (
        <>
          <label>
            {t('卡住原因')}
            <input
              ref={blockerRef}
              name="blocker"
              maxLength={300}
              placeholder={t('卡在哪裡、需要誰協助')}
              value={blocker}
              onChange={e => setBlocker(e.target.value)}
            />
          </label>
          <label>
            {t('等誰')}
            <Select
              label={t('等誰')}
              member
              value={waitForId}
              options={[{ value: '', label: '不用等人' }, ...peopleOptions(waitForId)]}
              onChange={setWaitForId}
            />
          </label>
        </>
      )}

      <label>
        {t('完成條件')}
        <textarea
          name="criteria"
          rows={2}
          maxLength={500}
          value={criteria}
          onChange={e => setCriteria(e.target.value)}
        />
      </label>

      <div className="row end">
        <button className="btn" type="button" data-act="cancel-edit" disabled={busy} onClick={onCancel}>
          {t('取消')}
        </button>
        <button className="btn primary" type="submit" disabled={busy} data-testid="card-edit-save">
          {busy ? t('儲存中…') : t('儲存')}
        </button>
      </div>
    </form>
  );
}
