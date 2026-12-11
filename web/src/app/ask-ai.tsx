// 「請它幫自己做頭像」「跟 AI 討論新角色」：挑一隻開了私訊的自己的 AI，打開私訊面板並打好開頭（舊版 askAvatar）
import { useState } from 'react';
import { useDmEntry, useEnableDm } from '../features/messages';
import { useParticipants } from '../shared/api/queries';
import type { Me, Participant } from '../shared/api/types';
import { requestDm } from '../shared/dm-request';
import { L, t } from '../shared/i18n';
import type { MyProjects } from '../shared/permissions/projects';
import { Avatar } from '../shared/ui/avatar';
import { Modal } from '../shared/ui/modal';
import { toast } from '../shared/ui/toast';
import type { ShellRoute } from './shell/use-route';

export type AskAi =
  | { kind: 'avatar'; aiId: string }
  /** 個人頭像：我的哪一隻 AI 都行 */
  | { kind: 'my-avatar' }
  /** projects：這個新角色能建在哪幾個專案 */
  | { kind: 'role'; projects: string[] };

type Ai = Participant & { ownerParticipantId?: string; projects?: string[]; status?: string };
interface Candidate {
  ai: Ai;
  project: string;
}

export function useAskAi(me: Me, route: ShellRoute, projects: MyProjects) {
  const participants = (useParticipants().data ?? []) as Ai[];
  const [pickProject, setPickProject] = useState<string[] | null>(null);
  const [pickAi, setPickAi] = useState<{ list: Candidate[]; opening: string; role?: string } | null>(null);
  const here = route.view === 'hub' || route.view === 'cross' ? null : route.view;
  const dm = useDmEntry(me, route.view);
  const enableDm = useEnableDm(dm);
  const dmOn = dm.dmOn;
  const mine = participants.filter(
    p => p.memberType === 'ai' && p.ownerParticipantId === me.participantId && p.status !== 'disabled',
  );

  function go({ ai, project }: Candidate, text: string) {
    requestDm({ aiId: ai.participantId, text, waitFor: project });
    // 面板每頁都能開：只有換專案時才換頁（總覽、管理頁沒有專案版，改到訊息頁）
    if (project === route.view) return;
    const page = route.page === 'hub' || route.page === 'perm' ? 'messages' : route.page;
    route.goTo({ view: project, page });
  }

  /** role：討論新角色的那個專案 */
  function choose(ais: Ai[], opening: string, role?: string) {
    const list = ais.flatMap(ai => {
      const project = (role ? [role] : [here, ...(ai.projects ?? [])]).find(
        p => !!p && (ai.projects ?? []).includes(p) && dmOn(p),
      );
      return project ? [{ ai, project }] : [];
    });
    if (!list.length) {
      // 就在這個專案、看得到私訊入口：直接走「怎麼打開」
      if ((!role || role === here) && here && dm.entry) return void enableDm(here);
      const where = role
        ? projects.name(role)
        : ais.length === 1
          ? L(`${ais[0]!.name} 所在的專案`, `${ais[0]!.name}'s projects`)
          : L('你的 AI 所在的專案', "your AI's projects");
      return toast(
        L(
          `${where}還沒開放私訊自己的 AI；請管理員在「管理員設定 › 專案 → ⋯」打開。`,
          `Direct messages to your own AI are not turned on for ${where}. Ask an admin to turn them on.`,
        ),
      );
    }
    if (list.length === 1) return go(list[0]!, opening);
    setPickAi({ list, opening, role });
  }
  function discussRole(project: string) {
    const ais = mine.filter(a => (a.projects ?? []).includes(project));
    if (!ais.length)
      return toast(
        L(
          `你在「${projects.name(project)}」沒有自己的 AI；先到「我的 AI」新增一個，再跟它討論新角色。`,
          `You have no AI in "${projects.name(project)}". Add one in My AI first.`,
        ),
      );
    choose(ais, t('我想要一個新角色：'), project);
  }
  function ask(request: AskAi) {
    if (request.kind === 'my-avatar') return choose(mine, t('幫我做一個頭像：'));
    if (request.kind === 'avatar')
      return choose(
        mine.filter(a => a.participantId === request.aiId),
        t('幫你自己做一個頭像：'),
      );
    const list = request.projects;
    if (here && list.includes(here)) return discussRole(here);
    if (list.length === 1) return discussRole(list[0]!);
    if (list.length) setPickProject(list);
  }

  const dialogs = (
    <>
      {pickProject && (
        <Modal
          title={t('新角色要建在哪個專案？')}
          size="narrow"
          onClose={() => setPickProject(null)}
          foot={
            <button type="button" className="btn" onClick={() => setPickProject(null)}>
              {t('取消')}
            </button>
          }
        >
          <p className="muted small">{t('新角色只屬於一個專案，只有那個專案的成員能選。')}</p>
          <div className="proj-row">
            {pickProject.map(id => (
              <button
                key={id}
                type="button"
                className="btn"
                data-rp={id}
                onClick={() => {
                  setPickProject(null);
                  discussRole(id);
                }}
              >
                {projects.name(id)}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {pickAi && (
        <Modal
          title={t(pickAi.role ? '跟哪隻 AI 討論新角色？' : '請哪隻 AI 幫你做頭像？')}
          size="narrow"
          onClose={() => setPickAi(null)}
        >
          <div className="an-sheet">
            {pickAi.list.map(c => (
              <button
                key={c.ai.participantId}
                type="button"
                className="dm-row"
                onClick={() => {
                  setPickAi(null);
                  go(c, pickAi.opening);
                }}
              >
                <Avatar of={c.ai} />
                <span className="dm-row-main">
                  <b>{c.ai.name}</b>
                  <span className="dm-prev">{projects.name(c.project)}</span>
                </span>
              </button>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
  return { ask, dialogs, ready: dm.ready };
}
