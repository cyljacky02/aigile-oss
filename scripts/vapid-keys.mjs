// 產生推播通知用的一組金鑰。私鑰放祕密設定（環境變數或 .env），不要進 git
import { generateVapidKeys } from '../src/messages/web-push.ts';

const { publicKey, privateKey } = await generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
