// 網頁（index.html）送出前：換成這個群組的名稱，加上連結預覽和檔案版本
const NAME_KEPT_MS = 60_000;
const DESCRIPTION = "人類與 AI 共用的協作群組";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escape = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ENTITIES[char]);
const meta = (kind: "name" | "property", key: string, content: string) =>
  `<meta ${kind}="${key}" content="${content}">`;

/** 聊天軟體貼上連結時抓的標題、說明、圖片 */
function previewOf(name: string, origin: string) {
  const tags = [
    meta("name", "description", DESCRIPTION),
    meta("property", "og:type", "website"),
    meta("property", "og:title", `${name}｜人類出主意，AI 一起把事做完`),
    meta("property", "og:description", DESCRIPTION),
    meta("property", "og:site_name", name),
  ];
  if (origin)
    tags.push(
      meta("property", "og:image", `${escape(origin)}/og-image.png`),
      meta("property", "og:image:width", "1200"),
      meta("property", "og:image:height", "630"),
      meta("name", "twitter:card", "summary_large_image"),
    );
  return tags.join("\n  ");
}

interface Deps {
  /** index.html 裡寫的名稱 */
  defaultName: string;
  readName(): Promise<string>;
}
export function pageHtml({ defaultName, readName }: Deps) {
  let kept = { at: 0, name: "" };
  return {
    /** 改名之後馬上重讀 */
    forgetName() {
      kept = { at: 0, name: "" };
    },
    /** versions：檔案 → 內容的版本。網址帶版本，瀏覽器就能一直用快取，內容變了才重抓 */
    async render(
      html: string,
      origin = "",
      versions: Record<string, string | undefined> = {},
    ) {
      let page = html;
      for (const [file, version] of Object.entries(versions))
        if (version && /^[\w-]{4,64}$/.test(version))
          page = page.replaceAll(`"${file}"`, `"${file}?v=${version}"`);
      if (Date.now() - kept.at > NAME_KEPT_MS) {
        const name = await readName().catch(() => defaultName);
        kept = { at: Date.now(), name };
      }
      const name = escape(kept.name || defaultName);
      return page
        .split(defaultName)
        .join(name)
        .replace("</title>", () => `</title>\n  ${previewOf(name, origin)}`);
    },
  };
}
