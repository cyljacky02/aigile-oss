// 角色範例：建立 AI 時選取，自動預填六題設定（可再編輯）
import { DELIVERY_ROLES } from "./roles-delivery.ts";
import { PLANNING_ROLES } from "./roles-planning.ts";

/** 一種語言的內容 */
interface RoleText {
  /** 下拉選單顯示的字 */
  option: string;
  role: string;
  /** 1. AI 名稱的後半。中文是「<人類>的<suffix>」，英文是「<人類>-<suffix>」（名稱不能有空白） */
  suffix: string;
  /** 2. 主要職責 */
  duties: string;
  /** 3. 溝通風格 */
  style: string;
  /** 4. 可自主處理的事項 */
  autonomy: string;
  /** 5. 必須確認的事項 */
  mustConfirm: string;
  /** 6. 完成與交接條件 */
  handoff: string;
}
export interface RoleExample extends RoleText {
  key: string;
  /** false：不常駐，被叫醒才跑一輪 */
  resident?: boolean;
  /** 新增時預先勾選的專案 */
  projects?: string[];
  /** 英文介面用的。協定標籤、角色代號照原文 */
  en: RoleText;
}
export const ROLES: RoleExample[] = [...PLANNING_ROLES, ...DELIVERY_ROLES];

export const SETTING_FIELDS = [
  { key: "duties", label: "2. 主要職責（負責解決哪些問題、產出什麼成果）" },
  { key: "style", label: "3. 溝通風格（回答方式、詳細程度及證據要求）" },
  {
    key: "autonomy",
    label: "4. 可自主處理的事項（已授權後，不需逐次詢問的工作）",
  },
  {
    key: "mustConfirm",
    label: "5. 必須確認的事項（哪些決策或操作需要人類或其他角色確認）",
  },
  {
    key: "handoff",
    label: "6. 完成與交接條件（何時算完成、交給誰、遇到什麼情況需回報受阻）",
  },
];
