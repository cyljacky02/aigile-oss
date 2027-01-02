// 頂欄與手機上方列的「私訊」入口（舊版 [data-dm-toggle]）
import type { Me } from '../../../shared/api/types';
import { t } from '../../../shared/i18n';
import { toast } from '../../../shared/ui/toast';
import { closeDmPanel, openDmPanel, useDmState } from '../dm-store';
import { dmWhyNot, useDmEntry } from '../use-dm-entry';

function BubbleIcon() {
  return (
    <svg
      className="dm-ico"
      width="18"
      height="18"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 5a2 2 0 012-2h10a2 2 0 012 2v7a2 2 0 01-2 2H8l-4 3v-3a2 2 0 01-1-1.7V5z" />
      <circle cx="7" cy="8.5" r=".9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8.5" r=".9" fill="currentColor" stroke="none" />
      <circle cx="13" cy="8.5" r=".9" fill="currentColor" stroke="none" />
    </svg>
  );
}

interface Props {
  me: Me;
  view: string;
  /** view 是用載入好的專案清單算的。還沒載入時 view 一律是總覽，不能拿來判斷這裡能不能私訊 */
  viewKnown: boolean;
  mobile?: boolean;
}
export function DmButton({ me, view, viewKnown, mobile }: Props) {
  const dm = useDmEntry(me, view);
  const { open, aiId } = useDmState();
  // 手機上方列的私訊每頁都在（人類）；這裡不能私訊就淡色，點了說明原因
  // 資料還沒到不先畫：否則窄版那顆會比桌面那顆早出現，而且先顯示成不能用
  if (!viewKnown || !dm.ready || (mobile ? !dm.human : !dm.entry)) return null;
  const className = mobile ? `top-btn dm-top-btn${dm.entry ? '' : ' off'}` : 'dm-btn';
  return (
    <button
      type="button"
      className={className}
      data-dm-toggle
      aria-controls="dm-panel"
      aria-expanded={open}
      aria-label={dm.total ? t(`私訊，${dm.total} 則未讀`) : t('私訊')}
      onClick={() => {
        if (open) return closeDmPanel();
        if (!dm.entry) return toast(t(dmWhyNot(dm)));
        openDmPanel(aiId);
      }}
    >
      {mobile ? (
        <span className="dm-ico" aria-hidden="true">
          💬
        </span>
      ) : (
        <BubbleIcon />
      )}
      <span className="dm-btn-t" aria-hidden="true">
        {t('私訊')}
      </span>
      {!!dm.total && <span className="badge">{dm.total > 99 ? '99+' : dm.total}</span>}
    </button>
  );
}
