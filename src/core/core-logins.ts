// 登入：帳密、登入碼、裝置、配對碼、公司帳號，和重要操作前再驗證一次
import { accountNotices } from "../login/account-notices.ts";
import type { siteBackup } from "../backup/backup.ts";
import { captcha } from "../login/captcha.ts";
import type { Access } from "./core-access.ts";
import type { Base } from "./core-base.ts";
import { credentials } from "../login/credentials.ts";
import { devices } from "../login/devices.ts";
import { companyDirectory, type Directory } from "../login/directory.ts";
import { localLogins } from "../login/local-logins.ts";
import { loginAttempts } from "../login/login-attempts.ts";
import { loginCodes } from "../login/login-codes.ts";
import { loginLimits } from "../login/login-limits.ts";
import { pairCodes } from "../login/pair-codes.ts";
import { readPersonName } from "../people/people-names.ts";
import { reauthentication } from "../login/reauth.ts";

/** 後面的模組才有的 */
interface Later {
  currentRestore: ReturnType<typeof siteBackup>["restoring"];
}

export function coreLogins(base: Base, access: Access, later: Later) {
  const { config, settings, transactions, live } = base;
  const { sessions, writes, names } = access;
  const shared = { ...base.tools, ...access.tools };
  const captchas = captcha(config);
  const attempts = loginAttempts(shared.orm);
  const notices = accountNotices(shared);
  const creds = credentials({ ...shared, attempts, notices });
  const device = devices({ ...shared, loginTtlMs: settings.loginTtlMs });
  const pairs = pairCodes(shared);
  const limits = loginLimits({
    maxFails: settings.maxLoginFails,
    captcha: captchas,
  });
  /** 正在還原備份的人；沒有在還原是 null */
  async function readRestorer() {
    const round = await later.currentRestore();
    return round && (round.by ?? "");
  }
  const logins = localLogins({
    ...shared,
    sessions,
    creds,
    attempts,
    adminIds: shared.adminOf.ids,
    readRestorer,
  });
  // 公司帳號和再次驗證互相要用，所以用函式晚一點拿
  const reauth = reauthentication({
    ...shared,
    creds,
    logins,
    directory: () => directory,
    limits,
  });
  const directory: Directory = companyDirectory({
    ...shared,
    source: config.directory,
    requireReauth: reauth.assertRecent,
    limits,
    writes,
    readName: readPersonName,
    newCode: names.newCode,
    dropPerson: (id) => live?.dropPerson(id),
    inTurn: transactions.background,
  });
  const codes = loginCodes({ ...shared, notices });
  return {
    captcha: captchas,
    creds,
    notices,
    devices: device,
    pairs,
    limits,
    readRestorer,
    logins,
    reauth,
    directory,
    requireReauth: reauth.assertRecent,
    /** 帳號通知、裝置、配對碼、換登入碼 */
    routes: [creds, notices, device, pairs, codes].map(({ routes }) => routes),
  };
}
export type Logins = ReturnType<typeof coreLogins>;
