import { isAdminOf } from '../../shared/permissions/members';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../shared/api/api';
import { useProjects } from '../../shared/api/queries';
import type { Me } from '../../shared/api/types';
import { secondaryWorkspace } from '../../shared/auth/store';
import { L } from '../../shared/i18n';
import { SkillsView } from '../settings';
import { AdminAccountsSection } from './components/admin-accounts';
import { AdminAuditSection, AdminSystemSection } from './components/admin-audit-system';
import { AdminGroupSection, AdminToolsSection } from './components/admin-group-tools';
import { AdminMembersSection } from './components/admin-members';
import { AdminModelsSection, AdminRolesSection, AdminTodoSection } from './components/admin-models-roles';
import { AdminProjectsSection } from './components/admin-projects';
import { UpdateBanner } from './components/admin-update';
import { WorkspaceRosterPanel } from './components/workspace-roster-panel';
import {
  AdminInviteModal,
  AdminInvitesSection,
  InviteLinkModal,
  type InviteOut,
} from './components/invite-modals';
import { EditSlugModal, NewProjectModal } from './components/project-modals';
import { DeletePolicyModal, ManagementAuditModal, RecoveryModal } from './components/recovery-modals';
import {
  ADM_GROUPS,
  ADM_SECS,
  canOpenAdminSection,
  resolveAdminSection,
  type AdminSectionKey,
} from './logic';
import { useNarrow } from './use-narrow';
import type { AdminProject, WorkspacesRes } from './types';

