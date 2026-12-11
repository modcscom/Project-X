import { reviewUnitPredicate } from "../services/essayReview";
/**
 * 网上阅卷 API
 * 挂载点: /api/review
 */
import { Router, type Request } from "express";
import { requirePermission } from "../middleware/auth";
import { PERMISSIONS, userHasPermission } from "../auth/permissions";
import { requireExamAccess, requireGradingScope, getPermittedBlocks } from "../../apps/answer-card/server/middleware";
import { optionalPositiveNumber } from "../../apps/answer-card/server/helpers";
import {
  listReviewBlockCropItems,
  listReviewBlocks,
  submitReviewCropScores,
  ReviewValidationError
} from "../services/ReviewService";
import { getReviewTrace } from "../services/ReviewService";
import { listRecheckItems, submitReviewRecheck } from "../services/ReviewRecheckService";
import { getExamReviewProgress } from "../services/ReviewProgressService";
import { buildAssignedSliceClause, type AssignedSliceClause } from "../services/ReviewPoolService";
import { applyScopeOverrides, getScopeOverrides } from "../services/ReviewScopeOverride";
import type { ReviewSubmitScoreInput } from "../../shared/types";
import { getMysqlDb } from "../db";

const router = Router();

/** 阅卷组长口径：持 review:assign，或学年主任（与网阅提交里「可代交」的判定一致）。 */
function isReviewLeader(user: Request["user"]): boolean {
  if (!user) return false;
  if (user.teacher_role === "grade_leader") return true;
  return userHasPermission(user, PERMISSIONS.REVIEW_ASSIGN);
}

/**
 * 当前调用者在这些题块内的逐生切片条件（PR #312 评审 B1）。
 *
 * `permitted === null` 表示 `getPermittedBlocks` 判定的「整场不受题块限制」（管理员 /
 * 学年主任 / 没有权限矩阵），这类账号本来就读全卷，不额外收口；本地模式未强制鉴权时
 * 也没有 `req.user`，同样返回 null 保持既有行为。
 */
async function assignedSliceFor(
  user: Request["user"],
  examId: number,
  blockIds: string[] | null
): Promise<AssignedSliceClause | null> {
  if (!user || !blockIds) return null;
  return buildAssignedSliceClause(examId, Number(user.id), blockIds);
}

// GET /api/review/my-exams — 教师有哪些考试有待阅任务
router.get("/my-exams", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ ok: false, error: "未登录" });

    // 修复：原先 LEFT JOIN 后对 ra.student_count 做 SUM 会按切块行数重复放大。
    // 改为按分配行聚合，已阅数用每块的子查询精确统计。
    const rows = await getMysqlDb().all(
      `SELECT examId, totalCount,
              CASE WHEN rawPending < 0 THEN 0 ELSE rawPending END AS pendingCount
       FROM (
         SELECT ra.exam_id AS examId,
                SUM(ra.student_count) AS totalCount,
                SUM(ra.student_count) - SUM(COALESCE((
                  SELECT COUNT(*)
                  FROM answer_block_crops abc2
                  WHERE abc2.exam_id = ra.exam_id
                    AND abc2.block_id = ra.block_id
                    AND abc2.status = 'reviewed'
                    AND abc2.reviewer_id = ? AND ${reviewUnitPredicate("abc2")}
                ), 0)) AS rawPending
         FROM review_assignments ra
         WHERE ra.teacher_id = ?
         GROUP BY ra.exam_id
       ) t`,
      userId, userId
    );

    res.json({ ok: true, data: rows });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get("/exams/:examId/blocks", requireExamAccess, async (req, res, next) => {
  try {
    const examId = Number(req.params.examId);
    if (!Number.isFinite(examId)) {
      res.status(400).json({ message: "Invalid examId" });
      return;
    }
    // 安全 R03：`requireExamAccess` 只判定「能否看到这场考试」，题块级阅卷人因此能
    // 列出全卷题块与每题统计。读取侧按 `getPermittedBlocks` 收敛（null = 不受限）。
    const blocks = await listReviewBlocks(examId, getMysqlDb(), await getPermittedBlocks(req.user, examId));
    res.json({ examId, blocks });
  } catch (error) {
    next(error);
  }
});

