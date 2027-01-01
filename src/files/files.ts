// 上傳文件的檢查規則（需求 v1.1）：白名單、檔頭比對、Office 巨集檢查。

export const MAX_FILE_BYTES = 2 * 1024 * 1024; // 單檔 2 MB（檔案存資料庫）
export const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024; // 總容量 4 GB（檔案存資料庫；FILE_MAX_TOTAL_MB 可調）

// 副檔名 → MIME 與檢查方式
type FileType =
  | { mime: string; check: "pdf" | "png" | "jpg" | "text" }
  /** folder：這種 Office 檔裡一定要有的資料夾 */
  | { mime: string; check: "office"; folder: string };
export const ALLOWED: Partial<Record<string, FileType>> = {
  pdf: { mime: "application/pdf", check: "pdf" },
  png: { mime: "image/png", check: "png" },
  jpg: { mime: "image/jpeg", check: "jpg" },
  jpeg: { mime: "image/jpeg", check: "jpg" },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    check: "office",
    folder: "word/",
  },
  xlsx: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    check: "office",
    folder: "xl/",
  },
  pptx: {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    check: "office",
    folder: "ppt/",
  },
  txt: { mime: "text/plain; charset=utf-8", check: "text" },
  md: { mime: "text/markdown; charset=utf-8", check: "text" },
};
export const ALLOWED_LIST = "pdf、docx、xlsx、pptx、md、txt、png、jpg";

const startsWith = (bytes: Uint8Array, signature: number[]) =>
  signature.every((b, i) => bytes[i] === b);

// 讀 zip 中央目錄，回傳所有內部檔名；格式不對回傳 null
export function zipEntryNames(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const earliest = Math.max(0, bytes.length - 22 - 65535);
  let end = -1;
  for (let i = bytes.length - 22; i >= earliest; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const names: string[] = [];
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50)
      return null;
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    names.push(decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen)));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

export class FileRejected extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// 依副檔名檢查內容；不通過丟出 FileRejected
// maxBytes：訊息附件 2 MB（預設）；專案文件區 20 MB
export function inspectFile(
  name: string,
  bytes: Uint8Array,
  maxBytes = MAX_FILE_BYTES,
) {
  const ext = (name.match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  const rule = ALLOWED[ext];
  if (!rule)
    throw new FileRejected(
      415,
      "FILE_TYPE_NOT_ALLOWED",
      `不允許的檔案類型「.${ext || "（無副檔名）"}」，只接受：${ALLOWED_LIST}`,
    );
  if (!bytes.length)
    throw new FileRejected(400, "INVALID_REQUEST", "檔案是空的");
  if (bytes.length > maxBytes)
    throw new FileRejected(
      413,
      "FILE_TOO_LARGE",
      `檔案超過 ${maxBytes / 1048576} MB 上限（${(bytes.length / 1048576).toFixed(1)} MB）`,
    );

  const mismatch = () =>
    new FileRejected(
      415,
      "FILE_SIGNATURE_MISMATCH",
      `檔案內容與副檔名 .${ext} 不符（可能是改名偽裝的檔案）`,
    );
  switch (rule.check) {
    case "pdf":
      if (!startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) throw mismatch();
      break;
    case "png":
      if (!startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        throw mismatch();
      break;
    case "jpg":
      if (!startsWith(bytes, [0xff, 0xd8, 0xff])) throw mismatch();
      break;
    case "office": {
      if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) throw mismatch();
      const names = zipEntryNames(bytes);
      if (
        !names ||
        !names.includes("[Content_Types].xml") ||
        !names.some((name) => name.startsWith(rule.folder))
      )
        throw mismatch();
      if (names.some((name) => /vbaproject/i.test(name))) {
        throw new FileRejected(
          415,
          "OFFICE_MACRO_NOT_ALLOWED",
          "檔案含巨集（vbaProject），不允許上傳",
        );
      }
      break;
    }
    case "text": {
      // 純文字沒有檔頭可比對：只擋掉明顯的二進位內容；是否含客戶個資靠聲明與稽核把關
      if (bytes.includes(0)) throw mismatch();
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new FileRejected(
          415,
          "FILE_SIGNATURE_MISMATCH",
          `.${ext} 檔需為 UTF-8 純文字`,
        );
      }
      break;
    }
  }
  return { ext, mime: rule.mime };
}

// 檔名清理：去掉路徑與控制字元，限制長度
export function cleanFileName(raw: unknown) {
  const last = String(raw || "")
    .split(/[\\/]/)
    .pop() as string; // split 至少有一段
  // eslint-disable-next-line no-control-regex -- 就是要拿掉控制字元
  const base = last.replace(/[\u0000-\u001f\u007f"]/g, "").trim();
  if (!base) return "";
  const [, stem, ending] = base.match(
    /^(.*?)(\.[A-Za-z0-9]+)?$/,
  ) as RegExpMatchArray;
  return (stem.slice(0, 100) + (ending || "")).trim();
}

export function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1073741824) return `${(size / 1048576).toFixed(1)} MB`;
  return `${(size / 1073741824).toFixed(1)} GB`;
}
