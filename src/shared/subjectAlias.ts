/**
 * 学科值归一。
 *
 * 现场的学科编码并不统一：答题卡 / 考试表存英文代码（physics、wuli），
 * 教师账号与班级教师表存中文（物理）。直接 `u.subject = exam.subject` 比会一个人都选不出来，
 * 所以凡是「拿考试学科去筛教师/权限」的地方，一律先用本模块归一。
 */

/** 英文/拼音代码 → 中文标准名（大小写不敏感）。 */
const SUBJECT_ALIASES: Record<string, string> = {
  chinese: "语文",
  yuwen: "语文",
  math: "数学",
  maths: "数学",
  mathematics: "数学",
  shuxue: "数学",
  english: "英语",
  yingyu: "英语",
  physics: "物理",
  wuli: "物理",
  chemistry: "化学",
  huaxue: "化学",
  biology: "生物",
  shengwu: "生物",
  history: "历史",
  lishi: "历史",
  geography: "地理",
  dili: "地理",
  politics: "政治",
  zhengzhi: "政治",
  daode: "政治",
  "道德与法治": "政治",
  "思想政治": "政治"
};

/** 归一成可比较的学科键；空值、字面量 "null"/"undefined" 一律视为「未设置」。 */
export function normalizeSubjectKey(value: string | null | undefined): string {
  const raw = String(value ?? "").trim();
  if (!raw || raw.toLowerCase() === "null" || raw.toLowerCase() === "undefined") return "";
  return SUBJECT_ALIASES[raw.toLowerCase()] ?? SUBJECT_ALIASES[raw] ?? raw;
}

/**
 * 两边学科是否算同一科。
 * 任意一边未设置时返回 true —— 未填学科的教师不该被静默排除在分配列表外。
 */
export function subjectMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeSubjectKey(a);
  const right = normalizeSubjectKey(b);
  if (!left || !right) return true;
  return left === right;
}
