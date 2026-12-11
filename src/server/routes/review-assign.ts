/**
 * 阅卷任务分配 API
 * 挂载点: /api/review-assign
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { requirePermission } from "../middleware/auth";
import { PERMISSIONS } from "../auth/permissions";
import { requireExamAccess } from "../../apps/answer-card/server/middleware";
import { isTeacherPermittedForExam } from "../../apps/answer-card/server/middleware";
import { subjectMatches } from "../../shared/subjectAlias";
import { optionalPositiveNumber } from "../../apps/answer-card/server/helpers";
import { getMysqlDb } from "../db";
import {
  getAssignmentsByBlock,
  getAssignmentsByTeacher,
  getAvailableBlocksForTeacher,
  createAssignments,
  deleteAssignment
} from "../services/ReviewAssignmentService";

const router = Router();

/** 阅卷分配仅限学年主任（grade_leader）或管理员；普通教师不得创建/删除分配。 */
function requireGradeLeaderOrAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = (req as any).user as { role_id?: number; role_name?: string; teacher_role?: string | null } | undefined;
  if (!user) {
    res.status(401).json({ ok: false, error: "未登录" });
    return;
  }
  const isAdmin = user.role_id === 1;
  const isGradeLeader = user.role_name === "teacher" && user.teacher_role === "grade_leader";
  if (!isAdmin && !isGradeLeader) {
    res.status(403).json({ ok: false, error: "仅学年主任或管理员可执行阅卷分配" });
    return;
  }
  next();
}

