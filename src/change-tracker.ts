// 記憶體裡的快取和正在進行的寫入：交易提交之前，別的請求讀到的還是舊資料，
// 所以改的那個請求提交或回復之後，要再清一次；期間別人讀到的不能存進快取
import { afterSettled, currentTransaction } from "./request-transaction.js";

export function changeTracker(forget: () => void) {
  let changing: object | null = null;
  return {
    /** 這個請求會改這種資料 */
    mark() {
      const mine = currentTransaction();
      if (!mine || changing === mine) return;
      changing = mine;
      afterSettled(() => {
        if (changing === mine) changing = null;
        forget();
      });
    },
    /** 別的請求正在改，還沒提交 */
    byOther: () => !!changing && changing !== currentTransaction(),
  };
}
