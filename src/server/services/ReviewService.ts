import { essayReviewIssue, loadEssayReviews, reviewUnitPredicate } from "./essayReview";
import { databaseTimestamp } from "../db/timestamp";
import { getMysqlDb, buildUpsertSQL } from "../db";
import type { DbAdapter } from "../db";
import { CardRepository } from "../repositories/CardRepository";
import { recomputeExamRankings, roundScore } from "./rankingUpdate";
import { markScoreMutated } from "./examPublishEvents";
import {
  listReviewBlockCrops
} from "./AnswerBlockCropService";
import { computeMultiReviewResult } from "./ArbitrationService";
import { getBlockConfig, loadHalfPointRule } from "./BlockGradingConfigService";
import { validateScoringModeConsistency, validateBlockTotalCoverage, type ScoringMode } from "./scoringModeValidator";
import type {
  ReviewBlockCropItem,
  ReviewBlockSummary,
  ReviewSubmitResult,
  ReviewSubmitScoreInput,
  ReviewTraceItem,
  ReviewRoundDetail
} from "../../shared/types";
import { objectiveQuestionDefinitions } from "../../shared/grading";
import { getScopeOverrides } from "./ReviewScopeOverride";

export class ReviewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewValidationError";
  }
}

type CropRow = {
  id: string;
  card_id: string;
  exam_id: number | null;
  student_id: number | null;
  student_number: string | null;
  block_id: string;
  block_title: string | null;
  block_type: string | null;
  status: string | null;
  claimed_by?: number | null;
};

async function recomputeStudentTotals(
  tx: DbAdapter,
  examId: number,
  studentId: number
): Promise<number> {
  const rows = await tx.all(
    "SELECT score, score_type FROM question_scores WHERE exam_id = ? AND student_id = ?",
    examId,
    studentId
  ) as Array<{ score: number; score_type: string }>;

  let totalObjective = 0;
  let totalSubjective = 0;
  for (const row of rows) {
    if (row.score_type === "objective") totalObjective += Number(row.score ?? 0);
    else totalSubjective += Number(row.score ?? 0);
  }
  totalObjective = roundScore(totalObjective);
  totalSubjective = roundScore(totalSubjective);
  const newTotal = roundScore(totalObjective + totalSubjective);

  // 网阅提交属于自动评分流程，不标记 manually_modified（保留既有手动修改审计语义）。
  await tx.run(
    `UPDATE student_scores
     SET objective_score = ?, subjective_score = ?, total_score = ?
     WHERE exam_id = ? AND student_id = ?`,
    totalObjective,
    totalSubjective,
    newTotal,
    examId,
    studentId
  );

  return newTotal;
}

export async function listReviewBlocks(
  examId: number,
  db: DbAdapter = getMysqlDb(),
  permittedBlockIds?: string[] | null
): Promise<ReviewBlockSummary[]> {
  // 安全 R03：题块级阅卷人只应看到自己被分配的题块（空集合 = 看不到任何题块）。
  if (permittedBlockIds && permittedBlockIds.length === 0) return [];
  const blockFilter = permittedBlockIds
    ? ` AND abc.block_id IN (${permittedBlockIds.map(() => "?").join(",")})`
    : "";
  const rows = await db.all(
    `SELECT
       abc.block_id AS blockId,
       MAX(abc.block_title) AS blockTitle,
       MAX(abc.block_type) AS blockType,
       COUNT(*) AS totalCount,
       SUM(CASE WHEN COALESCE(abc.status, 'ready') IN ('ready', 'pending') THEN 1 ELSE 0 END) AS pendingCount,
       SUM(CASE WHEN abc.status = 'reviewed' THEN 1 ELSE 0 END) AS reviewedCount
     FROM answer_block_crops abc
     WHERE abc.exam_id = ? AND ${reviewUnitPredicate("abc")}${blockFilter}
     GROUP BY abc.block_id
     ORDER BY abc.block_id`,
    examId, ...(permittedBlockIds ?? [])
  ) as Array<{
    blockId: string;
    blockTitle: string | null;
    blockType: string;
    totalCount: number;
    pendingCount: number;
    reviewedCount: number;
  }>;

  if (rows.length === 0) return [];

  // 题块满分 = 该题块内各小题权威满分之和。
  // 原先实现为「相关子查询里再套派生表」，MariaDB 的派生表不能引用外层 abc.*
  // （ERROR 1054 Unknown column 'abc.exam_id'），而 SQLite 又不要求派生表别名，
  // 两方言的写法无法统一；改为独立查询按 (block_id, question_number) 聚合后在内存合并。
  const maxScoreByBlock = await loadBlockMaxScores(examId, db);
  const hasHalfPoint = await loadHalfPointRule(examId, db);
  // v92：切块的 block_title 可能为空（旧数据/复制答题卡留下的块），回退到答题卡题块标题，
  // 不要再把内部块 id（subj_je1qpb8）直接显示给老师。
  const titleByBlock = new Map<string, string>();
  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (exam?.card_id) {
    const card = await new CardRepository(db).findById(exam.card_id).catch(() => null);
    for (const block of card?.bodyBlocks ?? []) {
      if (block.title) titleByBlock.set(block.id, block.title);
    }
  }

  return rows.map((row) => ({
    blockId: row.blockId,
    blockTitle: row.blockTitle ?? titleByBlock.get(row.blockId) ?? row.blockId,
    blockType: row.blockType,
    totalCount: Number(row.totalCount),
    pendingCount: Number(row.pendingCount),
    reviewedCount: Number(row.reviewedCount),
    hasHalfPoint: hasHalfPoint(row.blockId),
    maxScore: maxScoreByBlock.get(row.blockId) ?? 0
  }));
}

/** 按题块汇总满分（question_scores 为权威满分落库表）；dialect-agnostic 写法 */
async function loadBlockMaxScores(
  examId: number,
  db: DbAdapter
): Promise<Map<string, number>> {
  const rows = await db.all(
    `SELECT sub.block_id AS blockId, SUM(sub.mx) AS maxScore
     FROM (
       SELECT block_id, question_number, MAX(max_score) AS mx
       FROM question_scores
       WHERE exam_id = ?
       GROUP BY block_id, question_number
     ) sub
     WHERE sub.block_id IS NOT NULL
     GROUP BY sub.block_id`,
    examId
  ) as Array<{ blockId: string | null; maxScore: number | null }>;
  const maxScoreByBlock = new Map<string, number>();
  for (const row of rows) {
    if (row.blockId == null) continue;
    const maxScore = Number(row.maxScore ?? 0);
    if (Number.isFinite(maxScore)) maxScoreByBlock.set(row.blockId, maxScore);
  }
  return maxScoreByBlock;
}

