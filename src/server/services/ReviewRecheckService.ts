/**
 * 回评（复核）服务 —— v82
 *
 * 与「初评」的区别：
 * - 初评走 submitReviewCropScores：领取 → 打分 → 按双评轮次汇总，禁止重复提交；
 * - 回评只针对**已批完**的切块（status=reviewed），由持 review:recheck 的账号
 *   （原批改人复查自己，或组长/管理员抽查他人）重新打分，直接覆盖为最终分，
 *   并把「原分 → 新分 + 理由」写进 review_rechecks 审计表。
 *
 * 回评不改 review_round：轮次用于双评聚合，回评是事后复核，掺进轮次会让
 * 后续争议判定把复核当成第三评。
 */
import { getMysqlDb, buildUpsertSQL } from "../db";
import type { DbAdapter } from "../db";
import { databaseTimestamp } from "../db/timestamp";
import { CardRepository } from "../repositories/CardRepository";
import { recomputeExamRankings, roundScore } from "./rankingUpdate";
import { markScoreMutated } from "./examPublishEvents";
import { getBlockConfig } from "./BlockGradingConfigService";
import { isGradingRevealStudentEnabled } from "./gradingVisibility";
import { objectiveQuestionDefinitions } from "../../shared/grading";
import { ReviewValidationError } from "./ReviewService";
import type { ReviewSubmitScoreInput } from "../../shared/types";

export interface RecheckItemRow {
  cropId: string;
  blockId: string | null;
  blockTitle: string | null;
  blockType: string | null;
  studentId: number | null;
  studentName: string | null;
  studentNumber: string | null;
  finalScore: number | null;
  status: string | null;
  reviewerId: number | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  questionScores: Record<string, number>;
  maxScores: Record<string, number>;
}

/** 列出某场考试已批完的切块，供回评挑选。teacherId 非空时只返回该教师批过的。 */
export async function listRecheckItems(params: {
  examId: number;
  blockId?: string;
  teacherId?: number | null;
  studentKeyword?: string;
  limit?: number;
}, db: DbAdapter = getMysqlDb()): Promise<RecheckItemRow[]> {
  // v88 阅卷匿名：姓名/考号不外发；匿名状态下按学生关键字检索也一并停用，
  // 否则用姓名/考号反查就能定位是哪一份卷子。
  const revealStudent = await isGradingRevealStudentEnabled(db);
  if (params.studentKeyword?.trim() && !revealStudent) return [];

  const conds: string[] = ["c.exam_id = ?", "c.status = 'reviewed'"];
  const args: unknown[] = [params.examId];
  if (params.blockId) { conds.push("c.block_id = ?"); args.push(params.blockId); }
  if (params.teacherId) { conds.push("c.reviewer_id = ?"); args.push(params.teacherId); }
  const kw = params.studentKeyword?.trim();
  if (kw) { conds.push("(u.name LIKE ? OR u.student_number LIKE ?)"); args.push(`%${kw}%`, `%${kw}%`); }
  const limit = Math.min(Math.max(Number(params.limit ?? 200), 1), 1000);

  const rows = await db.all(
    `SELECT c.id AS cropId, c.block_id AS blockId, c.block_type AS blockType,
            c.student_id AS studentId, c.final_score AS finalScore, c.status AS status,
            c.reviewer_id AS reviewerId, c.reviewed_at AS reviewedAt,
            u.name AS studentName, u.student_number AS studentNumber,
            rv.name AS reviewerName
     FROM answer_block_crops c
     LEFT JOIN users u ON u.id = c.student_id
     LEFT JOIN users rv ON rv.id = c.reviewer_id
     WHERE ${conds.join(" AND ")}
     ORDER BY c.block_id, u.student_number
     LIMIT ${limit}`,
    ...args
  ) as Array<Omit<RecheckItemRow, "blockTitle" | "questionScores" | "maxScores">>;

  if (rows.length === 0) return [];

  // 题块标题取自答题卡（考试 → card_id）
  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", params.examId) as { card_id: string | null } | undefined;
  const titleByBlock = new Map<string, string>();
  const maxByBlockQuestion = new Map<string, Map<string, number>>();
  if (exam?.card_id) {
    const card = await new CardRepository(db).findById(exam.card_id);
    for (const block of card?.bodyBlocks ?? []) {
      titleByBlock.set(block.id, block.title || block.id);
      const map = new Map<string, number>();
      if (block.type === "objective") {
        for (const def of objectiveQuestionDefinitions(block)) {
          map.set(String(def.questionNumber), Number(def.score ?? 0));
        }
      } else {
        for (const q of block.questions ?? []) {
          const num = typeof q.number === "number" ? q.number : parseInt(String(q.number), 10);
          if (Number.isFinite(num)) map.set(String(num), Number(q.score ?? 0));
        }
      }
      maxByBlockQuestion.set(block.id, map);
    }
  }

  // 逐题分数：回评界面要回显原分
  const cropIds = rows.map((r) => r.cropId);
  const qRows = await db.all(
    `SELECT block_id AS blockId, student_id AS studentId, question_number AS questionNumber, score
     FROM question_scores WHERE exam_id = ?`,
    params.examId
  ) as Array<{ blockId: string | null; studentId: number; questionNumber: number; score: number }>;
  const scoreIndex = new Map<string, Record<string, number>>();
  for (const q of qRows) {
    const key = `${q.blockId ?? ""}:${q.studentId}`;
    const bucket = scoreIndex.get(key) ?? {};
    bucket[String(q.questionNumber)] = Number(q.score ?? 0);
    scoreIndex.set(key, bucket);
  }

  return rows.map((row) => {
    const key = `${row.blockId ?? ""}:${row.studentId ?? 0}`;
    return {
      ...row,
      studentName: revealStudent ? row.studentName : null,
      studentNumber: revealStudent ? row.studentNumber : null,
      blockTitle: row.blockId ? titleByBlock.get(row.blockId) ?? row.blockId : null,
      questionScores: scoreIndex.get(key) ?? {},
      maxScores: Object.fromEntries(row.blockId ? maxByBlockQuestion.get(row.blockId) ?? [] : [])
    };
  });
}
export interface RecheckResult {
  cropId: string;
  oldScore: number | null;
  newScore: number;
  questionScores: Record<string, number>;
  totalScore: number;
  rankingsRecalculated: boolean;
  rankingError?: string;
}

