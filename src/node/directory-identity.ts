// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 目錄的一筆使用者 → 這裡用的身分：objectGUID、顯示名稱、登入名稱、是否啟用
import type { Entry } from "ldapts";
import type { Identity } from "../login/directory.ts";
import { NonRetryableDirectoryError } from "./directory-errors.ts";

export const GUID =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const BASE_ATTRIBUTES = [
  "objectGUID",
  "sAMAccountName",
  "userPrincipalName",
  "displayName",
  "userAccountControl",
];
/** userAccountControl 的這一位：帳號停用 */
const DISABLED = 2;
const MAX_NAME = 200;

/** AD 存 GUID 的前三段是反過來的（little-endian） */
const reverse = (hex: string) => (hex.match(/../g) ?? []).reverse().join("");

function guidFromOctets(bytes: unknown) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== 16)
    throw new Error("Missing or invalid AD objectGUID");
  const hex = bytes.toString("hex");
  return [
    reverse(hex.slice(0, 8)),
    reverse(hex.slice(8, 12)),
    reverse(hex.slice(12, 16)),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function guidOctets(id: string) {
  const [a, b, c, d, e] = id.split("-");
  return Buffer.from(reverse(a) + reverse(b) + reverse(c) + d + e, "hex");
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (Array.isArray(value))
    return value.find((item) => typeof item === "string" && item.trim());
  return undefined;
}

/** 屬性名稱的大小寫每個伺服器不同，一律轉小寫 */
const attributesOf = (entry: Entry): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entry).map(([name, value]) => [name.toLowerCase(), value]),
  );

/** extraLoginAttribute：AD_USER_ATTRIBUTE 指定的登入屬性 */
export function readIdentity(
  entry: Entry,
  extraLoginAttribute: string | null = null,
): Identity {
  const attributes = attributesOf(entry);
  const rawGuid: unknown = Array.isArray(attributes.objectguid)
    ? attributes.objectguid[0]
    : attributes.objectguid;
  const id = guidFromOctets(rawGuid);
  const flags = firstString(attributes.useraccountcontrol);
  if (typeof flags !== "string" || !/^\d{1,10}$/.test(flags))
    throw new Error("Missing or invalid AD userAccountControl");
  const name = [
    firstString(attributes.displayname),
    firstString(attributes.samaccountname),
  ].find(Boolean);
  const loginCandidates = [
    firstString(attributes.userprincipalname),
    firstString(attributes.samaccountname),
  ];
  if (extraLoginAttribute)
    loginCandidates.push(
      firstString(attributes[extraLoginAttribute.toLowerCase()]),
    );
  const login = loginCandidates.find(Boolean);
  return {
    id,
    displayName: name?.trim().slice(0, MAX_NAME) || id,
    enabled: !(Number(flags) & DISABLED),
    login,
  };
}

/** 診斷用：服務帳號讀不讀得到需要的屬性 */
export function validateDiagnosticAttributes(
  entry: Entry,
  extraLoginAttribute: string | null = null,
) {
  const attributes = attributesOf(entry);
  const unreadable = (message: string) =>
    new NonRetryableDirectoryError(message, "AD_ATTRIBUTE_READ_FAILED");
  readIdentity(entry, extraLoginAttribute);
  if (
    !firstString(attributes.displayname) &&
    !firstString(attributes.samaccountname)
  ) {
    throw unreadable(
      "Service account cannot read display attribute (displayName/sAMAccountName)",
    );
  }
  if (extraLoginAttribute) {
    if (!firstString(attributes[extraLoginAttribute.toLowerCase()])) {
      throw unreadable(
        `Service account cannot read configured AD_USER_ATTRIBUTE (${extraLoginAttribute})`,
      );
    }
  } else if (
    !firstString(attributes.userprincipalname) &&
    !firstString(attributes.samaccountname)
  ) {
    throw unreadable(
      "Service account cannot read login attribute (userPrincipalName/sAMAccountName)",
    );
  }
}