export async function listReviewBlockCropItems(
  params: {
    examId: number; blockId?: string; blockIds?: string[]; classId?: number; status?: string;
    /** 逐生分配切片（评审 B1），透传给 `listReviewBlockCrops` */
    assignedSlice?: { sql: string; params: unknown[] } | null;
  },
  db: DbAdapter = getMysqlDb()
): Promise<ReviewBlockCropItem[]> {
  const crops = await listReviewBlockCrops(params, db);
  if (crops.length === 0) return [];

  const studentIds = Array.from(new Set(crops.map((crop) => crop.studentId).filter((id): id is number => id != null)));
  const nameById = new Map<number, string>();
  if (studentIds.length > 0) {
    const placeholders = studentIds.map(() => "?").join(",");
    const rows = await db.all(
      `SELECT id, name FROM users WHERE id IN (${placeholders})`,
      ...studentIds
    ) as Array<{ id: number; name: string }>;
    for (const row of rows) nameById.set(row.id, row.name);
  }

  return crops.map((crop) => ({
    ...crop,
    studentName: crop.studentId != null ? (nameById.get(crop.studentId) ?? null) : null
  }));
}

/**
 * 题块总分模式拆分（#187 设计）：将整个题块的合计分分配到各小题。
 * - distribution='proportional'：按各小题满分占题块满分的比例分配（默认）。
 * - distribution='equal'：忽略满分，均匀分配到各小题。
 * - 每题得分 clamp 到该小题权威满分 [0, max]。
 * - 末题/余数兜底，保证拆分合计精确等于题块总分（step 粒度内）。
 * step 为最小分值粒度：允许 0.5 时取 0.5，否则取 1。
 */
/**
 * v86：老师逐小题给分时，优先按「老师填的每题分」落库。
 *
 * 题块总分模式原先只收一个合计分，后端按满分比例拆到各小题——
 * 于是「第 1 题 2 分、第 2 题 0 分」会被存成「1 分 / 1 分」，逐题明细与知识点分析全部失真。
 * 只要前端提交的逐题分每题都在自己的满分内、按步进合法、且合计与总分一致，
 * 就直接采用这些分数；任一条件不满足才回退到比例拆分（老客户端行为不变）。
 */
export function faithfulPerQuestionScores(
  scores: ReviewSubmitScoreInput[],
  total: number,
  maxScoreByQuestion: Map<number, number>,
  step: number
): Array<{ questionNumber: number; scoreType: string; score: number; maxScore: number }> | null {
  if (scores.length === 0) return null;
  const out: Array<{ questionNumber: number; scoreType: string; score: number; maxScore: number }> = [];
  let sum = 0;
  for (const item of scores) {
    const qNum = Number(item.questionNumber);
    const max = maxScoreByQuestion.get(qNum);
    const raw = Number(item.score);
    if (max == null || max <= 0) return null;
    if (!Number.isFinite(raw) || raw < -1e-9 || raw > max + 1e-9) return null;
    if (Math.abs(raw - max) > 1e-9 && !isOnScoreStep(raw, step)) return null;
    sum += raw;
    out.push({ questionNumber: qNum, scoreType: String(item.scoreType), score: raw, maxScore: max });
  }
  return Math.abs(sum - total) <= 0.01 + 1e-9 ? out : null;
}

export function splitBlockTotal(
  blockTotal: number,
  items: ReviewSubmitScoreInput[],
  maxScoreByQuestion: Map<number, number>,
  maxBlockScore: number,
  step: number,
  distribution: "proportional" | "equal"
): Map<number, number> {
  const result = new Map<number, number>();
  const nums = items.map((it) => it.questionNumber).sort((a, b) => a - b);
  if (nums.length === 0) return result;

  const maxima = nums.map(q => maxScoreByQuestion.get(q) ?? 0);
  const sumMax = maxima.reduce((sum, max) => sum + max, 0);
  if (Math.abs(blockTotal - sumMax) <= 1e-9) {
    return new Map(nums.map((q, i) => [q, maxima[i]]));
  }
  const raw = maxima.map(max => {
    if (distribution === "equal") {
      return blockTotal / nums.length;
    }
    const denom = maxBlockScore > 0 ? maxBlockScore : sumMax || 1;
    return (blockTotal * max) / denom;
  });

  // 先在各题完整步长内分配，避免被小数满分截断后合计多出半步。
  const stepMaxima = maxima.map(max => Math.floor(max / step) * step);
  const rounded = raw.map((r, i) => Math.max(0, Math.min(Math.round(r / step) * step, stepMaxima[i])));

  // 修正取整漂移，使合计精确等于题块总分（从末题向前吸收余量）
  let residual = roundScore(blockTotal - rounded.reduce((a, b) => a + b, 0));
  for (let i = nums.length - 1; i >= 0 && residual !== 0; i--) {
    const next = Math.max(0, Math.min(rounded[i] + residual, stepMaxima[i]));
    residual = roundScore(residual - (next - rounded[i]));
    rounded[i] = next;
  }

  const scores = residual > 0 ? splitAboveStepMaxima(maxima, step, blockTotal) : rounded;
  nums.forEach((q, i) => result.set(q, scores[i]));
  return result;
}

/** 完整步长已用完。从全满分往下扣，每题可不扣，或扣满分的小数尾差加若干完整步长。 */
function splitAboveStepMaxima(maxima: number[], step: number, total: number): number[] {
  // 成绩合计保留三位小数。只搜索「满分合计 − 提交分」，其上界是题数 × 步长，与卷面总分无关。
  const scale = 1000;
  const stepUnits = step * scale;
  const maxUnits = maxima.map(max => Math.round(max * scale));
  const tails = maxUnits.map(max => max % stepUnits);
  let unit = stepUnits;
  for (let tail of tails) {
    while (tail) [unit, tail] = [tail, unit % tail];
  }
  const deficit = (maxUnits.reduce((sum, max) => sum + max, 0) - Math.round(total * scale)) / unit;
  const unreachable = () => new ReviewValidationError(`题块总分无法按 ${step} 分步长和各题满分拆分，请调整给分`);
  if (!Number.isInteger(deficit) || deficit < 0) throw unreachable();
  const stride = stepUnits / unit;
  const questionAt = new Int32Array(deficit + 1);
  const previous = new Int32Array(deficit + 1);
  const nearest = new Int32Array(stride);
  questionAt[0] = -1;
  for (let i = 0; i < maxima.length && !questionAt[deficit]; i++) {
    const tail = tails[i] / unit;
    const maxDeduction = maxUnits[i] / unit;
    nearest.fill(-1);
    for (let p = 0; p + tail <= deficit; p++) {
      const residue = p % stride;
      // 同余类中最近的旧状态即可判断能否在本题满分内扣到目标。跳过本轮新状态，每题只用一次。
      if (questionAt[p] && questionAt[p] !== i + 1) nearest[residue] = p;
      const from = nearest[residue];
      const amount = p + tail;
      if (!questionAt[amount] && from >= 0 && amount - from <= maxDeduction) {
        questionAt[amount] = i + 1;
        previous[amount] = from;
      }
    }
  }
  if (!questionAt[deficit]) throw unreachable();
  const scores = [...maxima];
  for (let d = deficit; d > 0; d = previous[d]) {
    const i = questionAt[d] - 1;
    scores[i] = (maxUnits[i] - (d - previous[d]) * unit) / scale;
  }
  const allocated = scores.reduce((sum, score) => sum + score, 0);
  if (Math.abs(allocated - total) > 1e-9 || scores.some((score, i) => score > maxima[i])) throw unreachable();
  return scores;
}

