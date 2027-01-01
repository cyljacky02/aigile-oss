// 給 packages/aigile-launcher 的 pack-runtime.mjs 用：它寫死這個路徑，改它就要發布新版的 aigile-cli。
// 下次發布時讓它直接讀 agent-scripts.ts，再刪掉這支
export * from './agent-scripts.ts';
