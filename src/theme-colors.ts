// 介面配色：只收固定的二十個顏色和圓角，不收任意 CSS；文字和底色不夠清楚的自動調整
/** 每個變數用在哪裡。文字色放在對應的底色上，底色不要拿來當文字 */
export const VAR_USAGE = {
  "--bg": "底色：頁面背景",
  "--surface": "底色：卡片、視窗、輸入框背景",
  "--surface-2": "底色：次一層區塊背景",
  "--border": "線條色：分隔線、框線",
  "--text": "文字色：一般文字，放在 --bg 與 --surface 上",
  "--muted": "文字色：次要說明文字，放在 --surface 上",
  "--primary":
    "底色：主要按鈕背景；也會直接當文字色用在連結、選中項（放在 --surface 上）",
  "--primary-text": "文字色：主要按鈕上的字，放在 --primary 上",
  "--human-bg": "底色：真人訊息泡泡背景",
  "--human-text": "文字色：真人訊息泡泡上的字，放在 --human-bg 上",
  "--human-border": "線條色：真人訊息泡泡框線",
  "--mention": "文字色：@提及、連結、強調字，放在 --surface 上",
  "--quote-bg": "底色：引用區塊背景",
  "--sb-bg": "底色：側欄背景",
  "--sb-card": "底色：側欄內卡片、選中項目的背景",
  "--sb-line": "線條色：側欄分隔線",
  "--sb-text": "文字色：側欄一般文字，放在 --sb-bg 上",
  "--sb-muted": "文字色：側欄次要文字，放在 --sb-bg 上",
  "--sb-active":
    "文字色（不是底色）：側欄選中項目的字與連結，放在 --sb-bg、--sb-card 上",
  "--sb-bar": "線條色：側欄選中項目左邊的色條",
};
export type ColorName = keyof typeof VAR_USAGE;
export type Colors = Record<ColorName, string>;
export const COLOR_VARS = Object.keys(VAR_USAGE) as ColorName[];

export const DEFAULT_LIGHT: Colors = {
  "--bg": "#f5f7fb",
  "--surface": "#ffffff",
  "--surface-2": "#f1f4f9",
  "--border": "#dde3ec",
  "--text": "#111827",
  "--muted": "#5b6475",
  "--primary": "#2563eb",
  "--primary-text": "#ffffff",
  "--human-bg": "#e0f2fe",
  "--human-text": "#0369a1",
  "--human-border": "#bae6fd",
  "--mention": "#1d4ed8",
  "--quote-bg": "#f1ead2",
  "--sb-bg": "#f1f4f9",
  "--sb-card": "#ffffff",
  "--sb-line": "#dde3ec",
  "--sb-text": "#111827",
  "--sb-muted": "#5b6475",
  "--sb-active": "#1d4ed8",
  "--sb-bar": "#dde3ec",
};
export const DEFAULT_DARK: Colors = {
  "--bg": "#0f1420",
  "--surface": "#171e2c",
  "--surface-2": "#1f2838",
  "--border": "#2c3647",
  "--text": "#e8ecf3",
  "--muted": "#9aa5b8",
  "--primary": "#4f86f7",
  "--primary-text": "#0b1020",
  "--human-bg": "#10304a",
  "--human-text": "#7dd3fc",
  "--human-border": "#1e4b6e",
  "--mention": "#93b4ff",
  "--quote-bg": "#2e2a1c",
  "--sb-bg": "#131926",
  "--sb-card": "#171e2c",
  "--sb-line": "#2c3647",
  "--sb-text": "#e8ecf3",
  "--sb-muted": "#9aa5b8",
  "--sb-active": "#93c5fd",
  "--sb-bar": "#2c3647",
};
const DEFAULT_RADIUS = 12;
const MIN_RADIUS = 6;
const MAX_RADIUS = 16;

// ---------- 讀輸入 ----------
export const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** #rgb、#rrggbb 換成小寫的 #rrggbb；其他是 null */
export function normalizeHex(value: unknown) {
  if (typeof value !== "string") return null;
  const hex = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(hex)) return hex;
  if (!/^#[0-9a-f]{3}$/.test(hex)) return null;
  return hex.replace(/[0-9a-f]/g, (digit) => digit + digit);
}
export function normalizeRadius(value: unknown) {
  const digits =
    typeof value === "string"
      ? /^(\d{1,2})(?:px)?$/i.exec(value.trim())?.[1]
      : undefined;
  const given = digits === undefined ? value : Number(digits);
  const radius =
    typeof given === "number" && Number.isFinite(given)
      ? Math.round(given)
      : DEFAULT_RADIUS;
  return `${Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, radius))}px`;
}
/** 只留二十個顏色；沒有、不對的用預設的 */
export function readColors(given: unknown, defaults: Colors) {
  const source = isObject(given) ? given : {};
  return Object.fromEntries(
    COLOR_VARS.map((name) => [
      name,
      normalizeHex(source[name]) ?? defaults[name],
    ]),
  ) as Colors;
}

// ---------- 對比 ----------
type Rgb = number[];
const toRgb = (hex: string): Rgb =>
  [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const toHex = (rgb: Rgb) =>
  `#${rgb.map((part) => Math.round(part).toString(16).padStart(2, "0")).join("")}`;
/** WCAG 的亮度公式 */
function luminance(hex: string) {
  const [red, green, blue] = toRgb(hex).map((part) => {
    const level = part / 255;
    return level <= 0.03928
      ? level / 12.92
      : Math.pow((level + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
export function contrastRatio(one: string, other: string) {
  const levels = [luminance(one), luminance(other)];
  return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
}
/** 跟每個底色的對比，取最差的 */
export const worstRatio = (text: string, backgrounds: string[]) =>
  Math.min(...backgrounds.map((each) => contrastRatio(text, each)));

export const MIN_RATIO = 4.5;
/** 要調的話多調一點，四捨五入後才不會剛好不夠 */
const TARGET_RATIO = 4.55;
const STEPS = 25;
/** 往白、深藍、黑調 */
const TARGETS: Rgb[] = [
  [255, 255, 255],
  [15, 23, 42],
  [0, 0, 0],
];
/** 夠清楚是 null；不夠就往改得最少的方向調 */
export function adjust(text: string, backgrounds: string[]) {
  if (worstRatio(text, backgrounds) >= MIN_RATIO) return null;
  const from = toRgb(text);
  for (let step = 1; step <= STEPS; step++)
    for (const target of TARGETS) {
      const color = toHex(
        from.map((part, i) => part + (target[i] - part) * (step / STEPS)),
      );
      const ratio = worstRatio(color, backgrounds);
      if (ratio >= TARGET_RATIO) return { color, ratio };
    }
  // 怎麼調都不夠：黑、白選比較清楚的
  const [white, black] = ["#ffffff", "#000000"].map((color) => ({
    color,
    ratio: worstRatio(color, backgrounds),
  }));
  const best = white.ratio >= black.ratio ? white : black;
  return best.color === text ? null : best;
}
