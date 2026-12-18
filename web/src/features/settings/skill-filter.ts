// 技能庫上次選的專案（舊版 skv.filter，重新整理前都記得）；null＝還沒選，'' 是自己選了「全部」
// 獨立成小檔：別頁（我的 AI）預設篩選時不用把整個技能庫畫面一起載入
let remembered: string | null = null;

export const rememberedSkillProject = () => remembered;

/** 從別頁按「技能庫」進管理頁：預設篩到當時所在的專案 */
export function presetSkillProject(project: string | null) {
  remembered = project;
}
