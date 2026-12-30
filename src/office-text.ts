// Office 檔的文字：Word 的段落、PowerPoint 的投影片、Excel 的工作表。用正規式讀 XML，不裝套件
import type { Block } from "./kb-extract.ts";
import { openZip, ZipError } from "./zip.ts";

/** 一張投影片或工作表：名稱和裡面的每一行 */
interface Sheet {
  name: string;
  lines: string[];
}

// ---------- XML ----------
const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};
function character(code: number) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}
const unescape = (text: string) =>
  text.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi,
    (all, hex?: string, decimal?: string, name?: string) => {
      if (hex) return character(Number.parseInt(hex, 16));
      if (decimal) return character(Number.parseInt(decimal, 10));
      return ENTITIES[name ?? ""] ?? all;
    },
  );
const attribute = (attributes: string, name: string) =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1] ?? null;
const oneSpace = (text: string) => text.replace(/\s+/g, " ").trim();
const tidy = (text: string) =>
  text
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
/** 關聯檔：代號 → 檔案 */
const relations = (xml: string | null) =>
  new Map(
    [...(xml ?? "").matchAll(/<Relationship\b([^>]*?)\/?>/g)].map(
      ([, attributes]) => [
        attribute(attributes, "Id"),
        attribute(attributes, "Target") ?? "",
      ],
    ),
  );
function resolvePath(from: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

// ---------- Word ----------
/** 樣式 → 標題層級：看樣式名稱（heading 2、標題 2、Title），或樣式裡的大綱層級 */
function headingStyles(xml: string | null) {
  const levels = new Map<string | null, number>();
  for (const [, attributes, body] of (xml ?? "").matchAll(
    /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g,
  )) {
    const id = attribute(attributes, "w:styleId");
    if (!id) continue;
    const name = (/<w:name\b[^>]*w:val="([^"]*)"/.exec(body)?.[1] ?? "").trim();
    const heading = /^(?:heading|標題)\s*(\d)$/i.exec(name)?.[1];
    const outline = /<w:outlineLvl\b[^>]*w:val="(\d)"/.exec(body)?.[1];
    let level = 0;
    if (heading) level = Number(heading);
    else if (/^title$/i.test(name)) level = 1;
    else if (outline) level = Number(outline) + 1;
    if (level >= 1 && level <= 6) levels.set(id, level);
  }
  return levels;
}
/** 段落（標題帶層級）；表格每列一行，欄之間用 Tab */
function wordBlocks(xml: string, styles: Map<string | null, number>) {
  const blocks: Block[] = [];
  let paragraph: Block | null = null;
  let isText = false;
  let settings = 0; // 在段落設定裡：那裡的 tab 是定位點，不是文字
  let row: string[] | null = null;
  let cell: string | null = null;
  function endParagraph() {
    if (!paragraph) return;
    const text = tidy(paragraph.text);
    if (row && cell !== null) cell += (cell ? " " : "") + text;
    else if (text) blocks.push({ level: paragraph.level, text });
    paragraph = null;
  }
  function endRow() {
    if (!row) return;
    while (row.length && !row.at(-1)) row.pop();
    if (row.length) blocks.push({ level: 0, text: row.join("\t") });
    row = null;
  }
  for (const [, slash, tag, attributes, empty, text] of xml.matchAll(
    /<(\/?)(w:p|w:pPr|w:tbl|w:tr|w:tc|w:t|w:tab|w:br|w:cr|w:pStyle|w:outlineLvl)\b([^>]*?)(\/?)>|([^<]+)/g,
  )) {
    const isEnd = !!slash;
    const isStart = !slash && !empty;
    // TypeScript 看不出上面的函式會改 paragraph
    const current = paragraph as Block | null;
    if (text !== undefined) {
      if (isText && current) current.text += unescape(text);
      continue;
    }
    switch (tag) {
      case "w:p":
        if (isStart) paragraph = { level: 0, text: "" };
        else if (isEnd) endParagraph();
        break;
      case "w:pPr":
        if (isEnd) settings = Math.max(0, settings - 1);
        else if (isStart) settings++;
        break;
      case "w:t":
        isText = isStart;
        break;
      case "w:tab":
        if (!settings && current && !isEnd) current.text += "\t";
        break;
      case "w:br":
      case "w:cr":
        if (current && !isEnd) current.text += " ";
        break;
      case "w:pStyle":
        if (current)
          current.level =
            styles.get(attribute(attributes, "w:val")) ?? current.level;
        break;
      case "w:outlineLvl": {
        const level = Number(attribute(attributes, "w:val"));
        if (current && level >= 0 && level < 6) current.level = level + 1;
        break;
      }
      case "w:tr":
        if (isEnd) endRow();
        else row = [];
        break;
      case "w:tc":
        if (!isEnd) cell = "";
        else if (row && cell !== null) {
          (row as string[]).push(oneSpace(cell));
          cell = null;
        }
        break;
    }
  }
  return blocks;
}
export async function readWord(bytes: Uint8Array) {
  const zip = openZip(bytes);
  const xml = await zip.read("word/document.xml");
  if (xml === null) throw new ZipError("找不到 word/document.xml");
  return wordBlocks(xml, headingStyles(await zip.read("word/styles.xml")));
}

