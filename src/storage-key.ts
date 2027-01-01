/** 專案文件區的檔案位置：只允許英數、底線、斜線、連字號（由程式產生，不含使用者輸入） */
export function safeKey(key: string) {
  if (!/^[A-Za-z0-9_\-/]+$/.test(key) || key.includes(".."))
    throw new Error("bad storage key");
  return key;
}
