import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';
import { toast } from '../../shared/ui/toast';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Me, Project } from '../../shared/api/types';
import { formatDateTime, L } from '../../shared/i18n';
import { useTodo } from '../../shared/todo';
import { Modal } from '../../shared/ui/modal';
import { routePath } from './logic';
import type { ShellRoute } from './use-route';

export function ActivityControls({
  me,
  route,
  projects,
}: {
  me: Me;
  route: ShellRoute;
  projects: Project[];
}) {
  const { input } = useTodo(me);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const scopedTeam = useQuery({
    queryKey: [...keys.team(), route.view],
    queryFn: () =>
      api<NonNullable<typeof input.team>>('/api/team-status?project=' + encodeURIComponent(route.view)),
    enabled: route.view !== 'hub' && route.view !== 'cross',
  });
  const late =
    (route.view === 'hub' || route.view === 'cross' ? input.team : scopedTeam.data)?.unanswered ?? [];

  const groups = new Map<string, typeof late>();
  for (const item of late) {
    const entries = groups.get(item.participantId) ?? [];
    entries.push(item);
    groups.set(item.participantId, entries);
  }
  async function openMessage(id: string) {
    try {
      const message = await api<{ project?: string }>(`/api/messages/${encodeURIComponent(id)}`);
      const view = message.project || 'cross';
      void navigate(routePath({ view, page: 'messages' }, projects) + '#msg-' + encodeURIComponent(id));
      setOpen(false);
    } catch (error) {
      toast((error as Error).message);
    }
  }
  // 沒有東西時整個不畫：空的區塊在頂列也算一格，會多出一個間距
  if (!late.length && !open) return null;
  return (
    <div className="row shell-activity">
      {!!late.length && (
        <button className="btn small" type="button" onClick={() => setOpen(true)}>
          {L(`尚未回應 ${late.length} 則`, `${late.length} unanswered assignments`)}
        </button>
      )}
      {open && (
        <Modal title={L('尚未回應的指派', 'Unanswered assignments')} onClose={() => setOpen(false)}>
          {[...groups].map(([id, entries]) => (
            <details key={id} className="note-card red unans">
              <summary>
                <b>{entries[0]?.name}</b> {L(`${entries.length} 則`, `${entries.length} assignments`)}
              </summary>
              <ul className="unans-list">
                {entries.map(item => (
                  <li key={item.messageId}>
                    <span>{formatDateTime(item.since)}</span>{' '}
                    <button type="button" className="link" onClick={() => void openMessage(item.messageId)}>
                      {L('查看訊息', 'View message')}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </Modal>
      )}
    </div>
  );
}