/** `answer_block_crops.score_breakdown` 的单条评阅记录（落库结构，与 demo/reviewDemo.ts 保持一致） */
interface ReviewBreakdownEntry {
  round: number;
  reviewerId: number;
  score: number;
  reviewedAt: string;
  questionScores?: Record<string, number>;
}

/**
 * 安全 R47：把评阅历史收敛为「每位评阅人的最后一票」。
 *
 * 争议卷会回退给原老师追加复评以打破僵局，但复评是修正自己那张票，不是多出一票。
 * 历史实现把 `score_breakdown` 的每一条都当独立投票：A=10、B=4 触发争议后，A 再提交一次
 * 就成了 [10,4,10] 三票，中位数/均值被同一人重复计票拉向自己——原老师可以靠重复提交
 * 把争议判成自己想要的结果。这里按 reviewerId 取最后一轮，并保持首次出现顺序，
 * 供总票聚合与逐题合并共同使用。
 */
function latestVotesByReviewer(breakdown: ReviewBreakdownEntry[]): ReviewBreakdownEntry[] {
  const lastByReviewer = new Map<number, ReviewBreakdownEntry>();
  const firstSeen = new Map<number, number>();
  breakdown.forEach((entry, index) => {
    if (!firstSeen.has(entry.reviewerId)) firstSeen.set(entry.reviewerId, index);
    const prev = lastByReviewer.get(entry.reviewerId);
    if (!prev || Number(entry.round) >= Number(prev.round)) lastByReviewer.set(entry.reviewerId, entry);
  });
  return [...lastByReviewer.values()]
    .sort((a, b) => (firstSeen.get(a.reviewerId) ?? 0) - (firstSeen.get(b.reviewerId) ?? 0));
}

function isOnScoreStep(score: number, step: number): boolean {
  return Math.abs(score - Math.round(score / step) * step) <= 1e-9;
}

