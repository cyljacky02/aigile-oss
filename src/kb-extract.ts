// 把上傳的文件抽成純文字並分段，給知識庫搜尋和 AI 分段讀。抽不到字的 PDF、圖片只有原檔，由 AI 讀原檔
import { readSlides, readWord, readWorkbook } from "./office-text.ts";

export const KB_TEXT_EXTS = ["md", "txt", "docx", "pptx", "xlsx", "pdf"];
/** 單檔最多抽幾個字，超過截斷 */
export const KB_MAX_CHARS_PER_DOC = 200_000;
const CHUNK_MIN = 1_000;
const CHUNK_MAX = 2_000;
const MAX_HEADING = 80;
const SENTENCE_ENDS = ["。", "！", "？", "\n", ". ", "! ", "? "];
/** PDF 壞掉、有密碼：當成抽不到字 */
const UNREADABLE_PDF = [
  "InvalidPDFException",
  "PasswordException",
  "UnknownErrorException",
  "FormatError",
];

/** 一個段落；level：標題第幾層，0 是內文 */
export interface Block {
  level: number;
  text: string;
}
export interface Chunk {
  section: string;
  content: string;
}
/** 抽不到字的原因，kb_status 用 */
interface Unread {
  originalReason: string;
  chunks?: never;
}
interface Extracted {
  chunks: Chunk[];
  chars: number;
  truncated: boolean;
  originalReason?: never;
}

// ---------- 分段 ----------
/** 太長的在句尾或換行切開，每塊不超過 max */
export function splitLong(text: string, max = CHUNK_MAX) {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const part = rest.slice(0, max);
    const end = Math.max(
      ...SENTENCE_ENDS.map((mark) => part.lastIndexOf(mark)),
    );
    const cut = end >= max / 2 ? end + 1 : max;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}
/** 幾條標題路徑共同的上層：只含 3.2 就寫到 3.2，含 3.1～3.4 就寫到第三章 */
function commonPath(paths: string[][]) {
  const [first, ...others] = paths;
  const differs = first.findIndex((heading, i) =>
    others.some((path) => path[i] !== heading),
  );
  return first
    .slice(0, differs < 0 ? undefined : differs)
    .filter(Boolean)
    .join(" > ");
}
/** 第 1、2 層標題一定換段；更小的標題在這段夠長時才換。只有標題、還沒內文的不單獨成段 */
function chunkBlocks(blocks: Block[]) {
  const chunks: Chunk[] = [];
  const path: string[] = [];
  let text = "";
  let start: string[] = []; // 這段開頭的標題路徑
  let covered: string[][] = []; // 每一塊內文的標題路徑
  function flush() {
    if (text)
      chunks.push({
        section: commonPath(covered.length ? covered : [start]),
        content: text.trim(),
      });
    text = "";
    covered = [];
  }
  for (const { level, text: block } of blocks) {
    if (level) {
      if (covered.length && (level <= 2 || text.length >= CHUNK_MIN)) flush();
      path.length = Math.min(path.length, level - 1);
      while (path.length < level - 1) path.push("");
      path.push(block.slice(0, MAX_HEADING));
      if (!covered.length) start = [...path];
    }
    for (const piece of splitLong(block)) {
      if (text && text.length + piece.length + 1 > CHUNK_MAX) flush();
      if (!text) start = [...path];
      text += (text ? "\n" : "") + piece;
      if (!level) covered.push([...path]);
    }
  }
  flush();
  return chunks;
}
/** 同一頁、同一張工作表的每一行 */
function chunkLines(section: string, lines: string[]) {
  const chunks: Chunk[] = [];
  let text = "";
  for (const line of lines.flatMap((item) => splitLong(item))) {
    if (text && text.length + line.length + 1 > CHUNK_MAX) {
      chunks.push({ section, content: text });
      text = "";
    }
    text += (text ? "\n" : "") + line;
  }
  if (text) chunks.push({ section, content: text });
  return chunks;
}
/** 空行分段落；Markdown 另外認 # 標題 */
function textBlocks(text: string, isMarkdown: boolean) {
  const blocks: Block[] = [];
  let lines: string[] = [];
  function end() {
    const paragraph = lines.join("\n").trim();
    if (paragraph) blocks.push({ level: 0, text: paragraph });
    lines = [];
  }
  for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
    const heading = isMarkdown ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading) {
      end();
      blocks.push({ level: heading[1].length, text: heading[2].trim() });
    } else if (line.trim()) lines.push(line.trimEnd());
    else end();
  }
  end();
  return blocks;
}

// ---------- PDF ----------
const isError = (error: unknown): error is Error & { code?: string } =>
  error instanceof Error;
/** unpdf 是選裝的；沒裝是 null */
async function loadPdfReader() {
  try {
    return await import("unpdf");
  } catch (error) {
    if (
      isError(error) &&
      error.code === "ERR_MODULE_NOT_FOUND" &&
      error.message.includes("package 'unpdf'")
    )
      return null;
    throw error;
  }
}
/** 一頁一頁讀到夠長為止；讀不了是空的 */
async function pdfChunks(
  { getDocumentProxy }: NonNullable<Awaited<ReturnType<typeof loadPdfReader>>>,
  bytes: Uint8Array,
  maxChars: number,
) {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), {
      useSystemFonts: false,
    });
    const chunks: Chunk[] = [];
    let chars = 0;
    for (
      let number = 1;
      number <= pdf.numPages && chars <= maxChars;
      number++
    ) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      const text = items
        .map((item) =>
          "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "",
        )
        .join("");
      const found = chunkLines(`第 ${number} 頁`, text.split("\n"));
      chunks.push(...found);
      chars += found.reduce((sum, { content }) => sum + content.length, 0);
      page.cleanup();
    }
    return chunks;
  } catch (error) {
    if (isError(error) && UNREADABLE_PDF.includes(error.name)) return [];
    throw error;
  } finally {
    await pdf?.loadingTask.destroy();
  }
}

/** 抽字並分段；不支援的格式、抽不到字的 PDF 是 null（只有原檔） */
export async function extractChunks(
  ext: string,
  bytes: Uint8Array,
  maxChars = KB_MAX_CHARS_PER_DOC,
): Promise<Extracted | Unread | null> {
  let all: Chunk[];
  switch (ext) {
    case "pdf": {
      const reader = await loadPdfReader();
      if (!reader) return { originalReason: "pdf_package_missing" };
      all = await pdfChunks(reader, bytes, maxChars);
      if (!all.length) return null;
      break;
    }
    case "md":
    case "txt":
      all = chunkBlocks(
        textBlocks(new TextDecoder().decode(bytes), ext === "md"),
      );
      break;
    case "docx":
      all = chunkBlocks(await readWord(bytes));
      break;
    case "pptx":
    case "xlsx": {
      const read = ext === "pptx" ? readSlides : readWorkbook;
      all = (await read(bytes)).flatMap(({ name, lines }) =>
        chunkLines(name, lines),
      );
      break;
    }
    default:
      return null;
  }
  const chunks: Chunk[] = [];
  let left = maxChars;
  for (const chunk of all) {
    if (chunk.content.length > left) {
      if (left > 0)
        chunks.push({ ...chunk, content: chunk.content.slice(0, left) });
      return { chunks, chars: maxChars, truncated: true };
    }
    chunks.push(chunk);
    left -= chunk.content.length;
  }
  return { chunks, chars: maxChars - left, truncated: false };
}