export function AdminPage({
  me,
  section,
  onSelectSection,
  onOpenProjectSettings,
  onGoHub,
  directoryTarget,
  onDiscussRole,
}: {
  onDiscussRole?: (projectId: string) => void;
  me: Me;
  section?: string;
  onSelectSection: (sec: AdminSectionKey) => void;
  onOpenProjectSettings: (projectId: string, section?: string) => void;
  onGoHub: () => void;
  directoryTarget?: HTMLDivElement | null;
}) {
  const projQ = useProjects();
  const wsQ = useQuery({
    queryKey: ['admin', 'workspaces'],
    queryFn: () => api<WorkspacesRes>('/api/workspaces').catch(() => null),
  });

  const [showNewProj, setShowNewProj] = useState(false);
  const [slugTarget, setSlugTarget] = useState<AdminProject | null>(null);
  const [showRecovery, setShowRecovery] = useState(false);
  const [showDeletePolicy, setShowDeletePolicy] = useState(false);
  const [showMgmtAudit, setShowMgmtAudit] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteLink, setInviteLink] = useState<InviteOut | null>(null);

  const narrow = useNarrow();
  const projData = projQ.data;
  const isAdmin = isAdminOf(projData, me.participantId);
  const leadProjectIds = Object.entries(projData?.leaders ?? {})
    .filter(([, ids]) => ids.includes(me.participantId))
    .map(([pj]) => pj);

  const wsData = wsQ.data;
  const workspaceAdmin = !!wsData?.items.some(w => w.id === wsData.currentWorkspaceId && w.role === 'admin');
  const canCreateWorkspace = wsData?.canCreate === true;

  const permOpts = {
    isAdmin,
    leadCount: leadProjectIds.length,
    workspaceAdmin,
    canCreateWorkspace,
    secondaryWorkspace,
  };

  // 兩份都讀過才知道能看哪些區塊。只到一份就決定，會先閃過別的區塊。
  // 不能用 isPending：讀取失敗後，裡面的元件一出現就會重讀，又變回 pending，畫面和請求會一直重複
  if (!projQ.isFetched || !wsQ.isFetched)
    return (
      <div className="adm-shell">
        <p className="muted small">{L('載入中…', 'Loading…')}</p>
      </div>
    );

  const activeSec = resolveAdminSection(section, permOpts);
  // 左欄「專案清單」右邊的數字：沒封存的專案（負責人只算自己負責的）
  const projectCount = ((projData?.items ?? []) as { id: string; archived?: unknown }[]).filter(
    p => !p.archived && (isAdmin || leadProjectIds.includes(p.id)),
  ).length;
  const activeMeta = ADM_SECS.find(s => s.key === activeSec) ?? ADM_SECS[0]!;

  function renderBody() {
    if (activeSec === 'todo') {
      return <AdminTodoSection meId={me.participantId} onSelectSection={onSelectSection} />;
    }
    if (activeSec === 'group') {
      return <AdminGroupSection />;
    }
    if (activeSec === 'invites') {
      return (
        <AdminInvitesSection
          onOpenInvite={() => setShowInviteModal(true)}
          onShowLink={out => setInviteLink(out)}
        />
      );
    }
    if (activeSec === 'members') {
      return (
        <AdminMembersSection
          meId={me.participantId}
          isAdmin={isAdmin}
          leadProjectIds={leadProjectIds}
          onOpenInvites={() => onSelectSection('invites')}
          onOpenAccounts={() => onSelectSection('accounts')}
          onShowInviteLink={out => setInviteLink(out)}
        />
      );
    }
    if (activeSec === 'roster') {
      return (
        <WorkspaceRosterPanel meId={me.participantId} onOpenInvites={() => onSelectSection('invites')} />
      );
    }
    if (activeSec === 'roles') {
      return (
        <AdminRolesSection
          isAdmin={isAdmin}
          leadProjectIds={leadProjectIds}
          onOpenProjectRoles={pj => onOpenProjectSettings(pj, 'roles')}
          onDiscussRole={onDiscussRole}
        />
      );
    }
    if (activeSec === 'skills') {
      return <SkillsView showHeader />;
    }
    if (activeSec === 'accounts') {
      return <AdminAccountsSection meId={me.participantId} onShowInviteLink={out => setInviteLink(out)} />;
    }
    if (activeSec === 'projects') {
      return (
        <AdminProjectsSection
          isAdmin={isAdmin}
          leadProjectIds={leadProjectIds}
          onNewProject={() => setShowNewProj(true)}
          onOpenRecovery={() => setShowRecovery(true)}
          onEditSlug={p => setSlugTarget(p)}
          onOpenSettings={onOpenProjectSettings}
        />
      );
    }
    if (activeSec === 'models') {
      return <AdminModelsSection onOpenProjectModels={pj => onOpenProjectSettings(pj, 'models')} />;
    }
    if (activeSec === 'tools') {
      return <AdminToolsSection />;
    }
    if (activeSec === 'audit') {
      return (
        <AdminAuditSection
          onOpenManagementAudit={() => setShowMgmtAudit(true)}
          onOpenRecovery={() => setShowRecovery(true)}
          onOpenDeletePolicy={() => setShowDeletePolicy(true)}
        />
      );
    }
    if (activeSec === 'system') {
      return <AdminSystemSection platform={false} />;
    }
    if (activeSec === 'platform') {
      return <AdminSystemSection platform />;
    }
    return null;
  }

  // 手機（舊版 narrowPerm）：/admin 只出清單，點進去才看內容
  const list = narrow && !section;

  const directory = (
    <nav
      className={`adm-nav ${list ? 'adm-list' : 'adm-sidebar'}`}
      aria-label={L('管理員設定的區塊', 'Admin sections')}
    >
      <button type="button" className="adm-exit" onClick={onGoHub}>
        ‹ {L('工作區', 'Workspace')}
      </button>
      <div className="adm-directory-title">{L('管理員設定', 'Admin settings')}</div>
      {ADM_GROUPS.map(g => {
        const items = ADM_SECS.filter(s => g.keys.includes(s.key) && canOpenAdminSection(s.key, permOpts));
        if (!items.length) return null;
        return (
          <div key={g.group} className="adm-group" data-adm-group={g.group}>
            <div className="adm-group-label">{L(g.zh, g.en)}</div>
            {items.map(item => (
              <button
                key={item.key}
                type="button"
                className={`adm-li${item.key === activeSec ? ' sel' : ''}`}
                data-adm={item.key}
                aria-current={item.key === activeSec ? 'page' : undefined}
                onClick={() => onSelectSection(item.key)}
              >
                <span className="adm-t">
                  <b>{L(item.zh, item.en)}</b>
                </span>
                {item.key === 'projects' && <span className="adm-c muted small">{projectCount}</span>}
                <span className="adm-go" aria-hidden="true">
                  ›
                </span>
              </button>
            ))}
          </div>
        );
      })}
    </nav>
  );

  return (
    <div id={directoryTarget ? undefined : 'admin-directory'} className="adm-shell" data-testid="admin-page">
      {isAdmin && <UpdateBanner />}
      {(!narrow || list) && (directoryTarget ? createPortal(directory, directoryTarget) : directory)}

      {!list && (
        <section
          // 舊版的頁籤 class：成員那幾頁用自己的名字，專案清單給負責人看時是 leadproj，其他是 admin（不套外層白框）
          className={`adm-main wpanel pm-panel adm-sec-${activeSec} pm-tab-${
            ['members', 'roster', 'roles', 'skills'].includes(activeSec)
              ? activeSec
              : activeSec === 'projects' && !isAdmin
                ? 'leadproj'
                : 'admin'
          }`}
        >
          {narrow && (
            <Link className="ph-back pm-back" to="/admin">
              ‹ {L('管理員設定', 'Admin settings')}
            </Link>
          )}
          {activeSec !== 'skills' && (
            <header className="adm-section-head">
              <h2 className="adm-h">{L(activeMeta.zh, activeMeta.en)}</h2>
              <p className="muted small adm-desc">{L(activeMeta.descZh, activeMeta.descEn)}</p>
            </header>
          )}
          {renderBody()}
        </section>
      )}

      {showNewProj && <NewProjectModal onClose={() => setShowNewProj(false)} />}
      {slugTarget && <EditSlugModal project={slugTarget} onClose={() => setSlugTarget(null)} />}
      {showRecovery && <RecoveryModal onClose={() => setShowRecovery(false)} />}
      {showDeletePolicy && <DeletePolicyModal onClose={() => setShowDeletePolicy(false)} />}
      {showMgmtAudit && <ManagementAuditModal onClose={() => setShowMgmtAudit(false)} />}
      {showInviteModal && (
        <AdminInviteModal
          onClose={() => setShowInviteModal(false)}
          onCreated={out => {
            setShowInviteModal(false);
            setInviteLink(out);
          }}
        />
      )}
      {inviteLink && <InviteLinkModal initial={inviteLink} onClose={() => setInviteLink(null)} />}
    </div>
  );
}
