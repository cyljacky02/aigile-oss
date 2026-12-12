/** 使用者在系統設定開了「減少動態」 */
export const prefersReducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 捲動用：開了減少動態就直接到位，不長距離滑動 */
export const scrollBehavior = (): ScrollBehavior => (prefersReducedMotion() ? 'auto' : 'smooth');
