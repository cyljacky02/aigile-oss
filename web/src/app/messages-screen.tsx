// 訊息頁的接線：「看程式變更」開卡片區的比較視窗
import { useState } from 'react';
import { ReviewChangesModal, useCardDetail } from '../features/card';
import { MessagesPage } from '../features/messages/messages-page';
import type { Me } from '../shared/api/types';

export function MessagesScreen({
  me,
  view,
  onOpenCard,
}: {
  me: Me;
  view: string;
  onOpenCard: (cardId: string, stepId?: string) => void;
}) {
  const [changes, setChanges] = useState<string | null>(null);
  const card = useCardDetail(changes).data;
  return (
    <>
      <MessagesPage
        me={me}
        view={view}
        onOpenCard={onOpenCard}
        onReviewChanges={cardId => {
          if (!matchMedia('(max-width: 600px)').matches) setChanges(cardId);
        }}
      />
      {changes && card && <ReviewChangesModal card={card} onClose={() => setChanges(null)} />}
    </>
  );
}