router.get("/exams/:examId/block-crops", requireExamAccess, async (req, res, next) => {
  try {
    const examId = Number(req.params.examId);
    if (!Number.isFinite(examId)) {
      res.status(400).json({ message: "Invalid examId" });
      return;
    }
    const blockId = typeof req.query.blockId === "string" ? req.query.blockId.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const classId = optionalPositiveNumber(req.query.classId);
    // 安全 R03：切块清单含学生姓名/学号与答案图，题块级阅卷人只能读本人题块；
    // 显式请求了越权题块时直接 403（而非静默返回空列表，避免前端误判「无待阅」）。
    const permitted = await getPermittedBlocks(req.user, examId);
    if (permitted && blockId && !permitted.includes(blockId)) {
      res.status(403).json({ message: `权限不足：未获分配题块 ${blockId}` });
      return;
    }
    // 安全 B1：题块内按逐生分配再切一刀，清单口径与领取/原图三处对齐
    const slice = await assignedSliceFor(req.user, examId, blockId && permitted ? [blockId] : permitted);
    const rows = await listReviewBlockCropItems({
      examId,
      blockId: blockId || undefined,
      blockIds: permitted ?? undefined,
      classId: classId ?? undefined,
      status: status || undefined,
      assignedSlice: slice
    });
    // 分配缩小到块内小题时，把范围/满分/半分带到清单（原图与阅卷面板同一口径）
    if (req.user?.id) {
      applyScopeOverrides(rows, await getScopeOverrides(examId, Number(req.user.id)));
    }
    res.json({ examId, rows });
  } catch (error) {
    next(error);
  }
});

router.post(
  "/exams/:examId/block-crops/:cropId/submit",
  requireExamAccess,
  requirePermission(PERMISSIONS.REVIEW_GRADE),
  requireGradingScope,
  async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      const cropId = String(req.params.cropId ?? "").trim();
      if (!Number.isFinite(examId) || !cropId) {
        res.status(400).json({ message: "参数无效" });
        return;
      }

      const scores = req.body?.scores as ReviewSubmitScoreInput[] | undefined;
      if (!Array.isArray(scores) || scores.length === 0) {
        res.status(400).json({ message: "请提供分数数据" });
        return;
      }

      const rawStatus = typeof req.body?.status === "string" ? req.body.status.trim() : "";
      let status: string | undefined;
      if (rawStatus === "") {
        status = undefined; // 未提供 → 服务层回退 "reviewed"（保持向后兼容）
      } else if (rawStatus === "draft" || rawStatus === "submitted" || rawStatus === "reviewed" || rawStatus === "disputed") {
        status = rawStatus;
      } else {
        throw new ReviewValidationError(`非法的 status 值: ${rawStatus}`);
      }
      const blockTotalScore =
        typeof req.body?.blockTotalScore === "number" ? req.body.blockTotalScore : undefined;
      const user = (req as any).user as { role_id?: number; role_name?: string; teacher_role?: string | null };
      const isAdmin = user?.role_id === 1;
      const isGradeLeader = user?.role_name === "teacher" && user?.teacher_role === "grade_leader";
      const result = await submitReviewCropScores({
        examId,
        cropId,
        scores,
        status,
        blockTotalScore,
        userId: req.user!.id,
        // 管理员与学年主任均可代交/强制处理他人已领取的试卷
        isAdmin: isAdmin || isGradeLeader
      });
      res.json(result);
    } catch (error) {
      if (error instanceof ReviewValidationError) {
        res.status(422).json({ message: error.message });
        return;
      }
      if (error instanceof Error && /不存在|未关联/.test(error.message)) {
        res.status(404).json({ message: error.message });
        return;
      }
      next(error);
    }
  }
);

