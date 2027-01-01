// 讀「用技能 名稱、別的名稱@2」這一行
import type { TextContext } from "./flow-mentions.ts";
import type { ParsedText } from "./flow-text-parse.ts";

/** 名稱，後面可以接 @版本號 */
const SKILL = /^([^@、，,]+?)(?:@(\d+))?$/;

export function readSkills(
  parsed: ParsedText,
  { skills }: TextContext,
  lineId: string,
  list: string,
) {
  const problem = (code: string, message: string) =>
    parsed.problems.push({ lineId, code, message, fixes: [] });

  for (const value of list.split(/[、，,]/)) {
    const match = SKILL.exec(value.trim());
    const name = match?.[1].trim();
    const version = match?.[2] === undefined ? null : Number(match[2]);
    const isVersion =
      version === null || (Number.isSafeInteger(version) && version >= 1);
    if (!name || !isVersion) {
      problem("invalidSkill", "請填技能名稱，指定版本時在名稱後加 @版本號");
      continue;
    }
    const isSame = (skill: { name: string }) =>
      skill.name.toLowerCase() === name.toLowerCase();
    if (parsed.skills.some(isSame)) {
      problem("duplicateSkill", `技能「${name}」已指定`);
      continue;
    }
    const published = skills?.find(
      (skill) => isSame(skill) && skill.status === "published",
    );
    parsed.skills.push({ name: published?.name || name, version, lineId });
    if (skills && !published)
      problem("unknownSkill", `找不到已上架的技能「${name}」`);
    else if (
      published &&
      version !== null &&
      !published.versions.includes(version)
    )
      problem("unknownSkillVersion", `找不到技能「${name}」第 ${version} 版`);
  }
}