// GET /api/review-assign/exams/:examId/eligible-teachers — 可分配教师列表（同科同年级 + 权限矩阵内）
router.get(
  "/exams/:examId/eligible-teachers",
  requireExamAccess,
  requirePermission(PERMISSIONS.GRADE_READ),
  requireGradeLeaderOrAdmin,
  async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const db = getMysqlDb();
      const exam = await db.get("SELECT subject, grade_id FROM exams WHERE id = ?", examId) as { subject: string | null; grade_id: number | null } | undefined;
      if (!exam) return res.status(404).json({ ok: false, error: "考试不存在" });

      // users 表没有 grade_id 列，年级过滤须经 teacher_classes → classes.grade_id；
      // 未绑定班级的教师不参与年级过滤（保持向后兼容）。
      //
      // 学科匹配放在 JS 里做：考试表存英文代码（physics / wuli），教师账号存中文（物理），
      // 直接写进 SQL 的 `u.subject = ?` 会把所有人筛没。归一规则见 shared/subjectAlias。
      const rows = await db.all(
        `SELECT u.id, u.name, u.subject
         FROM users u
         WHERE u.role_id = 2
           AND COALESCE(u.is_active, 1) = 1
           ${exam.grade_id !== null
             ? "AND (NOT EXISTS (SELECT 1 FROM teacher_classes tc WHERE tc.teacher_id = u.id) OR EXISTS (SELECT 1 FROM teacher_classes tc2 JOIN classes c2 ON c2.id = tc2.class_id WHERE tc2.teacher_id = u.id AND c2.grade_id = ?))"
             : ""}
         ORDER BY u.name`,
        ...(exam.grade_id !== null ? [exam.grade_id] : [])
      );

      // #24: 分配与权限矩阵绑定 —— 仅显示授权矩阵内可被分配（can_assign）的教师
      const permitted: Array<{ id: number; name: string; subject: string | null }> = [];
      for (const row of rows as Array<{ id: number; name: string; subject: string | null }>) {
        if (!subjectMatches(exam.subject, row.subject)) continue;
        if (await isTeacherPermittedForExam(examId, row.id, "can_assign")) permitted.push(row);
      }
      res.json({ ok: true, data: permitted });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// GET /api/review-assign/exams/:examId/blocks/:blockId — 获取题块分配列表
router.get(
  "/exams/:examId/blocks/:blockId",
  requireExamAccess,
  requirePermission(PERMISSIONS.GRADE_READ),
  async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const blockId = String(req.params.blockId ?? "");
      const assignments = await getAssignmentsByBlock(examId, blockId);
      res.json({ ok: true, data: assignments });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// GET /api/review-assign/exams/:examId/teachers/me/blocks — 教师查看自己可选块
router.get(
  "/exams/:examId/teachers/me/blocks",
  requireExamAccess,
  requirePermission(PERMISSIONS.GRADE_READ),
  async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const teacherId = (req as any).user?.id;
      if (!teacherId) return res.status(401).json({ ok: false, error: "未登录" });

      // 传入真实 user 身份：特权阅卷人（管理员/学年主任）不参与题块过滤，全部可见
      const blocks = await getAvailableBlocksForTeacher(examId, teacherId, undefined, (req as any).user);
      res.json({ ok: true, data: blocks });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// GET /api/review-assign/exams/:examId/blocks/:blockId/questions — 块内小题清单（题号+分值）
// 分配界面用它把「批改范围」缩小到具体小题，并按所选题目给出默认最高分。
router.get(
  "/exams/:examId/blocks/:blockId/questions",
  requireExamAccess,
  requirePermission(PERMISSIONS.GRADE_READ),
  async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const blockId = String(req.params.blockId ?? "");
      const db = getMysqlDb();
      const rows: Array<{ number: number; score: number | null }> = [];

      // 主观块（subj_*）：subjective_questions.number / score
      const subj = await db.all(
        "SELECT number, score FROM subjective_questions WHERE block_id = ? ORDER BY number",
        blockId
      ) as Array<{ number: number; score: number | null }>;
      rows.push(...subj.map((r) => ({ number: Number(r.number), score: r.score === null ? null : Number(r.score) })));

      // 客观块（obj_*）：objective_questions.question_number / score
      if (rows.length === 0) {
        const obj = await db.all(
          "SELECT question_number, score FROM objective_questions WHERE block_id = ? ORDER BY question_number",
          blockId
        ) as Array<{ question_number: number; score: number | null }>;
        rows.push(...obj.map((r) => ({ number: Number(r.question_number), score: r.score === null ? null : Number(r.score) })));
      }

      // 兜底：题目表里没有（老卡/跨源），用切块里记录的题号
      if (rows.length === 0) {
        const crops = await db.all(
          "SELECT question_numbers FROM answer_block_crops WHERE exam_id = ? AND block_id = ?",
          examId, blockId
        ) as Array<{ question_numbers: string | null }>;
        const set = new Set<number>();
        for (const crop of crops) {
          if (!crop.question_numbers) continue;
          try {
            for (const v of JSON.parse(crop.question_numbers) as unknown[]) {
              const n = Number(v);
              if (Number.isFinite(n)) set.add(n);
            }
          } catch { /* 脏数据忽略 */ }
        }
        for (const n of Array.from(set).sort((a, b) => a - b)) rows.push({ number: n, score: null });
      }

      const totalScore = rows.reduce((sum, r) => sum + (r.score ?? 0), 0);
      res.json({ ok: true, data: { blockId, questions: rows, totalScore } });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// POST /api/review-assign/exams/:examId/blocks/:blockId — 创建分配（年级组长）
router.post(
  "/exams/:examId/blocks/:blockId",
  requireExamAccess,
  requirePermission(PERMISSIONS.REVIEW_ASSIGN),
  requireGradeLeaderOrAdmin,
  async (req, res) => {
    try {
      const examId = Number(req.params.examId);
      const { teacherCounts } = req.body;
      if (!teacherCounts || typeof teacherCounts !== "object") {
        return res.status(400).json({ ok: false, error: "teacherCounts 必填，格式: {teacherId: count}" });
      }
      const db = getMysqlDb();

      const map = new Map<number, number>();
      for (const [key, val] of Object.entries(teacherCounts)) {
        const teacherId = Number(key);
        const count = Number(val);
        if (!Number.isInteger(teacherId) || teacherId <= 0 || !Number.isInteger(count) || count <= 0) {
          return res.status(400).json({ ok: false, error: `无效的分配参数: ${key}=${val}` });
        }
        map.set(teacherId, count);
      }
      // 校验教师存在且为教师角色（防止外键 500 / 误把学生 ID 当作阅卷教师）
      const teacherIds = Array.from(map.keys());
      const teacherRows = await db.all(
        `SELECT id FROM users WHERE id IN (${teacherIds.map(() => "?").join(",")}) AND role_id = 2`,
        ...teacherIds
      ) as Array<{ id: number }>;
      if (teacherRows.length !== teacherIds.length) {
        return res.status(400).json({ ok: false, error: "分配列表包含不存在的教师" });
      }

      // #24: 分配与权限矩阵绑定 —— 目标教师必须在授权矩阵内（can_assign），否则拒绝
      const denied: number[] = [];
      for (const id of teacherIds) {
        if (!(await isTeacherPermittedForExam(examId, id, "can_assign"))) denied.push(id);
      }
      if (denied.length > 0) {
        return res.status(403).json({
          ok: false,
          error: `以下教师不在授权矩阵内（无 can_assign 权限），不可分配阅卷任务: ${denied.join(", ")}`
        });
      }

      const userId = (req as any).user?.id;
      // 块内批改范围：给了 questionScope 就把这条分配缩小到指定小题，
      // 并可自带最高分与「是否允许 0.5」，阅卷面板据此限制打分。
      const rawScope = req.body?.questionScope;
      let questionScope: number[] | null = null;
      if (Array.isArray(rawScope)) {
        const nums = rawScope.map((v) => Number(v)).filter((v) => Number.isFinite(v));
        questionScope = nums.length > 0 ? Array.from(new Set(nums)).sort((a, b) => a - b) : null;
      }
      const rawMax = Number(req.body?.maxScore);
      const maxScore = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : null;
      const allowHalfRaw = req.body?.allowHalf;
      const allowHalf = allowHalfRaw === true || allowHalfRaw === 1
        ? 1
        : allowHalfRaw === false || allowHalfRaw === 0
          ? 0
          : null;

      const assignments = await createAssignments(
        examId, String(req.params.blockId ?? ""), map, userId, undefined,
        { questionScope, maxScore, allowHalf }
      );
      res.json({ ok: true, data: assignments });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// DELETE /api/review-assign/:id — 删除分配
router.delete(
  "/:id",
  requirePermission(PERMISSIONS.REVIEW_ASSIGN),
  requireGradeLeaderOrAdmin,
  async (req, res) => {
    try {
      await deleteAssignment(Number(req.params.id));
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

export default router;
