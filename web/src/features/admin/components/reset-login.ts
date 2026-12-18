// 重設一個人的登入（帳號與救援、成員兩頁共用）
import { api } from '../../../shared/api/api';
import { L } from '../../../shared/i18n';
import { confirmDialog } from '../../../shared/ui/confirm';
import { toast } from '../../../shared/ui/toast';
import type { AdminParticipant } from '../types';
import type { InviteOut } from './invite-modals';

/** 回傳一次性邀請連結；取消或失敗回 null */
export async function resetLogin(p: AdminParticipant): Promise<InviteOut | null> {
  try {
    // 舊成員頁的 /participants 沒有帳號復原權限，確認前先查目前工作區名冊。
    const allowed =
      p.canResetLogin ??
      (await api<{ members: AdminParticipant[] }>('/api/roster')).members.find(
        member => member.participantId === p.participantId,
      )?.canResetLogin;
    if (!allowed) {
      toast(
        L(
          '請聯絡平台管理員協助重設登入。公司帳號請洽公司資訊人員。',
          'Contact a platform admin for recovery, or your IT team for company accounts.',
        ),
      );
      return null;
    }
  } catch (err) {
    toast((err as Error).message);
    return null;
  }
  const ok = await confirmDialog({
    title: L(`重設 ${p.name} 的登入？`, `Reset sign-in for ${p.name}?`),
    confirmText: L('重設登入', 'Reset sign-in'),
    danger: true,
    message: L(
      `這會影響 ${p.name} 的所有工作區，登出所有裝置、作廢舊登入碼和配對碼、清除帳號密碼，並產生一次性登入連結。`,
      `This affects all workspaces for ${p.name}. It signs out all devices, invalidates login and pairing codes, clears the username and password, and creates a one-time sign-in link.`,
    ),
  });
  if (!ok) return null;
  try {
    return await api<InviteOut>(`/api/participants/${encodeURIComponent(p.participantId)}/reset-login`, {
      method: 'POST',
    });
  } catch (err) {
    toast((err as Error).message);
    return null;
  }
}