// ---------- PowerPoint ----------
/** 投影片或備註的文字，一段一行；頁碼這種自動欄位不算 */
function slideLines(xml: string | null) {
  const lines: string[] = [];
  let line: string | null = null;
  let isText = false;
  let fields = 0;
  for (const [, slash, tag, empty, text] of (xml ?? "").matchAll(
    /<(\/?)(a:p|a:t|a:br|a:fld)\b[^>]*?(\/?)>|([^<]+)/g,
  )) {
    const isEnd = !!slash;
    const isStart = !slash && !empty;
    if (text !== undefined) {
      if (isText && !fields && line !== null) line += unescape(text);
      continue;
    }
    switch (tag) {
      case "a:p":
        if (isStart) line = "";
        else if (isEnd && line !== null) {
          lines.push(tidy(line));
          line = null;
        }
        break;
      case "a:t":
        isText = isStart;
        break;
      case "a:br":
        if (line !== null && !isEnd) line += " ";
        break;
      case "a:fld":
        if (isEnd) fields = Math.max(0, fields - 1);
        else if (isStart) fields++;
        break;
    }
  }
  return lines.filter(Boolean);
}
export async function readSlides(bytes: Uint8Array) {
  const zip = openZip(bytes);
  const slides = zip.names
    .flatMap((path) => {
      const number = /^ppt\/slides\/slide(\d+)\.xml$/.exec(path)?.[1];
      return number ? [{ path, number: Number(number) }] : [];
    })
    .sort((a, b) => a.number - b.number);
  const sheets: Sheet[] = [];
  for (const [i, { path }] of slides.entries()) {
    const lines = slideLines(await zip.read(path));
    const related = relations(
      await zip.read(
        path.replace(/slides\/(slide\d+\.xml)$/, "slides/_rels/$1.rels"),
      ),
    );
    const notesPath = [...related.values()].find((target) =>
      /notesSlide\d+\.xml$/.test(target),
    );
    const notes = notesPath
      ? slideLines(await zip.read(resolvePath(path, notesPath)))
      : [];
    if (notes.length) lines.push(`（講者備註）${notes.join("\n")}`);
    sheets.push({ name: `投影片第 ${i + 1} 頁`, lines });
  }
  return sheets;
}

// ---------- Excel ----------
/** 儲存格的文字；注音標示不算 */
const cellText = (xml: string) =>
  [
    ...xml
      .replace(/<rPh\b[\s\S]*?<\/rPh>/g, "")
      .matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g),
  ]
    .map(([, text]) => unescape(text))
    .join("");
/** B7 → 1（從 0 開始）；沒寫位置是 -1 */
function columnOf(position: string | null) {
  let column = 0;
  for (const letter of /^[A-Z]+/.exec(position ?? "")?.[0] ?? "")
    column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}
function cellValue(type: string | null, body: string, shared: string[]) {
  const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1];
  if (type === "s") return shared[Number(value)] ?? "";
  if (type === "inlineStr") return cellText(body);
  if (type === "b") return value === "1" ? "TRUE" : "FALSE";
  return unescape(value ?? "");
}
/** 一列一行，欄之間用 Tab；空的儲存格留著位置 */
function rowLine(xml: string, shared: string[]) {
  const cells: string[] = [];
  for (const [, attributes, body = ""] of xml.matchAll(
    /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
  )) {
    const column = columnOf(attribute(attributes, "r"));
    const value = cellValue(attribute(attributes, "t"), body, shared);
    cells[column >= 0 ? column : cells.length] = oneSpace(value);
  }
  return Array.from(cells, (cell) => cell ?? "")
    .join("\t")
    .replace(/\t+$/, "");
}
export async function readWorkbook(bytes: Uint8Array) {
  const zip = openZip(bytes);
  const shared = [
    ...((await zip.read("xl/sharedStrings.xml")) ?? "").matchAll(
      /<si\b[^>]*>([\s\S]*?)<\/si>/g,
    ),
  ].map(([, text]) => cellText(text));
  const related = relations(await zip.read("xl/_rels/workbook.xml.rels"));
  const workbook = (await zip.read("xl/workbook.xml")) ?? "";
  const sheets: Sheet[] = [];
  for (const [, attributes] of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const target = related.get(attribute(attributes, "r:id"));
    const xml = target
      ? await zip.read(resolvePath("xl/workbook.xml", target))
      : null;
    const rows = (xml ?? "").matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g);
    sheets.push({
      name: `工作表：${unescape(attribute(attributes, "name") ?? "")}`,
      lines: [...rows]
        .map(([, row]) => rowLine(row, shared))
        .filter((line) => line.trim()),
    });
  }
  return sheets;
}