export async function submitReviewCropScores(params: {
  examId: number;
  cropId: string;
  scores: ReviewSubmitScoreInput[];
  status?: string;
  userId: number;
  /** 题块总分模式（#187）：整个题块的合计分，后端按比例拆分到各小题 */
  blockTotalScore?: number;
  /** Issue #174: 管理员提交他人已领取试卷时放行（一般由强制释放流程处理） */
  isAdmin?: boolean;
}, db: DbAdapter = getMysqlDb()): Promise<ReviewSubmitResult> {
  const crop = await db.get(
    "SELECT * FROM answer_block_crops WHERE id = ? AND exam_id = ?",
    params.cropId,
    params.examId
  ) as CropRow | undefined;
  if (!crop) throw new Error("作答切块不存在");
  if (!crop.student_id) throw new Error("该切块未关联学生，无法阅卷");

  // Issue #174: 已领取的试卷只能由领取人提交（管理员除外），防止并发冲突覆盖
  if (!params.isAdmin && crop.claimed_by !== params.userId) {
    throw new ReviewValidationError(crop.claimed_by == null
      ? "该试卷尚未领取，无法提交；请先从试卷池领取"
      : "该试卷已被其他教师领取，无法提交；请先从试卷池领取");
  }

  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", params.examId) as { card_id: string | null } | undefined;
  if (!exam?.card_id) throw new Error("考试未关联答题卡");

  const cardRepo = new CardRepository(db);
  const card = await cardRepo.findById(exam.card_id);
  if (!card) throw new Error("答题卡不存在");

  // 读取评分配置（含 reviewMode）
  const blockType = crop.block_type ?? "subjective";
  const targetBlockId = crop.block_id ?? "";
  // 仅取当前题块计算满分，避免把整张答题卡的满分当作单题块满分。
  // 兜底：若按 block_id 找不到（答题卡被替换/编辑而 crop 未重建的异常态），
  // 退回同类型首个题块，避免整批改卷因硬抛错而全部失败。
  const targetBlock =
    card.bodyBlocks.find((b) => b.id === targetBlockId) ??
    card.bodyBlocks.find((b) => b.type === blockType);
  let maxBlockScore = 0;
  const maxScoreByQuestion = new Map<number, number>();
  // 满分记 0 的小题（填空块把块总分记在首个空上，其余小空不带分）不是可评分对象：
  // 识别切块的题号清单会列出块内全部小空，网阅面板也照样提交，
  // 若按「不在答题卡题目范围内」拒绝，整块卷子就再也交不出去了（#351 模板改动后必然发生）。
  const zeroMaxQuestions = new Set<number>();
  if (targetBlock) {
    if (targetBlock.type === "objective") {
      for (const def of objectiveQuestionDefinitions(targetBlock)) {
        const max = Number(def.score ?? 0);
        if (max > 0) maxScoreByQuestion.set(def.questionNumber, max);
        else zeroMaxQuestions.add(def.questionNumber);
      }
    } else if (targetBlock.type === "subjective") {
      for (const question of targetBlock.questions ?? []) {
        const qNum = typeof question.number === "number" ? question.number : parseInt(String(question.number), 10);
        if (!Number.isFinite(qNum)) continue;
        const max = Number(question.score ?? 0);
        if (max > 0) maxScoreByQuestion.set(qNum, max);
        else zeroMaxQuestions.add(qNum);
      }
    }
  }
  maxBlockScore = Array.from(maxScoreByQuestion.values()).reduce((a, b) => a + b, 0);
  const scores = params.scores.filter(item => !zeroMaxQuestions.has(Number(item.questionNumber)));

  // 兜底：卡内题块缺失（演示数据 / 答题卡被编辑后旧切块未重建）时，
  // 以落库的逐题满分作为权威满分，避免整块卷子因「题号不在范围」而无法提交。
  if (maxScoreByQuestion.size === 0) {
    const qsRows = await db.all(
      `SELECT question_number, MAX(max_score) AS max_score
       FROM question_scores
       WHERE exam_id = ? AND student_id = ? AND block_id = ?
       GROUP BY question_number`,
      params.examId,
      crop.student_id,
      crop.block_id ?? ""
    ) as Array<{ question_number: number; max_score: number | null }>;
    for (const row of qsRows) {
      const qNum = Number(row.question_number);
      const max = Number(row.max_score);
      if (Number.isFinite(qNum) && Number.isFinite(max) && max > 0) {
        maxScoreByQuestion.set(qNum, max);
      }
    }
    maxBlockScore = Array.from(maxScoreByQuestion.values()).reduce((a, b) => a + b, 0);
  }

  if (targetBlock?.type === "subjective" && targetBlock.blockKind === "essay"
    && (scores.length !== 1 || Number(scores[0].questionNumber) !== Number(targetBlock.questions[0]?.number)
      || scores[0].scoreType !== "subjective")) {
    throw new ReviewValidationError("请为作文题提交一个主观题分数");
  }

  // v88：同一个题块可能被切成多份切块（按题切、按行切），每份切块只覆盖其中若干小题。
  // 题块总分口径必须以「本切块实际覆盖的小题」为范围——否则「作图题 15（3 分）」会被
  // 判成「提交项数 1 与本题块权威题数 2 不一致」而永远交不上去（线上已复现）。
  const cropQuestionNumbers: number[] = (() => {
    const raw = (crop as unknown as { question_numbers?: string | null }).question_numbers;
    try {
      const parsed = JSON.parse(raw ?? "[]");
      return Array.isArray(parsed)
        ? parsed.map((item) => Number(item)).filter((num) => Number.isFinite(num) && num > 0)
        : [];
    } catch { return []; }
  })();
  if (cropQuestionNumbers.length > 0) {
    const cropSet = new Set(cropQuestionNumbers);
    const scoped = cropQuestionNumbers.filter((num) => maxScoreByQuestion.has(num));
    if (scoped.length > 0 && scoped.length < maxScoreByQuestion.size) {
      for (const qNum of Array.from(maxScoreByQuestion.keys())) {
        if (!cropSet.has(qNum)) maxScoreByQuestion.delete(qNum);
      }
      maxBlockScore = Array.from(maxScoreByQuestion.values()).reduce((a, b) => a + b, 0);
    }
  }
  const config = await getBlockConfig(params.examId, crop.block_id ?? "", blockType, maxBlockScore, db);
  const reviewMode = config.reviewMode;
  const step = config.hasHalfPoint ? 0.5 : 1;
  const scoringMode: ScoringMode = config.scoringMode === "per_question" ? "per_question" : "block_total";

  // ── 块内分段计分（口径：块分 = 各段分之和）──
  // 这条分配若只覆盖块内部分小题，就不再要求覆盖整块：只校验/写入本段，
  // 段分落到本段首题，所有分段都提交后切块才算阅完。
  const scopeOverride = (await getScopeOverrides(params.examId, params.userId, db)).get(crop.block_id ?? "");
  const scopeNumbers = scopeOverride?.questionScope ?? null;
  if (scopeNumbers && scopeNumbers.length > 0) {
    return await submitScopedCropScores(params, {
      db,
      crop,
      scopeNumbers,
      scopeMaxScore: scopeOverride?.maxScore ?? null,
      allowHalf: scopeOverride?.allowHalf ?? null,
      fallbackStep: step,
      blockType
    });
  }

  // 入参校验：逐条检查 scores 的结构和数值合法性
  const seenQuestions = new Set<number>();
  for (const item of scores) {
    const qNum = Number(item.questionNumber);
    if (!Number.isFinite(qNum) || qNum <= 0) {
      throw new ReviewValidationError(`无效的题号: ${item.questionNumber}`);
    }
    if (seenQuestions.has(qNum)) {
      throw new ReviewValidationError(`题号 ${qNum} 重复提交`);
    }
    seenQuestions.add(qNum);
    const max = maxScoreByQuestion.get(qNum);
    if (max == null || max <= 0) {
      throw new ReviewValidationError(`题号 ${qNum} 不在答题卡题目范围内`);
    }
    // 逐题模式：校验逐题 score 的有限值和范围；题块总分模式由 blockTotalScore 统一校验
    if (scoringMode === "per_question") {
      const score = Number(item.score);
      if (!Number.isFinite(score)) {
        throw new ReviewValidationError(`题号 ${qNum} 的分数不是有效数字`);
      }
      if (score < 0 || score > max) {
        throw new ReviewValidationError(`题号 ${qNum} 的分数 ${score} 超出有效范围 [0, ${max}]`);
      }
      // A question with a fractional maximum can always receive its full mark.
      if (score !== max && !isOnScoreStep(score, step)) {
        throw new ReviewValidationError(`第 ${qNum} 题得分须为 ${step} 分的整数倍或该题满分 ${max}`);
      }
    }
  }

  const now = databaseTimestamp();
  const upsertCols = [
    "exam_id", "student_id", "question_number", "question_id", "block_id",
    "score", "max_score", "score_type", "manually_modified", "modified_by", "modified_at"
  ];
  const conflictCols = ["exam_id", "student_id", "question_number", "score_type"];
  const updateCols = ["score", "max_score", "manually_modified", "modified_by", "modified_at", "block_id"];
  const upsertSQL = buildUpsertSQL(db.dialect, "question_scores", upsertCols, conflictCols, updateCols);

  // ── 题块总分模式（#187）与逐题模式（#186）兼容 ──
  // 优先采用题块总分：前端只提交一个合计分，后端按比例拆分到各小题并写入正确的逐题满分。
  // 未提交题块总分时（如 OnlineReviewPanel 逐题输入），按逐题校验的严格模式处理。
  const distribution = config.scoreDistribution === "equal" ? "equal" : "proportional";
  // 评分模式双向校验（PR #189 修复：原实现只校验 per_question 单方向，
  // 导致 block_total + 仅逐题分数也能通过，scoringMode 形同虚设）
  // 把 blockTotalScore 归一化为「是否合法提交」(null/undefined/NaN 视为未提交)
  const blockTotalScoreNum = params.blockTotalScore == null ? Number.NaN : Number(params.blockTotalScore);
  const hasBlockTotalScore = Number.isFinite(blockTotalScoreNum);
  const consistency = validateScoringModeConsistency(scoringMode, hasBlockTotalScore);
  if (!consistency.ok) throw new ReviewValidationError(consistency.error);
  const submittedScores: Array<{ questionNumber: number; scoreType: string; score: number; maxScore: number }> =
    params.blockTotalScore != null
      ? (() => {
          const total = Number(params.blockTotalScore);
          if (!Number.isFinite(total) || total < -1e-9) throw new ReviewValidationError("题块总分无效");
          if (total > maxBlockScore + 1e-6) {
            throw new ReviewValidationError(`题块总分不能超过本题块满分 ${maxBlockScore}`);
          }
          const isFullMark = Math.abs(total - maxBlockScore) <= 1e-9;
          if (!isFullMark && !isOnScoreStep(total, step)) {
            throw new ReviewValidationError(`题块总分必须是 ${step} 分的整数倍或题块满分 ${maxBlockScore}`);
          }
          // 题号集合校验：题块总分代表整个题块，提交项必须恰好覆盖本题块的权威小题，
          // 且每题只允许出现一次（否则 totalScore 虚高且 scoreBreakdown 内部不一致）。
          const authoritativeNums = Array.from(maxScoreByQuestion.keys());
          const coverage = validateBlockTotalCoverage(authoritativeNums, scores);
          if (!coverage.ok) throw new ReviewValidationError(coverage.error);
          // v86：逐题分数自洽时按老师填的每题分落库，不再按比例拆分
          const faithful = faithfulPerQuestionScores(
            scores,
            isFullMark ? maxBlockScore : roundScore(total),
            maxScoreByQuestion,
            step
          );
          if (faithful) return faithful;
          const split = splitBlockTotal(
            isFullMark ? maxBlockScore : roundScore(total),
            scores,
            maxScoreByQuestion,
            maxBlockScore,
            step,
            distribution
          );
          return scores.map((item) => {
            const qNum = item.questionNumber;
            const max = maxScoreByQuestion.get(qNum) ?? 0;
            const score = Math.max(0, Math.min(max, split.get(qNum) ?? 0));
            return { questionNumber: qNum, scoreType: String(item.scoreType), score, maxScore: max };
          });
        })()
      : scores.map((item) => {
          const authoritative = maxScoreByQuestion.get(item.questionNumber);
          // #186 严格校验：逐题模式若显式携带 maxScore，必须与权威逐题满分一致
          if (item.maxScore != null && authoritative != null && Math.abs(item.maxScore - authoritative) > 1e-6) {
            throw new ReviewValidationError(`第${item.questionNumber}题满分应为 ${authoritative}，提交值为 ${item.maxScore}`);
          }
          const maxScore = item.maxScore ?? authoritative ?? item.score;
          return {
            questionNumber: item.questionNumber,
            scoreType: String(item.scoreType),
            score: Math.max(0, Math.min(maxScore, item.score)),
            maxScore
          };
        });
  let totalScore = 0;
  let finalReviewRound = 0;
  let scoreBreakdown: ReviewBreakdownEntry[] = [];
  let disputed = false;
  let disputeReason = "";
  let finalScore: number | null = null;

  // P0-2: 争议检测 + 状态更新全部在事务内执行
  await db.transaction(async (tx) => {
    if (targetBlock?.type === "subjective" && targetBlock.blockKind === "essay") {
      await tx.run("UPDATE exams SET id=id WHERE id=?", params.examId);
      const essays = await loadEssayReviews(tx, params.examId, targetBlockId, crop.student_id!);
      const unit = essays.get(params.cropId);
      const issue = unit ? essayReviewIssue(unit, params.cropId) : "作文切图归属已变更，请重新领取";
      if (issue) throw new ReviewValidationError(issue);
    }
    // 评分历史必须在事务内读取和追加；事务外快照会在并发提交时覆盖另一位教师的记录。
    const freshCrop = await tx.get(
      "SELECT review_round, score_breakdown, status, claimed_by FROM answer_block_crops WHERE id = ?",
      params.cropId
    ) as { review_round: number; score_breakdown: string | null; status: string | null; claimed_by: number | null } | undefined;
    const currentRound = freshCrop?.review_round ?? 0;
    if (!freshCrop) throw new Error("作答切块不存在");
    if (!params.isAdmin && freshCrop.claimed_by !== params.userId) {
      throw new ReviewValidationError("试卷领取状态已变更，请刷新后重新领取");
    }
    try { scoreBreakdown = freshCrop.score_breakdown ? JSON.parse(freshCrop.score_breakdown) : []; } catch { scoreBreakdown = []; }

    const reviewerIds = new Set(scoreBreakdown.map((b) => b.reviewerId));
    // 争议卷回退给原老师时（含自动回退），允许其追加复评以打破僵局；其余情况禁止重复提交
    if (reviewerIds.has(params.userId) && freshCrop.status !== "disputed") {
      throw new Error("您已对该题块评分，请勿重复提交");
    }
    if (config.arbitratorId != null && config.arbitratorId === params.userId) throw new ReviewValidationError("您是该题块的仲裁人，不能参与初评");
    if (config.arbitratorId != null && reviewerIds.has(config.arbitratorId)) throw new Error("该题块的仲裁人已参与评分，需要更换仲裁人");

    // 争议卷（含自动改派/回退给原老师）允许追加复评以打破僵局；
    // 限制最多比正常模式多 2 轮，避免两教师在争议卷上无限互评
    const maxDisputedRounds = reviewMode + 2;
    const isDisputedRereview = freshCrop.status === "disputed" && scoreBreakdown.length < maxDisputedRounds;
    if ((scoreBreakdown.length >= reviewMode || currentRound >= reviewMode) && !isDisputedRereview) {
      throw new Error("该题块已达到评分上限，请刷新后重试");
    }

    totalScore = submittedScores.reduce((sum, item) => sum + item.score, 0);
    finalReviewRound = currentRound + 1;
    const questionScores = Object.fromEntries(submittedScores.map((item) => [String(item.questionNumber), item.score]));

    scoreBreakdown.push({ round: finalReviewRound, reviewerId: params.userId, score: totalScore, reviewedAt: now, questionScores });

    // 仅在所有轮次完成且无争议后才写正式分数，避免最后一评的分数提前影响排名。
    // Issue #174: 提交后清空领取标记。
    // pending 回到试卷池等待下一轮复核；reviewed/disputed 离开可领集合。
    await tx.run(
      "UPDATE answer_block_crops SET claimed_by = NULL, claimed_at = NULL WHERE id = ?",
      params.cropId
    );

    if (scoreBreakdown.length >= reviewMode) {
      // R47：票数按评阅人去重（每人取其最后一轮），复评不叠加票数
      const effectiveVotes = latestVotesByReviewer(scoreBreakdown);
      const allScores = effectiveVotes.map((b) => b.score);
      const disputeResult = computeMultiReviewResult(allScores, config.disputeThreshold, config.rounding);
      disputed = disputeResult.disputed;
      disputeReason = disputeResult.reason;
      if (!disputed) {
        const resolvedQuestionScores: Array<{ item: typeof submittedScores[number]; score: number }> = [];
        for (const item of submittedScores) {
          const values = effectiveVotes.map((round) => round.questionScores?.[String(item.questionNumber)]).filter((v): v is number => typeof v === "number");
          if (values.length !== effectiveVotes.length) throw new Error("历史评审缺少逐题分数，无法安全合并，请转仲裁处理");
          const resolved = computeMultiReviewResult(values, config.disputeThreshold, config.rounding);
          if (resolved.disputed || resolved.finalScore == null) {
            disputed = true;
            disputeReason = `第${item.questionNumber}题${resolved.reason}`;
            break;
          }
          resolvedQuestionScores.push({ item, score: Math.min(resolved.finalScore, item.maxScore) });
        }
        // Do not persist a partial set if a later question is disputed.
        if (!disputed) {
          finalScore = roundScore(resolvedQuestionScores.reduce((sum, question) => sum + question.score, 0));
          for (const resolved of resolvedQuestionScores) {
            await tx.run(upsertSQL, params.examId, crop.student_id, resolved.item.questionNumber, null, crop.block_id, resolved.score, resolved.item.maxScore, resolved.item.scoreType, 1, params.userId, now);
          }
          totalScore = await recomputeStudentTotals(tx, params.examId, crop.student_id!);
          // 评审 P1：仅当本轮评阅写下正式分数并重算总分时才视为成绩变更 →
          // 同一事务内按管理员策略处理公布状态
          await markScoreMutated(tx, params.examId, params.userId, "review_submit");
        }
      }
    }

    // 确定下一状态
    const nextStatus = scoreBreakdown.length >= reviewMode
      ? (params.status ?? "reviewed")
      : "pending";

    // CAS 更新 — 防止并发覆盖
    const result = await tx.run(
      `UPDATE answer_block_crops
       SET status = ?, reviewer_id = ?, reviewed_at = ?, review_round = ?,
           score_breakdown = ?
       WHERE id = ? AND review_round = ?`,
      nextStatus,
      params.userId,
      now,
      finalReviewRound,
      JSON.stringify(scoreBreakdown),
      params.cropId,
      currentRound
    );

    if (result.changes === 0) {
      throw new Error("该切块已被其他老师批阅，请刷新后重试");
    }

    if (scoreBreakdown.length >= reviewMode) {
      if (disputed) {
        await tx.run("UPDATE answer_block_crops SET status = ? WHERE id = ?", "disputed", params.cropId);
        // 无仲裁人时，把争议卷自动改派：优先「已分配本题块且未评过该生」的教师，不足则回退原老师（自动过程）
        await autoAssignDisputedCrop(params.examId, crop.block_id ?? "", params.cropId, reviewerIds, tx);
      } else if (finalScore != null) {
        await tx.run(
          "UPDATE answer_block_crops SET final_score = ?, status = ? WHERE id = ?",
          finalScore,
          "reviewed",
          params.cropId
        );
      }
    }
  });

  // 排名重算在事务外（赋分重算可能涉及独立连接）；失败时降级返回，
  // 不把“分数已落库但排名未更新”伪装成完全成功。
  let rankingsRecalculated = true;
  let rankingError: string | undefined;
  let assignedScoresRecalculated = true;
  let assignedScoreError: string | undefined;
  try {
    const recalc = await recomputeExamRankings(db, params.examId);
    rankingsRecalculated = recalc.rankingsRecalculated;
    assignedScoresRecalculated = recalc.assignedScoresRecalculated;
    assignedScoreError = recalc.assignedScoreError;
  } catch (err) {
    rankingsRecalculated = false;
    rankingError = err instanceof Error ? err.message : String(err);
    assignedScoresRecalculated = false;
    assignedScoreError = rankingError;
    console.error(`[Review] 排名重算失败 exam=${params.examId} crop=${params.cropId}:`, err);
  }

  return {
    ok: true,
    cropId: params.cropId,
    status: disputed ? "disputed" : (scoreBreakdown.length >= reviewMode ? "reviewed" : "pending"),
    totalScore,
    disputed,
    disputeReason,
    reviewRound: finalReviewRound,
    finalScore,
    rankingsRecalculated,
    rankingError,
    assignedScoresRecalculated,
    assignedScoreError
  };
}

