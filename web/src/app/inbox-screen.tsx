// 收件匣的接線：開別區的彈窗
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { NewCardModal, ReviewChangesModal } from '../features/card';
import { useCardDetail } from '../features/card/queries';
import { InboxPage } from '../features/board/pages/inbox-page';
import type { InboxActions } from '../features/board/inbox-types';
import { DevicesModal, PersonalSettingsModal } from '../features/settings';
import { useParticipants, useProjects } from '../shared/api/queries';
import type { Me } from '../shared/api/types';
import type { Suggestion } from '../shared/cards';
import { useMyProjects } from '../shared/permissions/projects';
import { useAskAi } from './ask-ai';
import type { ShellRoute } from './shell/use-route';
import { routePath } from './shell/logic';

interface Props {
  me: Me;
  route: ShellRoute;
  openCard: (cardId: string, step?: string) => void;
  goDm: InboxActions['goDm'];
  joinReview: (project: string) => void;
  skills: (project: string) => void;
  projectRequests: (requestId?: string) => void;
}

export function InboxScreen({ me, route, openCard, goDm, joinReview, skills, projectRequests }: Props) {
  const navigate = useNavigate();
  const projects = useProjects().data?.items ?? [];
  const myProjects = useMyProjects(me);
  const mine = myProjects.mine;
  const askAi = useAskAi(me, route, myProjects);
  const participants = useParticipants().data ?? [];
  const [editing, setEditing] = useState<Suggestion | null>(null);
  const [modal, setModal] = useState<'devices' | 'profile' | null>(null);
  const [changes, setChanges] = useState<{ cardId: string; roundId: string | null } | null>(null);
  const card = useCardDetail(changes?.cardId ?? null).data;
  const close = () => setModal(null);
  const actions: InboxActions = {
    openCard,
    goDm,
    editSuggestion: setEditing,
    goMessages: (project, messageId) => {
      const view = project || (messageId ? 'cross' : route.view);
      if (!messageId) return route.goTo({ view, page: 'messages' });
      void navigate(
        routePath({ view, page: 'messages' }, projects) + '#msg-' + encodeURIComponent(messageId),
      );
    },
    joinReview,
    skills,
    projectRequests,
    reviewChanges: (cardId, roundId) => setChanges({ cardId, roundId }),
    devices: () => setModal('devices'),
    profile: () => setModal('profile'),
    memberRoles: project => route.goTo({ view: project, page: 'settings', section: 'roles' }),
    goMyAi: () => route.goTop('myai'),
  };
  return (
    <>
      <InboxPage me={me} view={route.view} actions={actions} />
      {editing && (
        <NewCardModal
          meId={me.participantId}
          projects={projects.filter(p => mine.includes(p.id))}
          participants={participants}
          suggestion={editing}
          onClose={() => setEditing(null)}
        />
      )}
      {modal === 'devices' && <DevicesModal meName={me.name} onClose={close} />}
      {modal === 'profile' && (
        <PersonalSettingsModal
          me={me}
          projects={projects}
          initialTab="me"
          onClose={close}
          onAskAvatar={() => askAi.ask({ kind: 'my-avatar' })}
          onAskRole={project => askAi.ask({ kind: 'role', projects: [project] })}
        />
      )}
      {askAi.dialogs}
      {changes && card && (
        <ReviewChangesModal
          card={card}
          initialRoundId={changes.roundId ?? undefined}
          onClose={() => setChanges(null)}
        />
      )}
    </>
  );
}
