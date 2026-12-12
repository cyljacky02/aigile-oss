// 卡片抽屜主元件（.drawer-root > .drawer），組合詳情、編輯、決策、流程、審查、關聯、時間軸與行內回覆
import { Fragment, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { keys } from '../../../shared/api/keys';
import { useParticipants, useProjects } from '../../../shared/api/queries';
import type { Me } from '../../../shared/api/types';
import { uploadCardAttachments } from '../../../shared/attachments';
import { NOTE_TYPE } from '../../../shared/cards';
import type { InlineSubmitPayload } from '../../../shared/inline-answer';
import { L, personName, t } from '../../../shared/i18n';
import { ModalContent, ModalLayer, ModalTitle } from '../../../shared/ui/modal';
import { copyText } from '../../../shared/ui/copy';
import { toast } from '../../../shared/ui/toast';
import { cardDisplayStatus, isClosingSoon, shortTime } from '../logic';
import { verifyingMe } from '../../../shared/todo';
import { useCardDetail, usePatchCard, usePostMessage } from '../queries';
import { CardLinkModal } from './card-action-modals';
import { FlowStatusModal } from './flow-status-modal';
import { CardCompose } from './card-compose';
import { CardDecisionSection } from './card-decision-section';
import { CardEditForm } from './card-edit-form';
import { CardFamilySection } from './card-family-section';
import { CardReleaseSection } from './card-release-section';
import { CardFilesSection } from './card-files-section';
import { CardFlowSection } from './card-flow-section';
import { CardReviewSection, ReviewChangesModal } from './card-review-section';
import { CardHandoverBox, CardLinksSection, CardTimeline, ShaChip } from './card-timeline';
import { CardTimingSection } from './card-timing-section';
import { NewCardModal } from './new-card-modal';
import { scrollBehavior } from '../../../shared/ui/motion';

export interface CardDrawerProps {
  cardId: string | null;
  me: Me;
  readOnly?: boolean;
  onClose: () => void;
  onSelectCard?: (cardId: string) => void;
}

function DrawerPanel({
  children,
  headingRef,
}: {
  children: ReactNode;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  return (
    <ModalContent
      asChild
      aria-modal="true"
      aria-describedby={undefined}
      onInteractOutside={event => event.preventDefault()}
      onOpenAutoFocus={event => {
        event.preventDefault();
        openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        headingRef.current?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={event => {
        const opener = openerRef.current;
        if (opener?.isConnected) {
          event.preventDefault();
          opener.focus({ preventScroll: true });
        }
      }}
      onEscapeKeyDown={event => {
        const menu = headingRef.current
          ?.closest('.drawer')
          ?.querySelector<HTMLDetailsElement>('.st-menu[open]');
        if (menu) {
          event.preventDefault();
          menu.open = false;
          menu.querySelector('summary')?.focus();
        }
      }}
    >
      <aside className="drawer">{children}</aside>
    </ModalContent>
  );
}

export function CardDrawer({ cardId, me, readOnly = false, onClose, onSelectCard }: CardDrawerProps) {
  const qc = useQueryClient();
  const { data: card, isLoading, error } = useCardDetail(cardId);
  const participants = useParticipants().data ?? [];
  const projects = useProjects().data?.items ?? [];
  const patchCard = usePatchCard();
  const postMsg = usePostMessage();
  const headingRef = useRef<HTMLHeadingElement>(null);

  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editPreset, setEditPreset] = useState<{ status?: string; focus?: 'blocker' } | null>(null);
  const editing = editingCardId === cardId;
  const setEditing = (next: boolean) => {
    setEditingCardId(next ? cardId : null);
    if (!next) setEditPreset(null);
  };
  const [linkOpen, setLinkOpen] = useState(false);
  const [subCardOpen, setSubCardOpen] = useState(false);
  const [pickPromptCardId, setPickPromptCardId] = useState<string | null>(null);
  const [changesRound, setChangesRound] = useState<string | null | undefined>(undefined);
  const [sideOpen, setSideOpen] = useState(false);
  const [flowStatus, setFlowStatus] = useState<boolean | null>(null);

  const ro = readOnly || !!(card && me.readOnlyIn?.includes(card.project));

  // 外框也會加 ro-here（唯讀專案）：抽屜只在自己需要時加上，關閉時還原，不清掉外框的
  useEffect(() => {
    if (!cardId || !ro) return;
    const had = document.body.classList.contains('ro-here');
    document.body.classList.add('ro-here');
    return () => {
      document.body.classList.toggle('ro-here', had);
    };
  }, [cardId, ro]);

  useEffect(() => {
    if (!card?.cardId || !card.workflow?.steps?.length) return;
    const q = /\?(.+)$/.exec(location.hash)?.[1];
    if (!q) return;
    const sp = new URLSearchParams(q);
    const target = sp.get('step') || sp.get('stepId') || sp.get('stepName');
    if (!target) return;
    const st = card.workflow.steps.find(s => s.stepId === target || s.name === target);
    const sid = st?.stepId ?? target;
    const box = document.querySelector<HTMLElement>(`#card-drawer [data-flow-stepbox="${CSS.escape(sid)}"]`);
    if (!box) return;
    box.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
    box.classList.add('flash');
    const timer = window.setTimeout(() => box.classList.remove('flash'), 1200);
    return () => {
      window.clearTimeout(timer);
      box.classList.remove('flash');
    };
  }, [card?.cardId, card?.workflow?.steps]);

  if (!cardId) return null;

  const canEdit = !ro && me.memberType === 'human';
  const statusOptions =
    card?.type === NOTE_TYPE
      ? ['待處理', '已完成', '已封存']
      : ['待處理', '進行中', '受阻', '待確認', '已完成', '已封存'];

  async function handleStatusChange(nextStatus: string) {
    if (!card) return;
    if (card.flow && nextStatus !== '已封存') {
      setFlowStatus(nextStatus === '已完成');
      return;
    }
    if (nextStatus === '受阻') {
      setEditPreset({ status: '受阻', focus: 'blocker' });
      setEditingCardId(card.cardId);
      return;
    }
    await patchCard.mutateAsync({
      cardId: card.cardId,
      body: { status: nextStatus, version: card.version },
    });
    toast(L('已更新狀態', 'Status updated'));
  }

  async function handleCardReply(payload: InlineSubmitPayload) {
    if (!card) return;
    await uploadCardAttachments(payload.itemKey, card.project, card.cardId);
    await postMsg.mutateAsync({
      requestId: payload.requestId,
      text: `[回覆] ${card.cardId}：${payload.text}`,
      cardId: card.cardId,
      recipientIds: payload.recipients.map(r => r.id),
    });
    await qc.invalidateQueries({ queryKey: keys.cardDetail(card.cardId) });
    toast(
      payload.recipients.length
        ? t('已送出，通知 {names}', { names: payload.recipients.map(r => r.name).join('、') })
        : t('已送出（只留紀錄，沒有通知任何人）'),
    );
  }

  async function handleReopen() {
    if (!card) return;
    await patchCard.mutateAsync({
      cardId: card.cardId,
      body: { status: '待處理', version: card.version },
    });
    toast(t('已重新打開'));
  }

  // 待確認的卡驗收通過＝改成已完成（PATCH status）；/verify 只收已完成的卡，打了會回 409 NOT_DONE
  async function handleVerify() {
    if (!card) return;
    await patchCard.mutateAsync({
      cardId: card.cardId,
      body: { status: '已完成', version: card.version },
    });
    toast(t('已驗收通過'));
  }

  return (
    <ModalLayer
      onClose={onClose}
      containerProps={{ id: 'card-drawer', className: 'drawer-root', 'data-testid': 'card-drawer' }}
    >
      <div className="drawer-overlay" />
      <DrawerPanel headingRef={headingRef}>
        <div className="drawer-head">
          <div className="drawer-titles">
            <span className="cid">{cardId}</span>
            <ModalTitle asChild id="drawer-title">
              <h2 ref={headingRef} tabIndex={-1} data-nt>
                <span>{card?.title ?? L('卡片詳情', 'Card details')}</span>
              </h2>
            </ModalTitle>
            {card && (
              <>
                <span className="muted small">
                  {t('建立')} {shortTime(card.createdAt)}
                  {card.createdBy?.name ? ` · ${card.createdBy.name}` : ''}
                </span>
                <div className="drawer-chips">
                  <span className="dchip">
                    {verifyingMe(card, me.participantId, me.memberType === 'human')
                      ? L('等你驗收', 'Your review')
                      : cardDisplayStatus(card)}
                  </span>
                  {card.workflow?.flowV2?.closedByHand && (
                    <span className="card-manual-tag">{L('人工結案', 'Closed manually')}</span>
                  )}
                  <span className="dchip" data-nt>
                    {card.owner?.name ?? L('未指派', 'Unassigned')}
                  </span>
                  {card.review?.version && (
                    <span className="dchip">
                      <code title={card.review.version}>
                        {/^[0-9a-f]{40}/.test(card.review.version)
                          ? card.review.version.slice(0, 7)
                          : card.review.version}
                      </code>
                    </span>
                  )}
                  <button
                    type="button"
                    className="link small dchip-more"
                    data-side-toggle=""
                    aria-expanded={sideOpen}
                    onClick={() => setSideOpen(v => !v)}
                  >
                    {L('詳細資訊', 'Details')} {sideOpen ? '▴' : '▾'}
                  </button>
                </div>
                {card.type === NOTE_TYPE && (
                  <details className="ui-fold lock-line">
                    <summary>
                      {L(
                        '🔒 AI 看不到這張卡，除非你給它卡號。',
                        "🔒 AIs can't see this card unless you give them its number.",
                      )}{' '}
                      <span className="lock-more" data-nt>
                        {L('說明', 'More')}
                      </span>
                    </summary>
                    <p>
                      {L(
                        'AI 不會主動看到這張卡。下面的紀錄只存在卡片上，不會發到群組；你給 AI 卡號，它才讀得到卡片和紀錄。',
                        'AIs cannot see this card automatically. Notes below stay on the card and are not sent to the group; an AI can only read them if you give it the card ID.',
                      )}
                    </p>
                  </details>
                )}
              </>
            )}
          </div>
          <div className="drawer-acts">
            {card && canEdit && (
              <details className="st-menu">
                <summary className="btn small">{L('改狀態', 'Change status')} ▾</summary>
                <div className="st-list" role="menu">
                  {statusOptions.map(st => (
                    <button
                      key={st}
                      type="button"
                      className="st-it"
                      data-act="set-st"
                      data-st={st}
                      onClick={e => {
                        e.currentTarget.closest('details.st-menu')?.removeAttribute('open');
                        void handleStatusChange(st);
                      }}
                    >
                      {cardDisplayStatus({ type: card.type, status: st })}
                    </button>
                  ))}
                </div>
              </details>
            )}
            {card?.type === NOTE_TYPE && canEdit && card.status !== '已封存' && (
              <>
                {card.status !== '已完成' && (
                  <button
                    type="button"
                    className="btn small"
                    data-act="note-done"
                    onClick={() => void handleStatusChange('已完成')}
                  >
                    {L('結案', 'Close')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  data-act="note-archive"
                  onClick={() => void handleStatusChange('已封存')}
                >
                  {L('封存', 'Archive')}
                </button>
              </>
            )}
            {card && (
              <details className="more-acts">
                <summary
                  className="btn icon"
                  aria-label={L('其他動作', 'More actions')}
                  title={L('其他動作', 'More actions')}
                >
                  ⋯
                </summary>
                <div className="more-list">
                  <button
                    type="button"
                    className="btn act-btn"
                    data-act="copy-id"
                    onClick={async e => {
                      const menu = e.currentTarget.closest('details.more-acts');
                      if (await copyText(card.cardId)) {
                        menu?.removeAttribute('open');
                        toast(L(`已複製 ${card.cardId}`, `Copied ${card.cardId}`));
                      } else {
                        toast(
                          L(
                            `無法自動複製，請手動複製卡號 ${card.cardId}`,
                            `Could not copy automatically. Copy the card number ${card.cardId} by hand.`,
                          ),
                          6000,
                        );
                      }
                    }}
                  >
                    <b>{L('複製卡號', 'Copy card number')}</b>
                    <span>{L('貼到訊息裡', 'Paste into messages')}</span>
                  </button>
                  {card.status !== '已封存' && canEdit && card.type !== NOTE_TYPE && (
                    <button
                      type="button"
                      className="btn act-btn danger-outline"
                      data-act="set-st"
                      data-st={'已封存' /* i18n-ok */}
                      onClick={e => {
                        e.currentTarget.closest('details.more-acts')?.removeAttribute('open');
                        void handleStatusChange('已封存');
                      }}
                    >
                      <b>{L('封存', 'Archive')}</b>
                      <span>
                        {L('收起來，不在看板與 AI 預設查詢裡', 'Hide from board and default AI queries')}
                      </span>
                    </button>
                  )}
                </div>
              </details>
            )}
            {card && canEdit && !editing && (
              <button
                type="button"
                className="btn small drawer-edit"
                data-act="edit"
                data-testid="card-edit-btn"
                title={t('編輯')}
                onClick={() => setEditing(true)}
              >
                {t('編輯')}
              </button>
            )}
            <button
              className="btn icon modal-x"
              type="button"
              data-close-drawer
              data-testid="card-drawer-close"
              aria-label={t('關閉')}
              title={t('關閉')}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>

        <div className="drawer-cols">
          {card && (
            <section
              className="drawer-side"
              style={sideOpen ? { display: 'block' } : undefined}
              aria-label={L('卡片資訊', 'Card details')}
            >
              <dl className="dside">
                <dt>{t('狀態')}</dt>
                <dd>
                  <span>
                    {verifyingMe(card, me.participantId, me.memberType === 'human')
                      ? L('等你驗收', 'Your review')
                      : cardDisplayStatus(card)}
                  </span>
                  {card.workflow?.flowV2?.closedByHand && (
                    <>
                      {' '}
                      <span className="card-manual-tag">{L('人工結案', 'Closed manually')}</span>
                    </>
                  )}
                </dd>
                <dt>{L('負責', 'Owner')}</dt>
                <dd data-nt title={card.owner?.name}>
                  {card.owner?.name ?? L('未指派', 'Unassigned')}
                </dd>
                <dt>{t('專案')}</dt>
                <dd data-nt title={projects.find(p => p.id === card.project)?.name ?? card.project}>
                  {projects.find(p => p.id === card.project)?.name ?? card.project}
                </dd>
                {card.review?.version && (
                  <>
                    <dt>{L('版本', 'Version')}</dt>
                    <dd>
                      <ShaChip sha={card.review.version} />
                    </dd>
                  </>
                )}
                {card.waitFor && card.flow && (
                  <>
                    <dt>{t('等誰')}</dt>
                    <dd>{personName(card.waitFor.name)}</dd>
                  </>
                )}
                {card.parentId && (
                  <>
                    <dt>{L('母卡', 'Parent')}</dt>
                    <dd>
                      <button
                        type="button"
                        className="link small"
                        onClick={() => onSelectCard?.(card.parentId!)}
                      >
                        {card.parentId}
                      </button>
                    </dd>
                  </>
                )}
              </dl>
            </section>
          )}

          <div className="drawer-main">
            <div className="drawer-body">
              {isLoading && <p className="muted">{t('載入中…')}</p>}
              {error && <p className="error">{(error as Error).message}</p>}

              {card && (
                <>
                  {card.status === '已封存' && (
                    <div className="arch-note" role="status">
                      {t('已封存。內容和紀錄都還在，只是不在看板與 AI 預設查詢裡。')}
                      {canEdit && (
                        <div className="row">
                          <button
                            className="btn small"
                            type="button"
                            disabled={patchCard.isPending}
                            onClick={() => void handleReopen()}
                          >
                            {card.flow ? t('重新打開') : t('重新打開（改回待處理）')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {card.status === '已完成' && (card.verified || card.flow) && isClosingSoon(card) && (
                    <div className="dmarks">
                      <span className="pill-tag grey">{t('明天收起')}</span>
                      <span className="muted small">
                        {card.flow ? t('流程走完') : t('已驗證')}：{t('明天會自動收進已封存')}
                      </span>
                    </div>
                  )}

                  {verifyingMe(card, me.participantId, me.memberType === 'human') && (
                    <section className="now-acts" aria-label={L('現在要你處理', 'Action needed')}>
                      <b className="now-title">{L('現在要你處理', 'Action needed')}</b>
                      <button
                        type="button"
                        className="btn act-btn primary"
                        disabled={patchCard.isPending}
                        data-testid="card-verify-btn"
                        onClick={() => void handleVerify()}
                      >
                        <b>{L('驗收通過', 'Verify')}</b>
                        <span>{L('確認做好了，這張卡結案', 'Confirm it is done and close this card')}</span>
                      </button>
                    </section>
                  )}

                  {(card.done || card.verified) && card.type !== NOTE_TYPE && !card.flow && (
                    <div className="dmarks">
                      {(() => {
                        const doneSummary = [
                          card.done
                            ? L(
                                `完成：${card.done.by?.name || ''} ${shortTime(card.done.at)}`,
                                `Done: ${card.done.by?.name || ''} ${shortTime(card.done.at)}`,
                              )
                            : '',
                          card.verified
                            ? L(
                                `驗收：${card.verified.by?.name || ''} ${shortTime(card.verified.at)}`,
                                `Verified: ${card.verified.by?.name || ''} ${shortTime(card.verified.at)}`,
                              )
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ');
                        return card.verified ? (
                          <>
                            <span className="cmark ok-bg" title={doneSummary}>
                              ✓ {L('已完成', 'Done')}
                            </span>
                            <span className="muted small">{doneSummary}</span>
                          </>
                        ) : (
                          <>
                            <span className="cmark wait" title={doneSummary}>
                              {L('等驗收', 'Awaiting acceptance')}
                            </span>
                            <span className="muted small">{doneSummary}</span>
                            {card.done?.by?.participantId === me.participantId && (
                              <span className="muted small">
                                {L(
                                  '你是完成者，需由其他人或其他 AI 驗證。',
                                  'You marked this done; someone else needs to verify.',
                                )}
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  )}

                  <CardDecisionSection card={card} meId={me.participantId} members={participants} />

                  {editing ? (
                    <CardEditForm
                      card={card}
                      projects={projects}
                      participants={participants}
                      initialStatus={editPreset?.status}
                      focusField={editPreset?.focus}
                      onCancel={() => setEditing(false)}
                      onSaved={() => setEditing(false)}
                    />
                  ) : (
                    <>
                      <CardHandoverBox card={card} />
                      <CardFlowSection
                        card={card}
                        meId={me.participantId}
                        canEdit={canEdit}
                        onOpenChanges={roundId => setChangesRound(roundId ?? null)}
                        onPickParent={() => setPickPromptCardId(card.cardId)}
                      />
                      <CardFamilySection
                        card={card}
                        canEdit={canEdit}
                        promptOpen={pickPromptCardId === card.cardId}
                        onOpenPrompt={() => setPickPromptCardId(card.cardId)}
                        onClosePrompt={() => setPickPromptCardId(null)}
                        onSelectCard={onSelectCard}
                        onOpenNewSubCard={() => setSubCardOpen(true)}
                      />
                      <CardReleaseSection card={card} canEdit={canEdit} onSelectCard={onSelectCard} />
                      <CardReviewSection
                        card={card}
                        meId={me.participantId}
                        canRequest={canEdit}
                        onOpenChanges={roundId => setChangesRound(roundId ?? null)}
                      />

                      {(() => {
                        const isNote = card.type === NOTE_TYPE;
                        const fields: Array<[string, string | null | undefined]> = [
                          [
                            isNote ? L('內容', 'Details') : L('背景／緣由', 'Background / reason'),
                            card.reason,
                          ],
                          [L('下一步', 'Next step'), card.next],
                          [L('完成條件', 'Done when'), card.criteria],
                        ];
                        const filled = fields.filter(([, v]) => !!v);
                        const blank = fields.filter(([, v]) => !v).map(([k]) => k);
                        return (
                          <>
                            {!card.flow && (
                              <div className="dmeta">
                                <span className="dmeta-i dmeta-h">
                                  <b className="dmeta-k">
                                    {card.waitFor ? L('等誰', 'Waiting on') : L('卡住', 'Blocked')}
                                  </b>
                                  <span>
                                    {(card.waitFor && personName(card.waitFor.name)) ||
                                      card.blocker ||
                                      L('沒有', 'None')}
                                  </span>
                                </span>
                              </div>
                            )}
                            {filled.length > 0 && (
                              <dl className="dstack">
                                {filled.map(([k, v]) => (
                                  <Fragment key={k}>
                                    <dt>{k}</dt>
                                    <dd data-nt>{v}</dd>
                                  </Fragment>
                                ))}
                              </dl>
                            )}
                            {blank.length > 0 && (
                              <div className="dblank">
                                <span>
                                  <span className="dblank-l">{L('還沒填：', 'Not filled in yet:')}</span>
                                  {blank.map(k => (
                                    <span key={k} className="dblank-k">
                                      {k}
                                    </span>
                                  ))}
                                </span>
                                {canEdit && (
                                  <button
                                    type="button"
                                    className="btn small"
                                    data-act="edit"
                                    onClick={() => setEditing(true)}
                                  >
                                    {L('＋ 補上', '＋ Add')}
                                  </button>
                                )}
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </>
                  )}

                  <CardFilesSection card={card} />
                  <CardLinksSection
                    card={card}
                    canEdit={canEdit}
                    onOpenCard={onSelectCard}
                    onOpenLinkModal={() => setLinkOpen(true)}
                  />
                  {!editing && <CardTimingSection card={card} />}
                  <CardTimeline key={card.cardId} card={card} onOpenCard={onSelectCard} />
                </>
              )}
            </div>

            {card && canEdit && !editing && (
              <CardCompose
                card={card}
                meId={me.participantId}
                participants={participants}
                onReplySubmit={handleCardReply}
              />
            )}
          </div>
        </div>
      </DrawerPanel>

      {card && flowStatus !== null && (
        <FlowStatusModal cardId={card.cardId} close={flowStatus} onClose={() => setFlowStatus(null)} />
      )}
      {card && linkOpen && <CardLinkModal card={card} onClose={() => setLinkOpen(false)} />}

      {card && subCardOpen && (
        <NewCardModal
          meId={me.participantId}
          projects={projects}
          participants={participants}
          parentCard={card}
          onClose={() => setSubCardOpen(false)}
          onCreated={created => onSelectCard?.(created.cardId)}
        />
      )}

      {card && changesRound !== undefined && (
        <ReviewChangesModal
          card={card}
          initialRoundId={changesRound ?? undefined}
          onClose={() => setChangesRound(undefined)}
        />
      )}
    </ModalLayer>
  );
}
