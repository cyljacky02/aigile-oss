import { useLayoutEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { setOpenManaged } from '../../shared/api/api';
import { keys } from '../../shared/api/keys';

/** 打開（或離開）有管理權但沒加入的專案：訊息與卡片整份重抓，讓清單包含（或拿掉）這個專案 */
export function useOpenManaged(project: string) {
  const qc = useQueryClient();
  useLayoutEffect(() => {
    if (!setOpenManaged(project)) return;
    void qc.resetQueries({ queryKey: keys.messages() });
    void qc.invalidateQueries({ queryKey: keys.cards() });
  }, [project, qc]);
}
