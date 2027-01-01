// 回報附的圖片：哪些檔案算、一次最多幾個、交了幾張
export const MAX_REPORT_DOCS = 4;

interface ReportDoc {
  docId?: string;
  ext?: string;
}
export const isReportImage = (doc: ReportDoc | null | undefined): boolean =>
  ["png", "jpg", "jpeg"].includes(doc?.ext ?? "");
/** 同一個檔案只算一張 */
export const countReportImages = (
  docs: (ReportDoc | null)[] | null | undefined,
): number =>
  new Set(
    (Array.isArray(docs) ? docs : []).flatMap((doc) =>
      doc?.docId && isReportImage(doc) ? doc.docId : [],
    ),
  ).size;
