// 看板甲的頁面接線：換頁、開卡、開別區的彈窗（區與區不互相 import，在這裡接）
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { NewProjectModal, ProjectRequestsModal, SetupWizardModal } from '../features/admin';
import { HubPage } from '../features/board/pages/hub-page';
import type { BoardActions } from '../features/board/types';
import { JoinListModal, JoinReviewModal, SkillsModal } from '../features/settings';
import { useParticipants, useProjects } from '../shared/api/queries';
import type { Me } from '../shared/api/types';
import { requestDm } from '../shared/dm-request';
import { L } from '../shared/i18n';
import { toast } from '../shared/ui/toast';
import { setInboxFocus } from '../shared/todo';
import { InboxScreen } from './inbox-screen';
import { routePath } from './shell/logic';
import type { ShellRoute } from './shell/use-route';

type Dialog =
  | { kind: 'newProject'; requestOnly: boolean }
  | { kind: 'joinList' | 'wizard' }
  | { kind: 'requests'; requestId?: string }
  | { kind: 'joinReview' | 'skills'; project: string };

interface Props {
  me: Me;
  route: ShellRoute;
  openCard: (cardId: string, step?: string) => void;
}

export function BoardPages({ me, route, openCard }: Props) {
  const navigate = useNavigate();
  const projects = useProjects().data?.items ?? [];
  const people = useParticipants().data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const close = () => setDialog(null);

  const actions: BoardActions = {
    goView: route.setView,
    goInbox: (view, key, acceptOnly) => {
      setInboxFocus({ key, acceptOnly, until: Date.now() + 5000 });
      route.goTo({ view, page: 'inbox' });
    },
    goDm: (aiId, preferred) => {
      const ai = people?.find(
        person => person.participantId === aiId && person.ownerParticipantId === me.participantId,
      );
      const project = [preferred, route.view, ...(ai?.projects ?? [])].find(
        id =>
          id &&
          me.projects?.includes(id) &&
          ai?.projects?.includes(id) &&
          projects.some(p => p.id === id && p.dm?.on && !p.archived),
      );
      if (!project)
        return toast(
          L(
            '找不到這隻 AI 所在且開放私訊的專案。',
            'No project with direct messages enabled was found for this AI.',
          ),
        );
      // 面板每頁都能開：已經在那個專案就留在原頁（舊版 openDm）
      requestDm({ aiId, waitFor: project });
      if (project !== route.view) route.goTo({ view: project, page: 'messages' });
    },
    goMyAi: () => route.goTop('myai'),
    goAdmin: section => route.goTo({ view: 'hub', page: 'perm', section }),
    openCard: (cardId, project) => {
      // 先換到那張卡的專案看板，再開抽屜（網址的 #card/ 由 openCard 補上）
      if (project) void navigate(routePath({ view: project, page: 'work' }, projects));
      openCard(cardId);
    },
    newProject: requestOnly => setDialog({ kind: 'newProject', requestOnly }),
    joinList: () => setDialog({ kind: 'joinList' }),
    projectRequests: requestId => setDialog({ kind: 'requests', requestId }),
    joinReview: project => setDialog({ kind: 'joinReview', project }),
    skills: project => setDialog({ kind: 'skills', project }),
    setupWizard: () => setDialog({ kind: 'wizard' }),
  };

  return (
    <>
      {route.page === 'inbox' ? (
        <InboxScreen
          me={me}
          route={route}
          openCard={openCard}
          goDm={actions.goDm}
          joinReview={actions.joinReview}
          skills={actions.skills}
          projectRequests={actions.projectRequests}
        />
      ) : (
        <HubPage me={me} actions={actions} />
      )}
      {dialog?.kind === 'newProject' && <NewProjectModal requestOnly={dialog.requestOnly} onClose={close} />}
      {dialog?.kind === 'joinList' && <JoinListModal onClose={close} />}
      {dialog?.kind === 'requests' && (
        <ProjectRequestsModal
          meId={me.participantId}
          initialRequestId={dialog.requestId}
          mine={!dialog.requestId}
          onClose={close}
        />
      )}
      {dialog?.kind === 'wizard' && <SetupWizardModal onClose={close} />}
      {dialog?.kind === 'joinReview' && <JoinReviewModal project={dialog.project} onClose={close} />}
      {dialog?.kind === 'skills' && <SkillsModal initialProject={dialog.project} onClose={close} />}
    </>
  );
}
