/** 瀏覽器支援 field-sizing: content 時，文字欄的高度交給 CSS 長；不支援才用程式量 */
export const hasFieldSizing = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');
