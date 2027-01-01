// 靜態檔的長快取：網址裡的內容變了就會換新，可以放心快取一年
export const LONG_CACHE = "public, max-age=31536000, immutable";
// React 版建置出來的檔（/assets/名稱-內容雜湊.js）：內容變了檔名就變，可以直接快取一年
export const isHashedAsset = (pathname: string) =>
  /^\/assets\/[^/]+-[\w-]{8}\.(js|css)$/.test(pathname);
