/**
 * 阅卷进度服务 —— v82
 *
 * 成熟网阅软件的标准视图：按「题块 × 教师」看批阅进度。
 * 教师看自己的进度与全场总量；管理员 / 阅卷组长（review:assign）可看每位教师的明细。
 */
import { getMysqlDb } from "../db";
import type { DbAdapter } from "../db";
import { CardRepository } from "../repositories/CardRepository";

export interface BlockProgressRow {
  blockId: string;
  blockTitle: string;
  blockType: string | null;
  total: number;
  pending: number;
  reviewed: number;
  disputed: number;
  unclaimed: number;
  percent: number;
  /** v91：题块被拆成小题范围分给不同教师时，total/reviewed 的单位是「范围」，不是「份」 */
  unitLabel: "份" | "范围";
  /** 该题块的分段分配量（各教师 student_count 之和） */
  scopeTotal: number;
  /** 已提交的范围数 */
  scopeReviewed: number;
  teachers: Array<{
    teacherId: number;
    teacherName: string;
    assigned: number;
    reviewed: number;
    pending: number;
    percent: number;
  }>;
  /** 当前调用者在该题块的待阅数（教师端首页直接用） */
  myPending: number;
  myReviewed: number;
}

export interface ExamReviewProgress {
  examId: number;
  examName: string;
  subject: string | null;
  status: string | null;
  totalCrops: number;
  reviewedCrops: number;
  percent: number;
  blocks: BlockProgressRow[];
}

