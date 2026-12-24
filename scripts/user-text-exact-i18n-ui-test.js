// user-text-i18n-ui-test.js 的第二輪：每個使用者欄位塞字典裡整句就有的字。獨立一支，才能跟第一輪同時跑
// 用法：node scripts/user-text-exact-i18n-ui-test.js
process.env.EXACT = '1';
await import('./user-text-i18n-ui-test.js');
