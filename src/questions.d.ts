// 給 React 版（web/）引用 questions.js 的型別
export interface Question {
  no: number;
  title: string;
  opts: { key: string; label: string }[];
  named: boolean;
}
export function parseQuestions(text: string): Question[];
export function normalizeOptions(text: string): string;
/** [需確認] 的選項沒有變成按鈕時的提醒 */
export function optionWarnings(text: string): string[];
