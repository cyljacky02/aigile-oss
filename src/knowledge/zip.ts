// 讀 zip 裡的檔案（Office 檔就是 zip）。只用內建的解壓縮，不裝套件

/** 檔案壞掉或不是 Office 檔 */
export class ZipError extends Error {}

const MAX_BYTES = 64 * 1024 * 1024; // 單一檔案解壓上限，擋 zip 炸彈
const END = 0x06054b50; // 目錄結尾
const END_SIZE = 22;
const ENTRY = 0x02014b50; // 目錄裡的一筆
const ENTRY_SIZE = 46;
const FILE = 0x04034b50; // 檔案內容開頭
const FILE_SIZE = 30;
const STORED = 0;
const DEFLATED = 8;

interface Entry {
  method: number;
  size: number;
  offset: number;
}

function readDirectory(bytes: Uint8Array, view: DataView) {
  const first = Math.max(0, bytes.length - END_SIZE - 0xffff); // 結尾後面最多有 64 KB 註解
  let end = bytes.length - END_SIZE;
  while (end >= first && view.getUint32(end, true) !== END) end--;
  if (end < first) throw new ZipError("不是有效的 Office 檔（zip 結構錯誤）");
  const entries = new Map<string, Entry>();
  let at = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    if (at + ENTRY_SIZE > bytes.length || view.getUint32(at, true) !== ENTRY)
      throw new ZipError("不是有效的 Office 檔（zip 目錄錯誤）");
    const nameEnd = at + ENTRY_SIZE + view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(
      bytes.subarray(at + ENTRY_SIZE, nameEnd),
    );
    entries.set(name, {
      method: view.getUint16(at + 10, true),
      size: view.getUint32(at + 20, true),
      offset: view.getUint32(at + 42, true),
    });
    at =
      nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return entries;
}
async function inflate(data: Uint8Array) {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  // 壞掉的內容從讀的那一邊丟錯，這裡不用再丟一次
  writer.write(new Uint8Array(data)).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ZipError("檔案解壓後太大");
    }
    parts.push(value);
  }
  return new Blob(parts).arrayBuffer();
}

export function openZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = readDirectory(bytes, view);
  /** 讀成文字；沒有這個檔是 null */
  async function read(name: string) {
    const entry = entries.get(name);
    if (!entry) return null;
    const { offset, size, method } = entry;
    if (
      offset + FILE_SIZE > bytes.length ||
      view.getUint32(offset, true) !== FILE
    )
      throw new ZipError("不是有效的 Office 檔（zip 內容錯誤）");
    const start =
      offset +
      FILE_SIZE +
      view.getUint16(offset + 26, true) +
      view.getUint16(offset + 28, true);
    const data = bytes.subarray(start, start + size);
    if (method !== STORED && method !== DEFLATED)
      throw new ZipError(`不支援的壓縮方式（${method}）`);
    return new TextDecoder().decode(
      method === STORED ? data : await inflate(data),
    );
  }
  return { names: [...entries.keys()], read };
}
