// ReviewAssignPage —— 阅卷任务分配（T5 v2 迁移）
// 视觉层整体切换到 v2：Field / Select / Input / Button / Table / Badge / EmptyState。
// 功能守恒：
//  · GET    /api/review/exams/:examId/blocks
//  · GET    /api/review-assign/exams/:examId/eligible-teachers
//  · GET    /api/review-assign/exams/:examId/blocks/:blockId
//  · POST   /api/review-assign/exams/:examId/blocks/:blockId  { teacherCounts }
//  · DELETE /api/review-assign/:id
//  · GET    /api/review-pool/exams/:examId/blocks/:blockId        （#218 试卷池管理）
//  · POST   /api/review-pool/exams/:examId/blocks/:blockId/crops/:cropId/release （#218 强制释放）
// 请求/响应形状与权限判断零改动，仅替换视觉层。
import React, { useState, useEffect, useCallback, useMemo } from "react";
import { AlertTriangle, CheckCircle2, Dices, RefreshCw, UserPlus, X, Users, SlidersHorizontal } from "lucide-react";
import { fetchJson } from "../auth/api";
import type { ReviewAssignment, ReviewBlockSummary, ReviewPoolEntry, ReviewPoolSummary } from "../../../../shared/types";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableWrap,
} from "./ui/v2";

interface Props {
  examId: number;
}

type TeacherOption = { id: number; name: string; subject: string | null };
type AssignmentInput = { teacherId: number; count: number };
type BlockQuestion = { number: number; score: number | null };

/** Radix Select 不允许空字符串作为 value，未选择用哨兵值表达（否则下拉点不开）。 */
const NONE = "__none__";

