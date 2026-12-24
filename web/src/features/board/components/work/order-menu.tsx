// 卡片上的「調整順序」選單：窄版、鍵盤不能拖，用這個上下移
import { type Card } from '../../../../shared/cards';
import { L } from '../../../../shared/i18n';
import { Menu, MenuItem } from '../../../../shared/ui/menu';
import { useWork } from '../../work/context';
import { filtersOn, placeFromStep, type CardStep } from '../../work/logic';
import { useBoardWrites } from '../../work/writes';

const STEPS: [CardStep, string, string][] = [
  ['top', '移到最上面', 'Move to top'],
  ['up', '上移', 'Move up'],
  ['down', '下移', 'Move down'],
];

export function OrderMenu({ card, siblings }: { card: Card; siblings: string[] }) {
  const { state } = useWork();
  const writes = useBoardWrites();
  const label = L(`調整 ${card.cardId} 的順序`, `Reorder ${card.cardId}`);
  return (
    // 選單畫在別處，但 React 事件仍會往上傳到卡片；擋下來才不會打開卡片
    <span className="ctile-order" onClick={e => e.stopPropagation()}>
      <Menu
        className="av-menu ctile-order-menu"
        label={label}
        trigger={
          <button type="button" className="ctile-order-btn" data-order-menu={card.cardId} aria-label={label}>
            ⋯
          </button>
        }
      >
        {STEPS.map(([step, zh, en]) => {
          const where = placeFromStep(siblings, card.cardId, step, filtersOn(state));
          return (
            <MenuItem
              key={step}
              asChild
              disabled={!where}
              onSelect={() => where && void writes.place(card.cardId, where)}
            >
              <button type="button" data-order={step} disabled={!where}>
                {L(zh, en)}
              </button>
            </MenuItem>
          );
        })}
      </Menu>
    </span>
  );
}