/**
 * 块内分段计分：只校验并写入本条分配覆盖的小题范围。
 * 口径（用户确认）：块分 = 各段分之和。
 * - 段分写到本段首题号的 question_scores，学生总分由 recomputeStudentTotals 自然汇总；
 * - 每段一条 review_scope_scores 记录，兼作“谁批了哪段”的状态与防重复依据；
 * - 该块所有覆盖本学生的分段都提交后，切块才置为已阅，否则保持 pending 供下一段老师领取。
 */
async function submitScopedCropScores(
  params: {
    examId: number;
    cropId: string;
    scores: ReviewSubmitScoreInput[];
    status?: string;
    userId: number;
    blockTotalScore?: number | null;
    isAdmin?: boolean;
  },
  ctx: {
    db: DbAdapter;
    crop: CropRow;
    scopeNumbers: number[];
    scopeMaxScore: number | null;
    allowHalf: number | null;
    fallbackStep: number;
    blockType: string;
  }
): Promise<ReviewSubmitResult> {
  const { db, crop } = ctx;
  const examId = params.examId;
  const studentId = crop.student_id;
  if (!studentId) throw new ReviewValidationError("该切块未关联学生，无法阅卷");

  if (!params.isAdmin && Number(crop.claimed_by ?? 0) !== Number(params.userId)) {
    throw new ReviewValidationError(
      crop.claimed_by == null
        ? "该试卷尚未领取，无法提交；请先从试卷池领取"
        : "该试卷已被其他教师领取，无法提交；请先从试卷池领取"
    );
  }

  const scopeSet = new Set(ctx.scopeNumbers.map((n) => Number(n)));
  const inScope = params.scores.filter((s) => scopeSet.has(Number(s.questionNumber)));
  if (inScope.length === 0) {
    throw new ReviewValidationError(`本次任务只包含第 ${ctx.scopeNumbers.join("、")} 题`);
  }

  const rangeMax = Number(ctx.scopeMaxScore ?? 0);
  if (!Number.isFinite(rangeMax) || rangeMax <= 0) {
    throw new ReviewValidationError("本次分配没有设置范围最高分，请联系年级主任重设");
  }

  const step = ctx.allowHalf === 1 ? 0.5 : ctx.allowHalf === 0 ? 1 : ctx.fallbackStep;
  const entered = inScope.map((item) => Number(item.score ?? 0));
  const sameScore = entered.every((value) => Math.abs(value - entered[0]) <= 1e-9);
  const rawTotal = params.blockTotalScore != null && params.blockTotalScore !== undefined
    ? Number(params.blockTotalScore)
    // 逐题界面会把同一个段分填到范围内每题，此时取该值而不是求和
    : (sameScore ? entered[0] : entered.reduce((sum, value) => sum + value, 0));
  if (!Number.isFinite(rawTotal) || rawTotal < -1e-9) throw new ReviewValidationError("分数无效");
  if (rawTotal > rangeMax + 1e-6) throw new ReviewValidationError(`本范围满分 ${rangeMax} 分，不能超出`);
  const rounded = roundScore(rawTotal);
  if (Math.abs(rounded - rangeMax) > 1e-9 && !isOnScoreStep(rounded, step)) {
    throw new ReviewValidationError(`分数须为 ${step} 分的整数倍，或本例满分 ${rangeMax} 分`);
  }

  const assignment = await db.get(
    `SELECT id FROM review_assignments
     WHERE exam_id = ? AND block_id = ? AND teacher_id = ? AND question_scope IS NOT NULL
     ORDER BY id LIMIT 1`,
    examId,
    crop.block_id ?? "",
    params.userId
  ) as { id: number } | undefined;
  if (!assignment) throw new ReviewValidationError("未找到本条批改范围，请刷新页面后重试");

  const blockId = crop.block_id ?? "";
  const scoreType = ctx.blockType === "objective" ? "objective" : "subjective";
  const now = databaseTimestamp();

  // 段分要落到本段每一道小题上（各题按自己的满分比例分摊），不再整段压在首题：
  // 这样逐题明细、知识点分析、错题统计看到的都是真实的小题得分。
  const scopeNumbers = [...new Set(ctx.scopeNumbers.map((n) => Number(n)))].sort((a, b) => a - b);
  const maxByQuestion = new Map<number, number>();
  if (scoreType === "objective") {
    const rows = await db.all(
      "SELECT question_number AS number, score FROM objective_questions WHERE block_id = ?",
      blockId
    ) as Array<{ number: number; score: number }>;
    for (const row of rows) maxByQuestion.set(Number(row.number), Number(row.score ?? 0));
  } else {
    const rows = await db.all(
      "SELECT number, score FROM subjective_questions WHERE block_id = ?",
      blockId
    ) as Array<{ number: number; score: number }>;
    for (const row of rows) maxByQuestion.set(Number(row.number), Number(row.score ?? 0));
  }
  const scopeItems: ReviewSubmitScoreInput[] = scopeNumbers.map((questionNumber) => ({ questionNumber, scoreType, score: 0 }));
  // 小题还没设分值（或部分为 0）时按本范围最高分均分，保证每题都有分可写
  const everyQuestionScored = scopeNumbers.every((number) => (maxByQuestion.get(number) ?? 0) > 0);
  if (!everyQuestionScored) {
    const even = roundScore(rangeMax / Math.max(1, scopeNumbers.length));
    for (const number of scopeNumbers) maxByQuestion.set(number, even > 0 ? even : rangeMax);
  }
  const perQuestionScores = (() => {
    // v86：段内逐题给分自洽时按老师填的分落库（同样避免「2/0 存成 1/1」）
    const enteredByNumber = new Map<number, number>();
    for (const item of inScope) enteredByNumber.set(Number(item.questionNumber), Number(item.score ?? 0));
    const faithful = faithfulPerQuestionScores(
      scopeNumbers.map((questionNumber) => ({
        questionNumber,
        scoreType,
        score: enteredByNumber.get(questionNumber) ?? 0
      })),
      rounded,
      maxByQuestion,
      step
    );
    if (faithful) return new Map(faithful.map((item) => [item.questionNumber, item.score]));
    return splitBlockTotal(
      rounded,
      scopeItems,
      maxByQuestion,
      rangeMax,
      step,
      everyQuestionScored ? "proportional" : "equal"
    );
  })();
  const upsertSQL = buildUpsertSQL(db.dialect, "question_scores",
    ["exam_id", "student_id", "question_number", "question_id", "block_id", "score", "max_score", "score_type", "manually_modified", "modified_by", "modified_at"],
    ["exam_id", "student_id", "question_number", "score_type"],
    ["score", "max_score", "block_id", "manually_modified", "modified_by", "modified_at"]);

  let finalStatus = "pending";
  let totalScore = rounded;

  await db.transaction(async (tx) => {
    const dup = await tx.get(
      "SELECT id, reviewer_id FROM review_scope_scores WHERE exam_id = ? AND student_id = ? AND block_id = ? AND assignment_id = ?",
      examId, studentId, blockId, assignment.id
    ) as { id: number; reviewer_id: number | null } | undefined;
    // v91：本人范围内的分数允许在本题块终评前改写自己的（打错一个数不该被永久锁死，
    // 也不该让老师在批改台里反复撞「已提交过」）。他人范围、已终评（reviewed）与
    // 回评轮次（review_round > 0）仍按原规则拒绝，改分走「回评复核」。
    const cropState = await tx.get(
      "SELECT status, review_round FROM answer_block_crops WHERE id = ?",
      params.cropId
    ) as { status: string | null; review_round: number | null } | undefined;
    const selfRewritable = Boolean(dup)
      && Number(dup!.reviewer_id) === params.userId
      && Number(cropState?.review_round ?? 0) === 0
      && cropState?.status !== "reviewed";
    if (dup && !selfRewritable) throw new ReviewValidationError("该范围的分数已提交过，如需修改请联系管理员");

    if (dup) {
      await tx.run(
        `UPDATE review_scope_scores
         SET crop_id = ?, question_scope = ?, score = ?, max_score = ?, reviewer_id = ?
         WHERE id = ?`,
        params.cropId, JSON.stringify(ctx.scopeNumbers), rounded, rangeMax, params.userId, dup.id
      );
    } else {
      await tx.run(
        `INSERT INTO review_scope_scores
           (exam_id, student_id, block_id, assignment_id, crop_id, question_scope, score, max_score, reviewer_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        examId, studentId, blockId, assignment.id, params.cropId,
        JSON.stringify(ctx.scopeNumbers), rounded, rangeMax, params.userId
      );
    }

    // 逐题写分：题号用本题真实题号，满分用本题卷面分值
    for (const questionNumber of scopeNumbers) {
      const score = perQuestionScores.get(questionNumber) ?? 0;
      await tx.run(
        upsertSQL,
        examId, studentId, questionNumber, null, blockId,
        score, maxByQuestion.get(questionNumber) ?? 0, scoreType, 1, params.userId, now
      );
    }

    const scopes = await tx.all(
      "SELECT id, assigned_student_ids FROM review_assignments WHERE exam_id = ? AND block_id = ? AND question_scope IS NOT NULL",
      examId, blockId
    ) as Array<{ id: number; assigned_student_ids: string | null }>;
    const mine = scopes.filter((row) => {
      const raw = row.assigned_student_ids;
      if (!raw) return true;
      try {
        const list = JSON.parse(raw) as Array<number | string>;
        return Array.isArray(list) && list.length > 0 ? list.map(Number).includes(studentId) : true;
      } catch {
        return true;
      }
    });
    const done = await tx.all(
      "SELECT assignment_id FROM review_scope_scores WHERE exam_id = ? AND student_id = ? AND block_id = ?",
      examId, studentId, blockId
    ) as Array<{ assignment_id: number }>;
    const doneIds = new Set(done.map((row) => Number(row.assignment_id)));
    const allDone = mine.length > 0 && mine.every((row) => doneIds.has(Number(row.id)));

    finalStatus = allDone ? (params.status ?? "reviewed") : "pending";
    await tx.run(
      "UPDATE answer_block_crops SET claimed_by = NULL, claimed_at = NULL, status = ?, reviewer_id = ?, reviewed_at = ? WHERE id = ?",
      finalStatus, params.userId, now, params.cropId
    );

    totalScore = await recomputeStudentTotals(tx, examId, studentId);
    await markScoreMutated(tx, examId, params.userId, "review_submit");
  });

  // 排名/赋分重算在事务外，失败时降级返回而不伪装成完全成功
  let rankingsRecalculated = true;
  let rankingError: string | undefined;
  let assignedScoresRecalculated = true;
  let assignedScoreError: string | undefined;
  try {
    const recalc = await recomputeExamRankings(db, examId);
    rankingsRecalculated = recalc.rankingsRecalculated;
    assignedScoresRecalculated = recalc.assignedScoresRecalculated;
    assignedScoreError = recalc.assignedScoreError;
  } catch (err) {
    rankingsRecalculated = false;
    assignedScoresRecalculated = false;
    rankingError = err instanceof Error ? err.message : String(err);
    assignedScoreError = rankingError;
    console.error(`[Review] 分段计分后排名重算失败 exam=${examId} crop=${params.cropId}:`, err);
  }

  return {
    ok: true,
    cropId: params.cropId,
    status: finalStatus,
    totalScore,
    reviewRound: 1,
    finalScore: rounded,
    rankingsRecalculated,
    rankingError,
    assignedScoresRecalculated,
    assignedScoreError
  };
}


/**
 * 无仲裁人时，把争议卷自动改派：
 *  1) 优先改派给「已分配本题块且尚未评过该生」的教师（工作量均衡，追加其待批队列 auto_assigned=1）；
 *  2) 兜底：若本题块已分配教师数不足（都已评过该生，无合格的新教师），自动把争议卷回退给
 *     「原老师」（最初评过该生的教师），不再限制其是否已评过 —— 这是一个自动过程，
 *     让原老师在争议卷上追加一轮复评以打破僵局。若连已分配教师都没有，则保持 disputed 进入人工争议池。
 */
async function autoAssignDisputedCrop(
  examId: number,
  blockId: string,
  cropId: string,
  excludeReviewerIds: Set<number>,
  db: DbAdapter
): Promise<void> {
  const config = await getBlockConfig(examId, blockId, "answer", 0, db);
  if (config.arbitratorId != null || config.autoReassignNoArb !== 1) return;

  const crop = await db.get(
    "SELECT student_id, score_breakdown FROM answer_block_crops WHERE id = ? AND exam_id = ?",
    cropId,
    examId
  ) as { student_id: number | null; score_breakdown: string | null } | undefined;
  if (!crop?.student_id) return;

  const assignments = await db.all(
    "SELECT id, teacher_id, assigned_student_ids, auto_assigned FROM review_assignments WHERE exam_id = ? AND block_id = ?",
    examId,
    blockId
  ) as Array<{ id: number; teacher_id: number; assigned_student_ids: string | null; auto_assigned: number | null }>;

  // 优先：已分配本题块、未参与过本生评分、且未产生争议的教师（工作量均衡）
  const eligible = assignments.filter((a) => {
    if (excludeReviewerIds.has(a.teacher_id)) return false;
    const ids = a.assigned_student_ids ? (JSON.parse(a.assigned_student_ids) as number[]) : [];
    return !ids.includes(crop.student_id!);
  });

  let target: { id: number; teacher_id: number; assigned_student_ids: string | null; auto_assigned: number | null } | null =
    eligible.length > 0
      ? eligible.reduce((a, b) =>
          (JSON.parse(a.assigned_student_ids ?? "[]") as number[]).length <=
          (JSON.parse(b.assigned_student_ids ?? "[]") as number[]).length
            ? a
            : b
        )
      : null;

  // 兜底：本题块已分配教师不足（都已评过该生），自动回退给「原老师」（最初评过该生的教师）
  if (!target) {
    let originalTeacherId: number | null = null;
    try {
      const breakdown = crop.score_breakdown
        ? (JSON.parse(crop.score_breakdown) as Array<{ reviewerId: number }>)
        : [];
      if (breakdown.length > 0) originalTeacherId = breakdown[0].reviewerId;
    } catch {
      originalTeacherId = null;
    }
    // 若评分历史缺失，退而求其次：取最初（非自动改派）持有该生的分配教师
    if (originalTeacherId == null) {
      const orig = assignments.find((a) => {
        if (a.auto_assigned === 1) return false;
        const ids = a.assigned_student_ids ? (JSON.parse(a.assigned_student_ids) as number[]) : [];
        return ids.includes(crop.student_id!);
      });
      originalTeacherId = orig?.teacher_id ?? null;
    }
    if (originalTeacherId != null) {
      target = assignments.find((a) => a.teacher_id === originalTeacherId) ?? null;
    }
    // 仍无明确目标则落到工作量最轻的已分配教师，确保争议卷一定被回退而非滞留
    if (!target && assignments.length > 0) {
      target = assignments.reduce((a, b) =>
        (JSON.parse(a.assigned_student_ids ?? "[]") as number[]).length <=
        (JSON.parse(b.assigned_student_ids ?? "[]") as number[]).length
          ? a
          : b
      );
    }
  }

  if (!target) return; // 连已分配教师都没有 → 争议池兜底

  const existingIds = JSON.parse(target.assigned_student_ids ?? "[]") as number[];
  const ids = existingIds.includes(crop.student_id!)
    ? existingIds
    : [...existingIds, crop.student_id!];
  await db.run(
    "UPDATE review_assignments SET assigned_student_ids = ?, student_count = ?, auto_assigned = 1 WHERE id = ?",
    JSON.stringify(ids),
    ids.length,
    target.id
  );
}

/** 获取阅卷溯源数据 */
export async function getReviewTrace(
  examId: number,
  blockId: string | undefined,
  db: DbAdapter = getMysqlDb(),
  permittedBlockIds?: string[] | null,
  // 安全 B1：题块级 + 逐生切片级双重收口。溯源表比切块清单更敏感（全卷每题得分 + 评审人），
  // 但两者此前都只收到题块粒度，同块不同切片的学生的分数与轨迹照样读得到。
  assignedSlice?: { sql: string; params: unknown[] } | null
): Promise<ReviewTraceItem[]> {
  let query = `
    SELECT abc.id AS crop_id, abc.student_id, u.name AS student_name,
           u.student_number, abc.block_id, abc.block_title, abc.status,
           abc.score_breakdown, abc.final_score,
           arb.name AS resolved_by
    FROM answer_block_crops abc
    JOIN users u ON u.id = abc.student_id
    LEFT JOIN users arb ON arb.id = abc.final_score_by
    WHERE abc.exam_id = ? AND (${reviewUnitPredicate("abc")} OR abc.review_round > 0)
  `;
  const params: unknown[] = [examId];

  if (blockId) {
    query += " AND abc.block_id = ?";
    params.push(blockId);
  }
  // 安全 R03：题块级阅卷人的溯源只覆盖本人被分配的题块（空集合 = 无行）。
  if (permittedBlockIds) {
    if (permittedBlockIds.length === 0) return [];
    query += ` AND abc.block_id IN (${permittedBlockIds.map(() => "?").join(",")})`;
    params.push(...permittedBlockIds);
  }
  // 安全 B1：题块内再按逐生分配切片收口（同块不同教师的两半学生互相读不到分数与轨迹）
  if (assignedSlice) {
    query += ` AND ${assignedSlice.sql}`;
    params.push(...assignedSlice.params);
  }

  query += " ORDER BY u.student_number, abc.block_id";
  const rows = await db.all(query, ...params) as Array<{
    crop_id: string;
    student_id: number;
    student_name: string;
    student_number: string | null;
    block_title: string | null;
    status: string;
    score_breakdown: string | null;
    final_score: number | null;
    resolved_by: string | null;
  }>;

  // 批量解析评审人姓名，避免逐条查 users（N+1）
  const reviewerIds = new Set<number>();
  for (const row of rows) {
    if (!row.score_breakdown) continue;
    try {
      const breakdown = JSON.parse(row.score_breakdown) as Array<{ reviewerId?: number }>;
      for (const b of breakdown) if (typeof b.reviewerId === "number") reviewerIds.add(b.reviewerId);
    } catch { /* ignore malformed */ }
  }
  const reviewerNameById = new Map<number, string>();
  if (reviewerIds.size > 0) {
    const placeholders = Array.from(reviewerIds).map(() => "?").join(",");
    const reviewers = await db.all(
      `SELECT id, name FROM users WHERE id IN (${placeholders})`,
      ...Array.from(reviewerIds)
    ) as Array<{ id: number; name: string }>;
    for (const r of reviewers) reviewerNameById.set(r.id, r.name);
  }

  return rows.map((row) => {
    let rounds: ReviewRoundDetail[] = [];
    if (row.score_breakdown) {
      try {
        const breakdown = JSON.parse(row.score_breakdown) as Array<{
          round: number; reviewerId: number; score: number; reviewedAt: string;
        }>;
        rounds = breakdown.map((b) => ({
          round: b.round,
          reviewerId: b.reviewerId,
          reviewerName: reviewerNameById.get(b.reviewerId) ?? `教师${b.reviewerId}`,
          score: b.score,
          reviewedAt: b.reviewedAt
        }));
      } catch { /* ignore */ }
    }

    return {
      cropId: row.crop_id,
      studentId: row.student_id,
      studentName: row.student_name,
      studentNumber: row.student_number ?? "",
      blockTitle: row.block_title ?? "",
      rounds,
      finalScore: row.final_score,
      resolvedBy: row.resolved_by,
      status: row.status
    };
  });
}