export function ReviewAssignPage({ examId }: Props) {
  const [blocks, setBlocks] = useState<ReviewBlockSummary[]>([]);
  const [selectedBlockId, setSelectedBlockId] = useState("");
  const [assignments, setAssignments] = useState<ReviewAssignment[]>([]);
  const [teachers, setTeachers] = useState<TeacherOption[]>([]);
  const [inputs, setInputs] = useState<AssignmentInput[]>([{ teacherId: 0, count: 0 }]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgTone, setMsgTone] = useState<"success" | "error" | "">("");
  const [poolData, setPoolData] = useState<{ summary: ReviewPoolSummary; entries: ReviewPoolEntry[] } | null>(null);
  const [poolMsg, setPoolMsg] = useState("");
  // 块内批改范围：默认空 = 整块；勾选具体小题后可单独设满分与 0.5 规则
  const [blockQuestions, setBlockQuestions] = useState<BlockQuestion[]>([]);
  const [scopeSel, setScopeSel] = useState<number[]>([]);
  const [maxScoreInput, setMaxScoreInput] = useState<string>("");
  const [allowHalf, setAllowHalf] = useState(false);

  // 加载题块列表
  useEffect(() => {
    fetchJson<{ blocks: ReviewBlockSummary[] }>(`/api/review/exams/${examId}/blocks`)
      .then(({ blocks }) => {
        setBlocks(blocks);
        // v92：客观题由系统自动识别判分，不进入人工阅卷分配
        const gradable = blocks.filter((block) => block.blockType !== "objective");
        setSelectedBlockId(gradable[0]?.blockId ?? "");
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [examId]);

  /** 可人工批阅的题块（主观题）；客观题 OMR 自动判分，不需要分配 */
  const gradableBlocks = blocks.filter((block) => block.blockType !== "objective");
  const objectiveBlocks = blocks.filter((block) => block.blockType === "objective");

  // 加载教师列表：失败或无候选时必须说清原因，不能留一个点开是空的下拉
  const [teachersError, setTeachersError] = useState("");
  useEffect(() => {
    fetchJson<{ ok: boolean; data: TeacherOption[] }>(`/api/review-assign/exams/${examId}/eligible-teachers`)
      .then((res) => { if (res.ok) setTeachers(res.data); })
      .catch((err) => {
        setTeachers([]);
        setTeachersError(err instanceof Error && err.message
          ? `无法加载可分配教师：${err.message}`
          : "无法加载可分配教师：仅学年主任或管理员可以分配阅卷任务");
      });
  }, [examId]);

  // 选择题块时加载分配
  const loadAssignments = useCallback((blockId: string) => {
    if (!blockId) return;
    fetchJson<{ ok: boolean; data: ReviewAssignment[] }>(
      `/api/review-assign/exams/${examId}/blocks/${encodeURIComponent(blockId)}`
    ).then((res) => { if (res.ok) setAssignments(res.data); }).catch(() => {});
  }, [examId]);

  useEffect(() => {
    if (selectedBlockId) loadAssignments(selectedBlockId);
  }, [selectedBlockId, loadAssignments]);

  // Issue #174: 加载试卷池汇总与条目
  const loadPool = useCallback((blockId: string) => {
    if (!blockId) return;
    setPoolMsg("");
    fetchJson<{ ok: boolean; data: { summary: ReviewPoolSummary; entries: ReviewPoolEntry[] }; error?: string }>(
      `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}`
    )
      .then((res) => {
        if (res.ok) setPoolData(res.data);
        else setPoolMsg(res.error ?? "加载试卷池失败");
      })
      .catch((err: any) => setPoolMsg(err.message ?? "加载试卷池失败"));
  }, [examId]);

  useEffect(() => {
    if (selectedBlockId) loadPool(selectedBlockId);
  }, [selectedBlockId, loadPool]);

  // 块内小题清单（题号 + 分值）：用来把批改范围缩到具体小题
  useEffect(() => {
    if (!selectedBlockId) { setBlockQuestions([]); return; }
    let active = true;
    fetchJson<{ ok: boolean; data: { questions: BlockQuestion[] } }>(
      `/api/review-assign/exams/${examId}/blocks/${encodeURIComponent(selectedBlockId)}/questions`
    )
      .then((res) => { if (active && res.ok) setBlockQuestions(res.data.questions); })
      .catch(() => { if (active) setBlockQuestions([]); });
    setScopeSel([]);
    setMaxScoreInput("");
    setAllowHalf(false);
    return () => { active = false; };
  }, [examId, selectedBlockId]);

  // 选中范围变化时，满分自动带出「所选题目分值合计」（用户可再手改）
  const scopeScoreSum = useMemo(
    () => blockQuestions.filter((q) => scopeSel.includes(q.number)).reduce((sum, q) => sum + (q.score ?? 0), 0),
    [blockQuestions, scopeSel]
  );
  const allScoreSum = useMemo(
    () => blockQuestions.reduce((sum, q) => sum + (q.score ?? 0), 0),
    [blockQuestions]
  );
  useEffect(() => {
    if (scopeSel.length === 0) { setMaxScoreInput(""); return; }
    setMaxScoreInput(String(Number(scopeScoreSum.toFixed(2))));
  }, [scopeSel, scopeScoreSum]);

  // 更新输入行
  const updateInput = (idx: number, field: "teacherId" | "count", value: number) => {
    const next = [...inputs];
    next[idx] = { ...next[idx], [field]: value };
    setInputs(next);
  };

  // 随机分配
  const handleCreate = async () => {
    const valid = inputs.filter((i) => i.teacherId > 0 && i.count > 0);
    if (valid.length === 0 || !selectedBlockId) return;
    // 按范围阅卷时，范围最高分是唯一的分值上限依据，必须填写且大于 0
    if (scopeSel.length > 0) {
      const rangeMax = Number(maxScoreInput);
      if (!Number.isFinite(rangeMax) || rangeMax <= 0) {
        setMsg("按题号范围分配时必须填写「本范围最高分」，且大于 0");
        setMsgTone("error");
        return;
      }
    }

    const teacherCounts: Record<number, number> = {};
    for (const i of valid) teacherCounts[i.teacherId] = i.count;

    setSaving(true);
    setMsg("");
    setMsgTone("");
    try {
      const res = await fetchJson<{ ok: boolean; error?: string }>(
        `/api/review-assign/exams/${examId}/blocks/${encodeURIComponent(selectedBlockId)}`,
        {
          method: "POST",
          body: JSON.stringify({
            teacherCounts,
            ...(scopeSel.length > 0 ? { questionScope: scopeSel } : {}),
            ...(scopeSel.length > 0 && maxScoreInput.trim() !== "" ? { maxScore: Number(maxScoreInput) } : {}),
            ...(scopeSel.length > 0 ? { allowHalf } : {}),
          })
        }
      );
      if (res.ok) {
        setMsg("分配成功！系统已随机分配学生");
        setMsgTone("success");
        setInputs([{ teacherId: 0, count: 0 }]);
        loadAssignments(selectedBlockId);
        loadPool(selectedBlockId);
      } else {
        setMsg(res.error || "分配失败");
        setMsgTone("error");
      }
    } catch (err: any) {
      setMsg(err.message || "网络错误");
      setMsgTone("error");
    }
    setSaving(false);
  };

  // 删除分配
  const handleDelete = async (id: number) => {
    setMsg("");
    setMsgTone("");
    try {
      await fetchJson(`/api/review-assign/${id}`, { method: "DELETE" });
      loadAssignments(selectedBlockId);
    } catch (err: any) {
      setMsg(err.message || "删除分配失败");
      setMsgTone("error");
    }
  };

  // Issue #174: 强制释放被领取的试卷回池
  const handleForceRelease = async (cropId: string) => {
    if (!selectedBlockId) return;
    setPoolMsg("");
    try {
      const res = await fetchJson<{ ok: boolean; error?: string }>(
        `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(selectedBlockId)}/crops/${encodeURIComponent(cropId)}/release`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) }
      );
      if (res.ok) {
        setPoolMsg("已强制释放该试卷回池");
        loadPool(selectedBlockId);
      } else {
        setPoolMsg(res.error ?? "释放失败");
      }
    } catch (err: any) {
      setPoolMsg(err.message ?? "释放失败");
    }
  };

  const totalAssigned = assignments.reduce((s, a) => s + a.studentCount, 0);

  if (loading) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Spinner size={16} /> 加载中...
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5 p-6">
      <div className="flex items-center gap-2">
        <h2 className="text-lg font-semibold text-foreground">阅卷任务分配</h2>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="刷新分配"
          onClick={() => { loadAssignments(selectedBlockId); loadPool(selectedBlockId); }}
        >
          <RefreshCw className="size-3.5" />
        </Button>
      </div>

      {gradableBlocks.length === 0 ? (
        <EmptyState
          icon={<Users />}
          title="没有需要人工阅卷的题块"
          description={
            objectiveBlocks.length > 0
              ? "本场考试的题块均为客观题，已由系统识别自动判分，无需分配阅卷。"
              : "本场考试尚未生成网阅题块，请先完成扫描与切块。"
          }
        />
      ) : (
        <>
          {/* 题块选择 */}
          <Field
            label="选择题块"
            hint={selectedBlockId ? `已分配 ${totalAssigned} 份` : undefined}
            className="max-w-md"
          >
            <Select value={selectedBlockId} onValueChange={setSelectedBlockId}>
              <SelectTrigger aria-label="选择题块">
                <SelectValue placeholder="选择题块..." />
              </SelectTrigger>
              <SelectContent>
                {gradableBlocks.map((b) => (
                  <SelectItem key={b.blockId} value={b.blockId}>
                    {b.blockTitle} （待批 {b.pendingCount}/{b.totalCount}）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {objectiveBlocks.length > 0 && (
              <p className="mt-1.5 text-xs text-muted-foreground">
                客观题块（{objectiveBlocks.map((b) => b.blockTitle).join("、")}）由系统识别自动判分，无需分配阅卷。
              </p>
            )}
          </Field>

          {/* 已有分配 */}
          {assignments.length > 0 && (
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium text-foreground">当前分配</h3>
              <div className="flex flex-col gap-1.5">
                {assignments.map((a) => (
                  <div
                    key={a.id}
                    className="flex items-center gap-3 rounded-md bg-secondary px-3 py-2 text-base"
                  >
                    <span className="flex-1 truncate text-foreground">
                      {a.teacherName ?? `教师${a.teacherId}`}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {a.questionScope && a.questionScope.length > 0
                        ? `第 ${a.questionScope.join("、")} 题${a.maxScore !== null && a.maxScore !== undefined ? ` · 满分 ${a.maxScore}` : ""}${a.allowHalf === 1 ? " · 含0.5" : ""}`
                        : "整块"}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      {a.studentCount} 份
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive-fg"
                      onClick={() => handleDelete(a.id)}
                    >
                      删除
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 新建分配 */}
          <section className="flex flex-col gap-3 border-t border-border-subtle pt-4">
            <h3 className="text-sm font-medium text-foreground">新建分配</h3>

            {/* 块内批改范围：不选 = 整块；选了只批这些小题 */}
            {blockQuestions.length > 0 && (
              <div className="flex flex-col gap-2 rounded-md border border-border-subtle p-3">
                <div className="flex items-center gap-2 text-sm text-foreground">
                  <SlidersHorizontal className="size-3.5" />
                  批改范围
                  <span className="text-xs text-muted-foreground">
                    （不选 = 整块，满分 {Number(allScoreSum.toFixed(2))} 分）
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    variant={scopeSel.length === 0 ? "primary" : "outline"}
                    size="sm"
                    onClick={() => setScopeSel([])}
                  >
                    整块
                  </Button>
                  {blockQuestions.map((q) => {
                    const active = scopeSel.includes(q.number);
                    return (
                      <Button
                        key={q.number}
                        variant={active ? "primary" : "outline"}
                        size="sm"
                        aria-pressed={active}
                        onClick={() => setScopeSel((prev) =>
                          prev.includes(q.number) ? prev.filter((n) => n !== q.number) : [...prev, q.number].sort((a, b) => a - b)
                        )}
                      >
                        {q.number}
                        {q.score !== null && <span className="ml-1 text-xs opacity-70">{q.score}分</span>}
                      </Button>
                    );
                  })}
                </div>

                {scopeSel.length > 0 && (
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-2 text-sm text-foreground">
                      本范围最高分
                      <Input
                        type="number"
                        min={0}
                        step={0.5}
                        value={maxScoreInput}
                        onChange={(e) => setMaxScoreInput(e.target.value)}
                        className="w-24 tabular-nums"
                        aria-label="本范围最高分"
                      />
                    </label>
                    <label className="flex items-center gap-2 text-sm text-foreground">
                      <input
                        type="checkbox"
                        checked={allowHalf}
                        onChange={(e) => setAllowHalf(e.target.checked)}
                      />
                      允许 0.5 分
                    </label>
                    <span className="text-xs text-muted-foreground">
                      阅卷时只显示第 {scopeSel.join("、")} 题，打分上限为本范围最高分。
                    </span>
                    {blockQuestions.some((q) => scopeSel.includes(q.number) && (q.score ?? 0) <= 0) && (
                      <span className="w-full rounded bg-warning-soft px-2 py-1 text-xs text-warning-fg">
                        所选小题里有在答题卡上没设分值的题目（本卡填空题分值记在首题）。
                        这些题按范围阅卷时以「本范围最高分」为准，块分等于各范围分之和，请确认该范围最高分填对。
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {(teachersError || (teachers.length === 0 && !loading)) && (
              <p className="m-0 rounded bg-warning-soft px-2 py-1 text-xs text-warning-fg">
                {teachersError || "没有可分配的同科同年级教师：请先在「学生管理 → 教师配置」给教师设置任教科目与班级，并确认该教师不在权限矩阵中被关闭「可分配」。"}
              </p>
            )}

            {inputs.map((input, idx) => (
              <div key={idx} className="flex flex-wrap items-center gap-2">
                <Select
                  value={input.teacherId > 0 ? String(input.teacherId) : NONE}
                  onValueChange={(v) => { if (v !== NONE) updateInput(idx, "teacherId", Number(v)); }}
                >
                  <SelectTrigger className="w-48" aria-label="选择教师">
                    <SelectValue placeholder="选择教师..." />
                  </SelectTrigger>
                  <SelectContent>
                    {/* Radix Select 不接受空字符串 value：此前 value="" 会让下拉打不开（只有空白项） */}
                    <SelectItem value={NONE} disabled>选择教师...</SelectItem>
                    {teachers.map((t) => (
                      <SelectItem key={t.id} value={String(t.id)}>
                        {t.name}{t.subject ? ` (${t.subject})` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  type="number"
                  placeholder="份数"
                  min={1}
                  aria-label="份数"
                  value={input.count || ""}
                  onChange={(e) => updateInput(idx, "count", Number(e.target.value))}
                  className="w-24 tabular-nums"
                />
                {inputs.length > 1 && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="移除教师"
                    className="text-destructive-fg"
                    onClick={() => setInputs(inputs.filter((_, i) => i !== idx))}
                  >
                    <X className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}

            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                icon={<UserPlus />}
                onClick={() => setInputs([...inputs, { teacherId: 0, count: 0 }])}
              >
                添加教师
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Dices />}
                loading={saving}
                disabled={!selectedBlockId}
                onClick={handleCreate}
              >
                {saving ? "分配中..." : "随机分配"}
              </Button>
            </div>

            {msg && (
              <div
                className={
                  msgTone === "success"
                    ? "flex items-center gap-2 rounded-md bg-success-soft px-3 py-2 text-sm text-success-foreground"
                    : "flex items-center gap-2 rounded-md bg-destructive-soft px-3 py-2 text-sm text-destructive-fg"
                }
                role="status"
              >
                {msgTone === "success" && (
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                )}
                {msg}
              </div>
            )}
          </section>

          {/* Issue #174: 试卷池管理（#218） */}
          <section className="flex flex-col gap-3 border-t border-border-subtle pt-4">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">试卷池管理</h3>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="刷新试卷池"
                onClick={() => loadPool(selectedBlockId)}
              >
                <RefreshCw className="size-3.5" />
              </Button>
            </div>

            {poolMsg && (
              <div
                className="flex items-center gap-2 rounded-md bg-destructive-soft px-3 py-2 text-sm text-destructive-fg"
                role="status"
              >
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                {poolMsg}
              </div>
            )}

            {poolData ? (
              <>
                <div className="flex flex-wrap gap-2">
                  <Badge tone="info">池中可领 {poolData.summary.inPoolCount}</Badge>
                  <Badge>已领取 {poolData.summary.claimedCount}</Badge>
                  <Badge tone="success">已阅 {poolData.summary.reviewedCount}</Badge>
                  <Badge tone="warning">待复核 {poolData.summary.pendingCount}</Badge>
                  <Badge tone="danger">争议 {poolData.summary.disputedCount}</Badge>
                  <Badge>总量 {poolData.summary.totalCount}</Badge>
                </div>

                <div className="text-sm text-muted-foreground">
                  教师领取情况：
                  {poolData.summary.assignments.length > 0
                    ? poolData.summary.assignments
                        .map((a) => `${a.teacherName ?? `教师${a.teacherId}`} 分配${a.assignedCount}/已领${a.claimedCount}/已阅${a.reviewedCount}`)
                        .join("；")
                    : "暂无分配记录（教师仍可直接从池中领卷）"}
                </div>

                <TableWrap>
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead>学生</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead>领取人</TableHead>
                        <TableHead>领取时间</TableHead>
                        <TableHead numeric>累计领取</TableHead>
                        <TableHead>操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {poolData.entries.map((entry) => (
                        <TableRow key={entry.id}>
                          <TableCell>
                            {entry.studentName ?? entry.studentNumber ?? `学生${entry.studentId ?? ""}`}
                          </TableCell>
                          <TableCell>{entry.reviewIssue ?? statusBadge(entry.status)}</TableCell>
                          <TableCell>{entry.claimedByName ?? "—"}</TableCell>
                          <TableCell>{entry.claimedAt ? new Date(entry.claimedAt).toLocaleString() : "—"}</TableCell>
                          <TableCell numeric>{entry.claimCount}</TableCell>
                          <TableCell>
                            {entry.claimedBy != null && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="text-destructive-fg"
                                onClick={() => handleForceRelease(entry.id)}
                              >
                                强制释放
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableWrap>
              </>
            ) : (
              <div className="text-sm text-muted-foreground">{poolMsg || "加载中..."}</div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/** #218 试卷池条目状态 → v2 状态徽章（§4.5：色彩永不单独承载状态） */
function statusBadge(status?: string) {
  switch (status) {
    case "ready": return <Badge>待批</Badge>;
    case "pending": return <Badge tone="warning">待复核</Badge>;
    case "reviewed": return <Badge tone="success">已阅</Badge>;
    case "disputed": return <Badge tone="danger">争议</Badge>;
    default: return <Badge>{status ?? "—"}</Badge>;
  }
}