export async function getExamReviewProgress(params: {
  examId: number;
  userId: number;
  /** true = 可看全部教师明细 */
  canSeeTeachers: boolean;
  blockIds?: string[] | null;
}, db: DbAdapter = getMysqlDb()): Promise<ExamReviewProgress> {
  const exam = await db.get(
    "SELECT id, name, subject, status, card_id FROM exams WHERE id = ?",
    params.examId
  ) as { id: number; name: string; subject: string | null; status: string | null; card_id: string | null } | undefined;
  if (!exam) throw new Error("考试不存在");

  const titleByBlock = new Map<string, string>();
  const typeByBlock = new Map<string, string>();
  if (exam.card_id) {
    const card = await new CardRepository(db).findById(exam.card_id);
    for (const block of card?.bodyBlocks ?? []) {
      titleByBlock.set(block.id, block.title || block.id);
      typeByBlock.set(block.id, block.type);
    }
  }

  const blockFilter = params.blockIds && params.blockIds.length > 0
    ? ` AND block_id IN (${params.blockIds.map(() => "?").join(",")})`
    : "";
  const blockArgs = params.blockIds && params.blockIds.length > 0 ? params.blockIds : [];

  // 题块总量与状态分布
  const cropRows = await db.all(
    `SELECT block_id AS blockId, status, COUNT(*) AS cnt
     FROM answer_block_crops
     WHERE exam_id = ?${blockFilter}
     GROUP BY block_id, status`,
    params.examId, ...blockArgs
  ) as Array<{ blockId: string | null; status: string | null; cnt: number }>;

  // 每个学生在该题块的切图数：整块批改时「已阅」按切图计，份额也必须按切图算，
  // 否则一份卷子扫描成两张图时会出现「已阅 2 / 分配 1（200%）」这种假超额。
  const cropCountRows = await db.all(
    `SELECT block_id AS blockId, student_id AS studentId, COUNT(*) AS cnt
     FROM answer_block_crops
     WHERE exam_id = ?${blockFilter}
     GROUP BY block_id, student_id`,
    params.examId, ...blockArgs
  ) as Array<{ blockId: string | null; studentId: number | null; cnt: number }>;
  const cropCountByBlockStudent = new Map<string, number>();
  const cropCountByBlock = new Map<string, number>();
  for (const row of cropCountRows) {
    const key = `${row.blockId ?? ""}:${Number(row.studentId ?? 0)}`;
    cropCountByBlockStudent.set(key, (cropCountByBlockStudent.get(key) ?? 0) + Number(row.cnt ?? 0));
    const blockKey = row.blockId ?? "";
    cropCountByBlock.set(blockKey, (cropCountByBlock.get(blockKey) ?? 0) + Number(row.cnt ?? 0));
  }

  // 分配量（按教师）：逐生分配时按「该生切图数」折算成与已阅同口径的份额
  const assignRows = await db.all(
    `SELECT ra.block_id AS blockId, ra.teacher_id AS teacherId, u.name AS teacherName,
            ra.student_count AS studentCount, ra.assigned_student_ids AS assignedStudentIds,
            ra.question_scope AS questionScope
     FROM review_assignments ra
     LEFT JOIN users u ON u.id = ra.teacher_id
     WHERE ra.exam_id = ?${params.blockIds && params.blockIds.length > 0
      ? ` AND ra.block_id IN (${params.blockIds.map(() => "?").join(",")})`
      : ""}`,
    params.examId, ...blockArgs
  ) as Array<{
    blockId: string;
    teacherId: number;
    teacherName: string | null;
    studentCount: number;
    assignedStudentIds: string | null;
    questionScope: string | null;
  }>;

  // 已阅数（按教师）
  const reviewedRows = await db.all(
    `SELECT block_id AS blockId, reviewer_id AS teacherId, COUNT(*) AS cnt
     FROM answer_block_crops
     WHERE exam_id = ? AND status = 'reviewed' AND reviewer_id IS NOT NULL${blockFilter}
     GROUP BY block_id, reviewer_id`,
    params.examId, ...blockArgs
  ) as Array<{ blockId: string | null; teacherId: number; cnt: number }>;

  // v91：分段批改的范围口径。题块把 1-6 题拆成 [1,2]/[3,4]/[5,6] 分给三位教师时，
  // 物理切图只有一张，切块状态要等三段全交才变成 reviewed；只看切块状态会让刚交完
  // 自己那段的教师看到「0/1、0%」，误以为没批。这里改为按「范围」统计。
  const scopeAssignRows = await db.all(
    `SELECT ra.block_id AS blockId, ra.teacher_id AS teacherId, SUM(ra.student_count) AS cnt
     FROM review_assignments ra
     WHERE ra.exam_id = ? AND ra.question_scope IS NOT NULL${params.blockIds && params.blockIds.length > 0
      ? ` AND ra.block_id IN (${params.blockIds.map(() => "?").join(",")})`
      : ""}
     GROUP BY ra.block_id, ra.teacher_id`,
    params.examId, ...blockArgs
  ) as Array<{ blockId: string; teacherId: number; cnt: number }>;
  const scopeSubmitRows = await db.all(
    `SELECT block_id AS blockId, reviewer_id AS teacherId, COUNT(*) AS cnt
     FROM review_scope_scores
     WHERE exam_id = ? AND reviewer_id IS NOT NULL${blockFilter}
     GROUP BY block_id, reviewer_id`,
    params.examId, ...blockArgs
  ) as Array<{ blockId: string; teacherId: number; cnt: number }>;
  const scopedBlocks = new Set<string>(scopeAssignRows.map((row) => row.blockId));

  const bucket = new Map<string, BlockProgressRow>();
  const ensure = (blockId: string): BlockProgressRow => {
    let row = bucket.get(blockId);
    if (!row) {
      row = {
        blockId,
        blockTitle: titleByBlock.get(blockId) ?? blockId,
        blockType: typeByBlock.get(blockId) ?? null,
        total: 0,
        pending: 0,
        reviewed: 0,
        disputed: 0,
        unclaimed: 0,
        percent: 0,
        unitLabel: "份",
        scopeTotal: 0,
        scopeReviewed: 0,
        teachers: [],
        myPending: 0,
        myReviewed: 0
      };
      bucket.set(blockId, row);
    }
    return row;
  };

  for (const r of cropRows) {
    const blockId = r.blockId ?? "";
    const row = ensure(blockId);
    const cnt = Number(r.cnt ?? 0);
    row.total += cnt;
    if (r.status === "reviewed") row.reviewed += cnt;
    else if (r.status === "disputed") row.disputed += cnt;
    else row.pending += cnt;
  }

  const teacherIndex = new Map<string, BlockProgressRow["teachers"][number]>();
  /** 分配份额：整块批改按「该生切图数」折算，分段批改按「范围数」折算（=学生数） */
  const assignmentWeight = (a: (typeof assignRows)[number]): number => {
    if (a.questionScope) return Number(a.studentCount ?? 0) || 1;
    const raw = a.assignedStudentIds;
    let ids: number[] = [];
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) ids = parsed.map(Number).filter((n) => Number.isFinite(n));
      } catch { ids = []; }
    }
    if (ids.length === 0) return cropCountByBlock.get(a.blockId) ?? Number(a.studentCount ?? 0);
    return ids.reduce((sum, id) => sum + (cropCountByBlockStudent.get(`${a.blockId}:${id}`) ?? 1), 0);
  };
  for (const a of assignRows) {
    const row = ensure(a.blockId);
    const key = `${a.blockId}:${a.teacherId}`;
    const entry = teacherIndex.get(key) ?? {
      teacherId: Number(a.teacherId),
      teacherName: a.teacherName ?? `#${a.teacherId}`,
      assigned: 0,
      reviewed: 0,
      pending: 0,
      percent: 0
    };
    entry.assigned += assignmentWeight(a);
    teacherIndex.set(key, entry);
    if (!row.teachers.some((t) => t.teacherId === entry.teacherId)) row.teachers.push(entry);
  }
  for (const r of reviewedRows) {
    const key = `${r.blockId ?? ""}:${r.teacherId}`;
    const entry = teacherIndex.get(key);
    if (entry) entry.reviewed += Number(r.cnt ?? 0);
    const row = bucket.get(r.blockId ?? "");
    if (row) {
      if (Number(r.teacherId) === params.userId) row.myReviewed += Number(r.cnt ?? 0);
    }
  }

  // 我的待阅：分配给我但还没批的（按 reviewer_id 近似：已阅=我批的；待阅=分配给·我 的 - 我批的）
  for (const row of bucket.values()) {
    const mine = row.teachers.find((t) => t.teacherId === params.userId);
    row.myPending = mine ? Math.max(mine.assigned - mine.reviewed, 0) : 0;
    row.percent = row.total > 0 ? Math.round((row.reviewed / row.total) * 100) : 0;
    for (const t of row.teachers) {
      t.pending = Math.max(t.assigned - t.reviewed, 0);
      t.percent = t.assigned > 0 ? Math.round((t.reviewed / t.assigned) * 100) : 0;
    }
    // 教师端不返回他人明细
    if (!params.canSeeTeachers) {
      row.teachers = row.teachers.filter((t) => t.teacherId === params.userId);
    }
  }

  // v91：分段批改的题块改按「范围」结算（asan 切图 1 张、范围 3 条时，进度 1/3 而不是 0/1）
  for (const row of bucket.values()) {
    if (!scopedBlocks.has(row.blockId)) continue;
    const mineScope = scopeAssignRows
      .filter((item) => item.blockId === row.blockId && item.teacherId === params.userId)
      .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
    const myScopeDone = scopeSubmitRows
      .filter((item) => item.blockId === row.blockId && item.teacherId === params.userId)
      .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
    row.unitLabel = "范围";
    row.scopeTotal = scopeAssignRows
      .filter((item) => item.blockId === row.blockId)
      .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
    row.scopeReviewed = scopeSubmitRows
      .filter((item) => item.blockId === row.blockId)
      .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
    row.total = row.scopeTotal;
    row.reviewed = row.scopeReviewed;
    row.pending = Math.max(row.scopeTotal - row.scopeReviewed, 0);
    row.percent = row.scopeTotal > 0 ? Math.round((row.scopeReviewed / row.scopeTotal) * 100) : 0;
    for (const teacher of row.teachers) {
      teacher.assigned = scopeAssignRows
        .filter((item) => item.blockId === row.blockId && item.teacherId === teacher.teacherId)
        .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
      teacher.reviewed = scopeSubmitRows
        .filter((item) => item.blockId === row.blockId && item.teacherId === teacher.teacherId)
        .reduce((sum, item) => sum + Number(item.cnt ?? 0), 0);
      teacher.pending = Math.max(teacher.assigned - teacher.reviewed, 0);
      teacher.percent = teacher.assigned > 0 ? Math.round((teacher.reviewed / teacher.assigned) * 100) : 0;
    }
    const mineAfter = row.teachers.find((t) => t.teacherId === params.userId);
    row.myPending = mineAfter ? mineAfter.pending : Math.max(mineScope - myScopeDone, 0);
    row.myReviewed = mineAfter ? mineAfter.reviewed : myScopeDone;
  }

  const blocks = Array.from(bucket.values()).filter((b) => b.total > 0 || b.teachers.length > 0);
  const totalCrops = blocks.reduce((sum, b) => sum + b.total, 0);
  const reviewedCrops = blocks.reduce((sum, b) => sum + b.reviewed, 0);

  return {
    examId: exam.id,
    examName: exam.name,
    subject: exam.subject,
    status: exam.status,
    totalCrops,
    reviewedCrops,
    percent: totalCrops > 0 ? Math.round((reviewedCrops / totalCrops) * 100) : 0,
    blocks
  };
}
