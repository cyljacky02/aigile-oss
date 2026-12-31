// 檢查一套配色：文字夠不夠清楚（不夠就調）、AI 交回的格式對不對、存起來的還能不能用
import {
  adjust,
  COLOR_VARS,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  isObject,
  MIN_RATIO,
  normalizeHex,
  normalizeRadius,
  readColors,
  worstRatio,
  type ColorName,
  type Colors,
} from "./theme-colors.ts";

export const MAX_NAME = 8;
export const MAX_DESCRIPTION = 40;
export const MAX_STYLES = 3;
const MAX_LISTED = 6;

/** AI 或畫面給的，還沒檢查 */
export interface Draft {
  name?: unknown;
  description?: unknown;
  light?: unknown;
  dark?: unknown;
  radius?: unknown;
}
/** 存起來的自訂風格 */
export interface CustomStyle {
  id: string;
  name: string;
  description: string;
  light: Colors;
  dark: Colors;
  radius: string;
}
interface Adjustment {
  mode: string;
  slot: string;
  key: ColorName;
  label: string;
  from: string;
  to: string;
  ratio: number;
}

const MODES = { light: "淺色", dark: "深色" };
/**
 * 每一種文字和它的底色，照這個順序調。
 * 主色會直接當文字用，所以先調主色，再看按鈕上的字
 */
const PAIRS: {
  slot: string;
  label: string;
  text: ColorName;
  on: ColorName[];
}[] = [
  {
    slot: "text",
    label: "一般文字",
    text: "--text",
    on: ["--bg", "--surface"],
  },
  { slot: "muted", label: "次要文字", text: "--muted", on: ["--surface"] },
  { slot: "sbText", label: "側欄文字", text: "--sb-text", on: ["--sb-bg"] },
  {
    slot: "sbActive",
    label: "側欄選中字",
    text: "--sb-active",
    on: ["--sb-bg", "--sb-card"],
  },
  {
    slot: "primaryOnSurface",
    label: "主色（當文字用）",
    text: "--primary",
    on: ["--surface"],
  },
  {
    slot: "primary",
    label: "按鈕文字",
    text: "--primary-text",
    on: ["--primary"],
  },
  {
    slot: "mention",
    label: "連結／強調字",
    text: "--mention",
    on: ["--surface"],
  },
];
const rounded = (ratio: number) => Number(ratio.toFixed(2));

export function checkAndAdjustTheme({ light, dark, radius }: Draft) {
  const themes = {
    light: readColors(light, DEFAULT_LIGHT),
    dark: readColors(dark, DEFAULT_DARK),
  };
  const adjustedDetails: Adjustment[] = [];
  for (const mode of ["light", "dark"] as const) {
    const colors = themes[mode];
    for (const { slot, label, text, on } of PAIRS) {
      const from = colors[text];
      const better = adjust(
        from,
        on.map((name) => colors[name]),
      );
      if (!better) continue;
      colors[text] = better.color;
      adjustedDetails.push({
        mode,
        slot,
        key: text,
        label: MODES[mode] + label,
        from,
        to: better.color,
        ratio: rounded(better.ratio),
      });
    }
  }
  const contrast = Object.fromEntries(
    PAIRS.map(({ slot, text, on }) => {
      const ratios = [themes.light, themes.dark].map((colors) =>
        worstRatio(
          colors[text],
          on.map((name) => colors[name]),
        ),
      );
      return [slot, rounded(Math.min(...ratios))];
    }),
  );
  return {
    ...themes,
    radius: normalizeRadius(radius),
    contrast,
    adjusted: adjustedDetails.length > 0,
    adjustedDetails,
    passed: Object.values(contrast).every((ratio) => ratio >= MIN_RATIO),
  };
}

/** AI 交回的要二十個顏色都有，不能用預設的補 */
export function validateStrictTheme(given: Draft) {
  const missing: string[] = [];
  const invalid: string[] = [];
  const list = (names: string[]) => {
    const more = names.length > MAX_LISTED ? ` 等 ${names.length} 項` : "";
    return names.slice(0, MAX_LISTED).join("、") + more;
  };
  for (const mode of ["light", "dark"] as const) {
    const label = MODES[mode];
    const colors = given[mode];
    if (!isObject(colors)) {
      missing.push(`${label}（缺少整組 ${mode} 物件）`);
      continue;
    }
    const isEmpty = (name: ColorName) => (colors[name] ?? "") === "";
    const absent = COLOR_VARS.filter(isEmpty);
    const wrong = COLOR_VARS.filter(
      (name) => !isEmpty(name) && !normalizeHex(colors[name]),
    );
    if (absent.length) missing.push(`${label}缺少 ${list(absent)}`);
    if (wrong.length) invalid.push(`${label}格式錯誤 ${list(wrong)}`);
  }
  return { missing, invalid, summary: [...missing, ...invalid].join("；") };
}

/** 去掉頭尾空白，太長就截斷；不是文字當成沒有 */
export const readText = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

/** 壞掉的略過，顏色不對的用預設補 */
export function sanitizeStoredCustomStyles(saved: unknown): CustomStyle[] {
  if (!Array.isArray(saved)) return [];
  const styles = saved.flatMap((item: (Draft & { id?: unknown }) | null) => {
    const id = item?.id;
    const name = readText(item?.name, MAX_NAME);
    if (!item || typeof id !== "string" || !name) return [];
    if (!/^custom:[a-zA-Z0-9_-]{4,24}$/.test(id)) return [];
    const { light, dark, radius } = checkAndAdjustTheme(item);
    const description = readText(item.description, MAX_DESCRIPTION);
    return [{ id, name, description, light, dark, radius }];
  });
  return styles.slice(0, MAX_STYLES);
}