/**
 * 提交回评。覆盖该切块的最终分与逐题分，写审计，重算学生总分与排名。
 */
export async function submitReviewRecheck(params: {
  examId: number;
  cropId: string;
  scores: ReviewSubmitScoreInput[];
  blockTotalScore?: number;
  reason?: string;
  userId: number;
  /** 管理员 / 阅卷组长可回评他人批过的卷；普通教师只能回评自己批的 */
  canRecheckOthers: boolean;
}, db: DbAdapter = getMysqlDb()): Promise<RecheckResult> {
  const crop = await db.get(
    "SELECT * FROM answer_block_crops WHERE id = ? AND exam_id = ?",
    params.cropId,
    params.examId
  ) as {
    id: string; exam_id: number; block_id: string | null; block_type: string | null;
    student_id: number | null; status: string | null; final_score: number | null;
    reviewer_id: number | null;
  } | undefined;
  if (!crop) throw new ReviewValidationError("作答切块不存在");
  if (!crop.student_id) throw new ReviewValidationError("该切块未关联学生，无法回评");
  if (crop.status !== "reviewed") {
    throw new ReviewValidationError("只有已批完的题块才能回评；未批完请走正常阅卷");
  }
  if (!params.canRecheckOthers && crop.reviewer_id !== params.userId) {
    throw new ReviewValidationError("该题块由其他教师批阅，您没有回评他人的权限");
  }

  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", params.examId) as { card_id: string | null } | undefined;
  if (!exam?.card_id) throw new ReviewValidationError("考试未关联答题卡");
  const card = await new CardRepository(db).findById(exam.card_id);
  if (!card) throw new ReviewValidationError("答题卡不存在");

  const blockId = crop.block_id ?? "";
  const block = card.bodyBlocks.find((b) => b.id === blockId);
  const maxByQuestion = new Map<number, number>();
  if (block?.type === "objective") {
    for (const def of objectiveQuestionDefinitions(block)) {
      if (Number(def.score ?? 0) > 0) maxByQuestion.set(Number(def.questionNumber), Number(def.score));
    }
  } else if (block) {
    for (const q of block.questions ?? []) {
      const num = typeof q.number === "number" ? q.number : parseInt(String(q.number), 10);
      const max = Number(q.score ?? 0);
      if (Number.isFinite(num) && max > 0) maxByQuestion.set(num, max);
    }
  }
  if (maxByQuestion.size === 0) throw new ReviewValidationError("题块内没有可评分的题目，无法回评");

  const maxBlockScore = Array.from(maxByQuestion.values()).reduce((a, b) => a + b, 0);
  const config = await getBlockConfig(params.examId, blockId, crop.block_type ?? "subjective", maxBlockScore, db);
  const step = config.hasHalfPoint ? 0.5 : 1;
  const isOnStep = (value: number) => Math.abs(value / step - Math.round(value / step)) < 1e-9;

  // 归一化：前端可只传题块总分，这里按比例拆到各题；也可逐题传
  let submitted: Array<{ questionNumber: number; score: number; maxScore: number; scoreType: string }>;
  if (params.blockTotalScore != null && Number.isFinite(Number(params.blockTotalScore))) {
    const total = Number(params.blockTotalScore);
    if (total < 0 || total > maxBlockScore + 1e-6) {
      throw new ReviewValidationError(`回评总分不能超过本题块满分 ${maxBlockScore}`);
    }
    if (Math.abs(total - maxBlockScore) > 1e-9 && !isOnStep(total)) {
      throw new ReviewValidationError(`回评总分必须是 ${step} 分的整数倍或题块满分 ${maxBlockScore}`);
    }
    const entries = Array.from(maxByQuestion.entries());
    let remaining = total;
    submitted = entries.map(([num, max], index) => {
      const isLast = index === entries.length - 1;
      // 非末题按满分比例下取整到步长，末题吃掉余数；都夹在 [0, max] 内
      const raw = isLast
        ? remaining
        : Math.floor(((max / maxBlockScore) * total) / step) * step;
      const score = Math.min(Math.max(roundScore(raw), 0), max);
      remaining = roundScore(remaining - score);
      return {
        questionNumber: num,
        score,
        maxScore: max,
        scoreType: block?.type === "objective" ? "objective" : "subjective"
      };
    });
  } else {
    if (params.scores.length === 0) throw new ReviewValidationError("请提供分数数据");
    const seen = new Set<number>();
    submitted = params.scores.map((item) => {
      const qNum = Number(item.questionNumber);
      const max = maxByQuestion.get(qNum);
      if (!Number.isFinite(qNum) || max == null) {
        throw new ReviewValidationError(`题号 ${item.questionNumber} 不在本题块范围内`);
      }
      if (seen.has(qNum)) throw new ReviewValidationError(`题号 ${qNum} 重复提交`);
      seen.add(qNum);
      const score = Number(item.score);
      if (!Number.isFinite(score)) throw new ReviewValidationError(`题号 ${qNum} 的分数不是有效数字`);
      if (score < 0 || score > max) throw new ReviewValidationError(`题号 ${qNum} 的分数 ${score} 超出范围 [0, ${max}]`);
      if (score !== max && !isOnStep(score)) {
        throw new ReviewValidationError(`第 ${qNum} 题得分须为 ${step} 分的整数倍或该题满分 ${max}`);
      }
      return {
        questionNumber: qNum,
        score: roundScore(score),
        maxScore: max,
        scoreType: block?.type === "objective" ? "objective" : "subjective"
      };
    });
  }

  const oldScore = crop.final_score == null ? null : Number(crop.final_score);
  const newScore = roundScore(submitted.reduce((sum, item) => sum + item.score, 0));
  const now = databaseTimestamp();

  const upsertCols = [
    "exam_id", "student_id", "question_number", "question_id", "block_id",
    "score", "max_score", "score_type", "manually_modified", "modified_by", "modified_at"
  ];
  const conflictCols = ["exam_id", "student_id", "question_number", "score_type"];
  const updateCols = ["score", "max_score", "manually_modified", "modified_by", "modified_at", "block_id"];
  const upsertSQL = buildUpsertSQL(db.dialect, "question_scores", upsertCols, conflictCols, updateCols);

  // 回评前的逐题原分（审计用）
  const beforeRows = await db.all(
    "SELECT question_number, score FROM question_scores WHERE exam_id = ? AND student_id = ? AND block_id = ?",
    params.examId,
    crop.student_id,
    blockId
  ) as Array<{ question_number: number; score: number }>;
  const oldQuestions = Object.fromEntries(beforeRows.map((r) => [String(r.question_number), Number(r.score ?? 0)]));
  const newQuestions = Object.fromEntries(submitted.map((item) => [String(item.questionNumber), item.score]));

  let totalScore = 0;
  await db.transaction(async (tx) => {
    for (const item of submitted) {
      await tx.run(
        upsertSQL,
        params.examId, crop.student_id, item.questionNumber, null, blockId,
        item.score, item.maxScore, item.scoreType, 1, params.userId, now
      );
    }
    await tx.run(
      `UPDATE answer_block_crops
       SET final_score = ?, status = 'reviewed', reviewer_id = ?, reviewed_at = ?,
           claimed_by = NULL, claimed_at = NULL
       WHERE id = ?`,
      newScore, params.userId, now, params.cropId
    );
    const rows = await tx.all(
      "SELECT score, score_type FROM question_scores WHERE exam_id = ? AND student_id = ?",
      params.examId, crop.student_id
    ) as Array<{ score: number; score_type: string }>;
    let objective = 0;
    let subjective = 0;
    for (const row of rows) {
      if (row.score_type === "objective") objective += Number(row.score ?? 0);
      else subjective += Number(row.score ?? 0);
    }
    objective = roundScore(objective);
    subjective = roundScore(subjective);
    totalScore = roundScore(objective + subjective);
    await tx.run(
      `UPDATE student_scores SET objective_score = ?, subjective_score = ?, total_score = ?
       WHERE exam_id = ? AND student_id = ?`,
      objective, subjective, totalScore, params.examId, crop.student_id
    );
    await tx.run(
      `INSERT INTO review_rechecks
         (exam_id, crop_id, student_id, block_id, reviewer_id, old_score, new_score, old_questions, new_questions, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params.examId, params.cropId, crop.student_id, blockId, params.userId,
      oldScore, newScore, JSON.stringify(oldQuestions), JSON.stringify(newQuestions),
      params.reason ?? "", now
    );
    await markScoreMutated(tx, params.examId, params.userId, "review_recheck");
  });

  let rankingsRecalculated = true;
  let rankingError: string | undefined;
  try {
    await recomputeExamRankings(db, params.examId);
  } catch (err: any) {
    rankingsRecalculated = false;
    rankingError = err?.message ?? String(err);
  }

  return {
    cropId: params.cropId,
    oldScore,
    newScore,
    questionScores: newQuestions,
    totalScore,
    rankingsRecalculated,
    rankingError
  };
}

