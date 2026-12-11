/**
 * 阅卷分配的「块内小题范围」覆盖。
 *
 * 分配记录可以只覆盖块内部分小题（review_assignments.question_scope），
 * 并自带该范围的最高分与是否允许 0.5。阅卷端拿到的切块项要按这名教师的
 * 分配范围替换 maxScore / hasHalfPoint，并带上 questionScope，
 * 面板才会只批范围内的题、只按范围满分打分。
 */
import { getMysqlDb } from "../db";
import type { DbAdapter } from "../db";

export type ScopeOverride = {
  questionScope: number[] | null;
  maxScore: number | null;
  allowHalf: number | null;
};

function parseScope(value: string | null): number[] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const nums = parsed.map((v) => Number(v)).filter((v) => Number.isFinite(v));
    return nums.length > 0 ? nums : null;
  } catch {
    return null;
  }
}

/** 取该教师本场考试中所有「缩小到小题」的分配，按 blockId 建索引 */
export async function getScopeOverrides(
  examId: number,
  teacherId: number,
  db: DbAdapter = getMysqlDb()
): Promise<Map<string, ScopeOverride>> {
  const rows = await db.all(
    `SELECT block_id, question_scope, max_score, allow_half
       FROM review_assignments
      WHERE exam_id = ? AND teacher_id = ? AND question_scope IS NOT NULL`,
    examId,
    teacherId
  ) as Array<{ block_id: string; question_scope: string | null; max_score: number | null; allow_half: number | null }>;

  const map = new Map<string, ScopeOverride>();
  for (const row of rows) {
    const scope = parseScope(row.question_scope);
    if (!scope) continue;
    map.set(row.block_id, {
      questionScope: scope,
      maxScore: row.max_score === null ? null : Number(row.max_score),
      allowHalf: row.allow_half === null ? null : Number(row.allow_half)
    });
  }
  return map;
}

/** 把覆盖结果套到切块项上（就地修改并返回同一数组） */
export function applyScopeOverrides<T extends {
  blockId?: string;
  maxScore?: number | null;
  hasHalfPoint?: number;
  questionScope?: number[] | null;
}>(items: T[], overrides: Map<string, ScopeOverride>): T[] {
  if (overrides.size === 0) return items;
  for (const item of items) {
    const key = item.blockId;
    if (!key) continue;
    const override = overrides.get(key);
    if (!override) continue;
    item.questionScope = override.questionScope;
    // 只批部分小题时，打分面板的上限必须是「这段范围的分值」，否则会把整块满分当成上限。
    if (override.maxScore !== null) item.maxScore = override.maxScore;
    if (override.allowHalf !== null) item.hasHalfPoint = override.allowHalf;
  }
  return items;
}