// GET /api/review/exams/:examId/progress — 按题块（× 教师）的批阅进度
router.get("/exams/:examId/progress", requireExamAccess, async (req, res, next) => {
  try {
    const examId = Number(req.params.examId);
    if (!Number.isFinite(examId)) {
      res.status(400).json({ message: "Invalid examId" });
      return;
    }
    const permitted = await getPermittedBlocks(req.user, examId);
    const data = await getExamReviewProgress({
      examId,
      userId: Number(req.user!.id),
      // 只有持 review:assign 的阅卷组长/管理员能看「每位教师」的明细；
      // 普通教师即使能看整卷（permitted=null）也只看到自己的那一行。
      canSeeTeachers: isReviewLeader(req.user),
      blockIds: permitted
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/review/exams/:examId/recheck/crops — 回评候选（已批完的切片）
 * 教师默认只看自己批过的；持 review:assign（组长/管理员）可看全部。
 */
router.get("/exams/:examId/recheck/crops", requireExamAccess, async (req, res, next) => {
  try {
    const examId = Number(req.params.examId);
    if (!Number.isFinite(examId)) {
      res.status(400).json({ message: "Invalid examId" });
      return;
    }
    const blockId = typeof req.query.blockId === "string" ? req.query.blockId.trim() : "";
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    const mineOnly = String(req.query.mine ?? "1") !== "0";
    const canSeeOthers = isReviewLeader(req.user);
    const rows = await listRecheckItems({
      examId,
      blockId: blockId || undefined,
      teacherId: mineOnly && !canSeeOthers ? Number(req.user!.id) : null,
      studentKeyword: keyword || undefined
    });
    res.json({ ok: true, rows, canRecheckOthers: canSeeOthers });
  } catch (err: any) {
    res.status(500).json({ message: err?.message ?? "读取回评列表失败" });
  }
});

/**
 * POST /api/review/exams/:examId/recheck/:cropId — 提交回评
 * body: { scores?: [{questionNumber,score,scoreType,maxScore}], blockTotalScore?, reason? }
 */
router.post(
  "/exams/:examId/recheck/:cropId",
  requireExamAccess,
  requirePermission(PERMISSIONS.REVIEW_RECHECK),
  async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      const cropId = String(req.params.cropId ?? "").trim();
      if (!Number.isFinite(examId) || !cropId) {
        res.status(400).json({ message: "参数无效" });
        return;
      }
      const scores = Array.isArray(req.body?.scores) ? req.body.scores as ReviewSubmitScoreInput[] : [];
      const blockTotalScore = typeof req.body?.blockTotalScore === "number" ? req.body.blockTotalScore : undefined;
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 200) : "";
      if (scores.length === 0 && blockTotalScore == null) {
        res.status(400).json({ message: "请提供分数数据" });
        return;
      }
      const canRecheckOthers = isReviewLeader(req.user);
      const result = await submitReviewRecheck({
        examId,
        cropId,
        scores,
        blockTotalScore,
        reason,
        userId: Number(req.user!.id),
        canRecheckOthers
      });
      res.json({ ok: true, data: result });
    } catch (error) {
      if (error instanceof ReviewValidationError) {
        res.status(422).json({ message: error.message });
        return;
      }
      next(error);
    }
  }
);

// GET /api/review/exams/:examId/trace — 阅卷溯源
router.get("/exams/:examId/trace", requireExamAccess, async (req, res, next) => {
  try {
    const examId = Number(req.params.examId);
    if (!Number.isFinite(examId)) {
      res.status(400).json({ message: "Invalid examId" });
      return;
    }
    const blockId = typeof req.query.blockId === "string" ? req.query.blockId : undefined;
    // 安全 R03：溯源表暴露全卷每题得分与评审人，同样按题块范围收敛。
    const permitted = await getPermittedBlocks(req.user, examId);
    if (permitted && blockId && !permitted.includes(blockId)) {
      res.status(403).json({ message: `权限不足：未获分配题块 ${blockId}` });
      return;
    }
    const trace = await getReviewTrace(
      examId,
      blockId,
      getMysqlDb(),
      permitted,
      // 安全 B1：溯源比清单更敏感（每题得分 + 评审人 + 学号），同样要收到逐生切片
      await assignedSliceFor(req.user, examId, blockId && permitted ? [blockId] : permitted)
    );
    res.json({ ok: true, data: trace });
  } catch (error) {
    next(error);
  }
});

/** v83：扫描原卷、异常卷与未批完试卷管理。默认管理员，教师须单独授予 scan:manage。 */
const scanManage = requirePermission(PERMISSIONS.SCAN_MANAGE);
router.use("/exams/:examId/papers", scanManage, requireExamAccess);

function validStudentIds(body: unknown): number[] {
  const raw = (body as { studentIds?: unknown })?.studentIds;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 1000);
}

router.get("/exams/:examId/papers", async (req, res, next) => {
  try {
    const db = getMysqlDb();
    const examId = Number(req.params.examId);
    const exam = await db.get<{ id: number; card_id: string }>("SELECT id, card_id FROM exams WHERE id = ?", examId);
    if (!exam) { res.status(404).json({ message: "考试不存在" }); return; }
    const [students, submissions, crops, issues] = await Promise.all([
      db.all<any>(`SELECT ep.student_id, u.name, u.student_number,
        COALESCE(GROUP_CONCAT(DISTINCT c.name), '') AS class_name
        FROM exam_participants ep JOIN users u ON u.id = ep.student_id
        LEFT JOIN exam_class_memberships ecm ON ecm.exam_id = ep.exam_id AND ecm.student_id = ep.student_id
        LEFT JOIN classes c ON c.id = ecm.class_id
        WHERE ep.exam_id = ? GROUP BY ep.student_id, u.name, u.student_number ORDER BY u.student_number`, examId),
      db.all<any>("SELECT session_id, group_id, student_number, state, pages_json, result_json FROM scanner_submissions WHERE exam_id = ? AND state NOT IN ('superseded','discarded')", examId),
      db.all<any>("SELECT student_id, status, COUNT(*) AS count FROM answer_block_crops WHERE exam_id = ? GROUP BY student_id, status", examId),
      db.all<any>("SELECT * FROM exam_paper_issues WHERE exam_id = ?", examId),
    ]);
    const submissionMap = new Map<string, any[]>();
    for (const row of submissions) {
      const list = submissionMap.get(String(row.student_number)) ?? [];
      list.push(row); submissionMap.set(String(row.student_number), list);
    }
    const cropMap = new Map<number, { total: number; reviewed: number }>();
    for (const row of crops) {
      const sid = Number(row.student_id);
      const value = cropMap.get(sid) ?? { total: 0, reviewed: 0 };
      value.total += Number(row.count);
      if (String(row.status) === "reviewed") value.reviewed += Number(row.count);
      cropMap.set(sid, value);
    }
    const issueMap = new Map(issues.map((row: any) => [Number(row.student_id), row]));
    const recordIds = submissions.flatMap((row: any) => {
      try { return (JSON.parse(row.pages_json || "[]") as any[]).map(p => String(p.recordId)); } catch { return []; }
    });
    const records = recordIds.length ? await db.all<any>(
      `SELECT id, ocr_status, ocr_error, page_num, side FROM twain_scan_records WHERE id IN (${recordIds.map(() => "?").join(",")})`, ...recordIds) : [];
    const recordMap = new Map(records.map((r: any) => [String(r.id), r]));
    const papers = students.map((student: any) => {
      const own = submissionMap.get(String(student.student_number)) ?? [];
      const pages: any[] = [];
      let reviewFlags = 0;
      for (const submission of own) {
        try {
          const result = JSON.parse(submission.result_json || "{}");
          reviewFlags += Number(result.needsReviewCount || 0);
        } catch { /* 原图仍可查看 */ }
        try {
          for (const page of JSON.parse(submission.pages_json || "[]") as any[]) {
            const record = recordMap.get(String(page.recordId));
            pages.push({ recordId: String(page.recordId), pageNum: Number(page.pageNum || 1), side: page.side === "back" ? "back" : "front",
              layoutPage: Number(page.layoutPage || page.pageNum || 1), ocrStatus: record?.ocr_status ?? "unknown", error: record?.ocr_error ?? null,
              imageUrl: `/api/scanner/upload/records/${encodeURIComponent(String(page.recordId))}/image` });
          }
        } catch { /* 保留该生的其它扫描页 */ }
      }
      pages.sort((a, b) => a.layoutPage - b.layoutPage);
      const crop = cropMap.get(Number(student.student_id)) ?? { total: 0, reviewed: 0 };
      const issue = issueMap.get(Number(student.student_id));
      const abnormal = own.some(s => ["conflict", "held", "roster"].includes(String(s.state))) || pages.some(p => p.error || ["failed", "error", "pending"].includes(p.ocrStatus)) || reviewFlags > 0;
      return { studentId: Number(student.student_id), name: student.name, studentNumber: student.student_number,
        className: student.class_name || "未分班", scanState: pages.length ? (abnormal ? "abnormal" : "scanned") : "missing",
        pageCount: pages.length, pages, reviewFlags, cropTotal: crop.total, reviewed: crop.reviewed,
        pending: Math.max(0, crop.total - crop.reviewed), issue: issue ? { type: issue.issue_type, note: issue.note, status: issue.status,
          resolution: issue.resolution, createdAt: issue.created_at, resolvedAt: issue.resolved_at } : null };
    });
    res.json({ ok: true, examId, papers, summary: { total: papers.length, missing: papers.filter(p => p.scanState === "missing").length,
      abnormal: papers.filter(p => p.scanState === "abnormal" || p.issue?.status === "open").length,
      unfinished: papers.filter(p => p.pending > 0).length, finished: papers.filter(p => p.cropTotal > 0 && p.pending === 0).length } });
  } catch (error) { next(error); }
});

/** 批量释放/退回：只处理尚未批完的切块，绝不清空已阅成绩。 */
router.post("/exams/:examId/papers/batch", async (req, res, next) => {
  try {
    const db = getMysqlDb(); const examId = Number(req.params.examId);
    const studentIds = validStudentIds(req.body);
    const action = String(req.body?.action ?? "");
    if (!studentIds.length || !["release", "reset"].includes(action)) { res.status(400).json({ message: "请选择学生及有效操作" }); return; }
    const placeholders = studentIds.map(() => "?").join(",");
    const pending = await db.all<any>(`SELECT id FROM answer_block_crops WHERE exam_id = ? AND student_id IN (${placeholders}) AND status <> 'reviewed'`, examId, ...studentIds);
    if (!pending.length) { res.json({ ok: true, affected: 0, message: "所选试卷没有未批完切块，已批成绩未改动" }); return; }
    const cropIds = pending.map(row => String(row.id)); const marks = cropIds.map(() => "?").join(",");
    await db.transaction(async tx => {
      if (action === "release") {
        await tx.run(`UPDATE answer_block_crops SET claimed_by = NULL, claimed_at = NULL, status = CASE WHEN status = 'claimed' THEN 'ready' ELSE status END WHERE id IN (${marks})`, ...cropIds);
      } else {
        await tx.run(`UPDATE answer_block_crops SET status = 'ready', claimed_by = NULL, claimed_at = NULL, reviewer_id = NULL, reviewed_at = NULL, final_score = NULL WHERE id IN (${marks})`, ...cropIds);
        await tx.run(`DELETE FROM review_scope_scores WHERE exam_id = ? AND crop_id IN (${marks})`, examId, ...cropIds);
      }
    });
    res.json({ ok: true, affected: cropIds.length });
  } catch (error) { next(error); }
});

router.post("/exams/:examId/papers/issues", async (req, res, next) => {
  try {
    const db = getMysqlDb(); const examId = Number(req.params.examId); const studentIds = validStudentIds(req.body);
    const action = String(req.body?.action ?? "mark");
    if (!studentIds.length || !["mark", "resolve", "reopen"].includes(action)) { res.status(400).json({ message: "请选择学生及有效操作" }); return; }
    const allowed = new Set(["scan_blur", "missing_page", "wrong_number", "recognition", "other"]);
    const type = allowed.has(String(req.body?.issueType)) ? String(req.body.issueType) : "other";
    const note = String(req.body?.note ?? "").trim().slice(0, 500);
    let affected = 0;
    await db.transaction(async tx => {
      for (const studentId of studentIds) {
        const old = await tx.get<any>("SELECT id FROM exam_paper_issues WHERE exam_id = ? AND student_id = ?", examId, studentId);
        if (action === "mark") {
          if (old) await tx.run("UPDATE exam_paper_issues SET issue_type = ?, note = ?, status = 'open', created_by = ?, created_at = CURRENT_TIMESTAMP, resolved_by = NULL, resolved_at = NULL, resolution = NULL WHERE id = ?", type, note, req.user?.id, old.id);
          else await tx.run("INSERT INTO exam_paper_issues (exam_id, student_id, issue_type, note, status, created_by) VALUES (?, ?, ?, ?, 'open', ?)", examId, studentId, type, note, req.user?.id);
        } else if (old) {
          if (action === "resolve") await tx.run("UPDATE exam_paper_issues SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP, resolution = ? WHERE id = ?", req.user?.id, note || "已处理", old.id);
          else await tx.run("UPDATE exam_paper_issues SET status = 'open', resolved_by = NULL, resolved_at = NULL, resolution = NULL WHERE id = ?", old.id);
        } else continue;
        affected++;
      }
    });
    res.json({ ok: true, affected });
  } catch (error) { next(error); }
});

export default router;

