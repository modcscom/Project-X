// MyReviewPage —— 阅卷教师工作台（v82）
//
// 设计目标（对齐成熟网阅软件）：
//  · 教师登录后第一屏是「我该批什么」，而不是答题卡设计器；
//  · 按「题块 × 教师」看批阅进度，教师看自己 + 全场总量，组长/管理员看教师明细；
//  · 支持回评：打开已批完的卷子，看原分、重打、写理由，后台留痕。
import { ClipboardCheck, FileScan, History, RefreshCw, Search, Undo2 } from "lucide-react";
import { ScanPaperManager } from "./ScanPaperManager";
import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchJson } from "../auth/api";
import { useWorkspace } from "../WorkspaceContext";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Progress,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  StatCard,
  StatCardRow,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableWrap,
  notify,
} from "../components/ui/v2";

type TabKey = "todo" | "progress" | "recheck" | "papers";

const TAB_ITEMS = [
  { value: "todo" as TabKey, label: "我的待阅", icon: <ClipboardCheck /> },
  { value: "progress" as TabKey, label: "批阅进度", icon: <History /> },
  { value: "recheck" as TabKey, label: "回评复核", icon: <Undo2 /> },
  { value: "papers" as TabKey, label: "扫描与异常", icon: <FileScan /> },
];

interface MyExamRow { examId: number; totalCount: number; pendingCount: number }

interface TeacherProgress {
  teacherId: number; teacherName: string; assigned: number; reviewed: number; pending: number; percent: number;
}
interface BlockProgress {
  blockId: string; blockTitle: string; blockType: string | null;
  total: number; pending: number; reviewed: number; disputed: number; percent: number;
  teachers: TeacherProgress[]; myPending: number; myReviewed: number;
}
interface ExamProgress {
  examId: number; examName: string; subject: string | null; status: string | null;
  totalCrops: number; reviewedCrops: number; percent: number; blocks: BlockProgress[];
}

interface RecheckRow {
  cropId: string; blockId: string | null; blockTitle: string | null; blockType: string | null;
  studentId: number | null; studentName: string | null; studentNumber: string | null;
  finalScore: number | null; status: string | null; reviewerId: number | null;
  reviewerName: string | null; reviewedAt: string | null;
  questionScores: Record<string, number>;
  maxScores: Record<string, number>;
}

const NO_EXAM = "__none__";

export function MyReviewPage() {
  const { exams, onStartReview, hasPermission } = useWorkspace();
  const [tab, setTab] = useState<TabKey>("todo");
  const [loading, setLoading] = useState(true);
  const [myExams, setMyExams] = useState<MyExamRow[]>([]);
  const [examId, setExamId] = useState<string>(NO_EXAM);
  const [progress, setProgress] = useState<ExamProgress | null>(null);
  const [progressLoading, setProgressLoading] = useState(false);
  const [rechecks, setRechecks] = useState<RecheckRow[]>([]);
  const [recheckLoading, setRecheckLoading] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [editing, setEditing] = useState<RecheckRow | null>(null);
  const [editScores, setEditScores] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const examNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const exam of exams) map.set(exam.id, exam.name);
    return map;
  }, [exams]);

  const loadMyExams = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchJson<{ ok: boolean; data: MyExamRow[] }>("/api/review/my-exams");
      setMyExams(Array.isArray(res?.data) ? res.data : []);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "读取我的阅卷任务失败");
      setMyExams([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadMyExams(); }, [loadMyExams]);

  // 默认选中：有代表着就选第一场
  useEffect(() => {
    if (examId !== NO_EXAM) return;
    if (myExams.length > 0) setExamId(String(myExams[0].examId));
    else if (exams.length > 0) setExamId(String(exams[0].id));
  }, [myExams, exams, examId]);

  const loadProgress = useCallback(async (id: number) => {
    setProgressLoading(true);
    try {
      const res = await fetchJson<{ ok: boolean; data: ExamProgress }>(`/api/review/exams/${id}/progress`);
      setProgress(res?.data ?? null);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "读取批阅进度失败");
      setProgress(null);
    } finally {
      setProgressLoading(false);
    }
  }, []);

  const loadRechecks = useCallback(async (id: number, kw: string) => {
    setRecheckLoading(true);
    try {
      const query = new URLSearchParams({ mine: hasPermission("review:assign") ? "0" : "1" });
      if (kw.trim()) query.set("keyword", kw.trim());
      const res = await fetchJson<{ ok: boolean; rows: RecheckRow[] }>(`/api/review/exams/${id}/recheck/crops?${query.toString()}`);
      setRechecks(Array.isArray(res?.rows) ? res.rows : []);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "读取回评列表失败");
      setRechecks([]);
    } finally {
      setRecheckLoading(false);
    }
  }, [hasPermission]);

  useEffect(() => {
    if (examId === NO_EXAM) return;
    const id = Number(examId);
    if (tab === "progress") void loadProgress(id);
    if (tab === "recheck") void loadRechecks(id, keyword);
  }, [tab, examId, loadProgress, loadRechecks]);

  const selectedExam = examId === NO_EXAM ? null : Number(examId);
  const myPendingTotal = myExams.reduce((sum, row) => sum + Number(row.pendingCount ?? 0), 0);
  const myAssignedTotal = myExams.reduce((sum, row) => sum + Number(row.totalCount ?? 0), 0);

  const startReviewFor = (id: number) => {
    const fromProgress = progress?.examId === id ? progress : null;
    const block = fromProgress
      ? fromProgress.blocks.find((b) => b.myPending > 0) ?? fromProgress.blocks[0]
      : undefined;
    if (block) {
      onStartReview(id, block.blockId);
      return;
    }
    // 进度还没加载时先拉一次，确保按钮不是死链
    void loadProgress(id).then(() => { /* 下一次渲染由用户再点 */ });
    notify.info("正在加载题块，请稍后点击「开始阅卷」");
  };

  const openRecheck = (row: RecheckRow) => {
    setEditing(row);
    const draft: Record<string, string> = {};
    for (const key of Object.keys(row.maxScores)) {
      draft[key] = String(row.questionScores[key] ?? 0);
    }
    setEditScores(draft);
    setReason("");
  };

  const submitRecheck = async () => {
    if (!editing || selectedExam == null) return;
    const scores = Object.entries(editScores).map(([questionNumber, value]) => ({
      questionNumber: Number(questionNumber),
      score: Number(value || 0),
      maxScore: editing.maxScores[questionNumber] ?? 0,
      scoreType: editing.blockType === "objective" ? "objective" : "subjective"
    }));
    if (scores.some((s) => !Number.isFinite(s.score))) {
      notify.error("分数必须是数字");
      return;
    }
    setSaving(true);
    try {
      const res = await fetchJson<{ ok: boolean; data: { oldScore: number | null; newScore: number; totalScore: number } }>(
        `/api/review/exams/${selectedExam}/recheck/${editing.cropId}`,
        { method: "POST", body: JSON.stringify({ scores, reason: reason.trim() }) }
      );
      const data = res?.data;
      notify.success(`回评已保存：${data?.oldScore ?? "—"} → ${data?.newScore ?? "—"} 分`);
      setEditing(null);
      void loadRechecks(selectedExam, keyword);
      void loadProgress(selectedExam);
      void loadMyExams();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "回评提交失败");
    } finally {
      setSaving(false);
    }
  };

  const editTotal = Object.values(editScores).reduce((sum, v) => sum + Number(v || 0), 0);

  return (
    <div className="flex flex-col gap-5 p-5 md:p-7">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">我的阅卷</h1>
          <p className="mt-1 text-sm text-muted-foreground">领取任务、批阅打分、回评复核。答题卡与考试配置由管理员维护。</p>
        </div>
        <Button variant="outline" onClick={() => { void loadMyExams(); if (selectedExam) { void loadProgress(selectedExam); void loadRechecks(selectedExam, keyword); } }}>
          <RefreshCw /> 刷新
        </Button>
      </div>

      <StatCardRow>
        <StatCard label="待阅份数" value={String(myPendingTotal)} hint={myPendingTotal > 0 ? "我名下尚未批阅的切片" : "当前没有待阅任务"} />
        <StatCard label="已分配份数" value={String(myAssignedTotal)} hint="含已批完的部分" />
        <StatCard label="参与考试" value={String(myExams.length)} hint="有阅卷分工的考试数" />
      </StatCardRow>

      <SegmentedControl items={TAB_ITEMS.filter(item => item.value !== "papers" || hasPermission("scan:manage"))} value={tab} onValueChange={(value: TabKey) => setTab(value)} />

      {tab !== "todo" && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-[240px]">
            <Select value={examId} onValueChange={setExamId}>
              <SelectTrigger><SelectValue placeholder="选择考试" /></SelectTrigger>
              <SelectContent>
                {exams.length === 0 && <SelectItem value={NO_EXAM}>暂无可选考试</SelectItem>}
                {exams.map((exam) => (
                  <SelectItem key={exam.id} value={String(exam.id)}>
                    {exam.name}{exam.subject ? ` · ${exam.subject}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {tab === "recheck" && (
            <>
              <div className="relative min-w-[220px] flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="pl-9"
                  placeholder="按姓名或学号搜索已批卷"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && selectedExam) void loadRechecks(selectedExam, keyword); }}
                />
              </div>
              <Button variant="outline" onClick={() => { if (selectedExam) void loadRechecks(selectedExam, keyword); }}>
                <Search /> 搜索
              </Button>
            </>
          )}
        </div>
      )}

      {tab === "todo" && (
        <Card>
          <CardHeader>
            <CardTitle>我的阅卷任务</CardTitle>
            <CardDescription>按考试汇总，进度 = 已批完的切片 / 分配给我的切片</CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Spinner size={18} /> 读取中...</div>
            ) : myExams.length === 0 ? (
              <EmptyState title="暂无阅卷任务" description="管理员完成扫描切块并分配题块后，任务会出现在这里。" />
            ) : (
              <div className="flex flex-col gap-3">
                {myExams.map((row) => {
                  const total = Number(row.totalCount ?? 0);
                  const pending = Number(row.pendingCount ?? 0);
                  const done = Math.max(total - pending, 0);
                  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
                  return (
                    <div key={row.examId} className="rounded-lg border border-border-subtle bg-surface-1 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-medium text-foreground">{examNameById.get(row.examId) ?? `考试 #${row.examId}`}</span>
                            {pending === 0 ? <Badge tone="success">已批完</Badge> : <Badge tone="warning">待阅 {pending}</Badge>}
                          </div>
                          <div className="mt-2 flex items-center gap-3 text-sm text-muted-foreground">
                            <Progress value={percent} className="w-40" />
                            <span>{done} / {total}（{percent}%）</span>
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <Button variant="outline" onClick={() => { setTab("progress"); setExamId(String(row.examId)); }}>看进度</Button>
                          <Button onClick={() => { setExamId(String(row.examId)); startReviewFor(row.examId); }}>开始阅卷</Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {tab === "progress" && (
        <Card>
          <CardHeader>
            <CardTitle>批阅进度{progress ? ` · ${progress.examName}` : ""}</CardTitle>
            <CardDescription>按题块统计：已阅 / 总数。组长与管理员可展开教师明细。</CardDescription>
          </CardHeader>
          <CardContent>
            {progressLoading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Spinner size={18} /> 读取中...</div>
            ) : !progress || progress.blocks.length === 0 ? (
              <EmptyState title="暂无题块数据" description="该考试还没有扫描切块，或你没被分配到题块。" />
            ) : (
              <>
                <div className="mb-4 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                  <Progress value={progress.percent} className="w-48" />
                  <span>全场已阅 {progress.reviewedCrops} / {progress.totalCrops}（{progress.percent}%）</span>
                </div>
                <TableWrap>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>题块</TableHead>
                        <TableHead>类型</TableHead>
                        <TableHead>已阅 / 总数</TableHead>
                        <TableHead>进度</TableHead>
                        <TableHead>我的待阅</TableHead>
                        <TableHead className="text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {progress.blocks.map((block) => (
                        <TableRow key={block.blockId}>
                          <TableCell className="font-medium">{block.blockTitle}</TableCell>
                          <TableCell>{block.blockType === "objective" ? "客观题" : "主观题"}</TableCell>
                          <TableCell>{block.reviewed} / {block.total}{block.disputed > 0 ? `（争议 ${block.disputed}）` : ""}</TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <Progress value={block.percent} className="w-28" />
                              <span className="text-xs text-muted-foreground">{block.percent}%</span>
                            </div>
                          </TableCell>
                          <TableCell>{block.myPending > 0 ? <Badge tone="warning">{block.myPending}</Badge> : <Badge tone="success">0</Badge>}</TableCell>
                          <TableCell className="text-right">
                            <Button size="sm" variant="outline" onClick={() => onStartReview(progress.examId, block.blockId)}>进入阅卷</Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableWrap>

                {progress.blocks.some((b) => b.teachers.length > 0) && (
                  <div className="mt-5 flex flex-col gap-3">
                    <h3 className="text-sm font-semibold text-foreground">教师明细</h3>
                    {progress.blocks.filter((b) => b.teachers.length > 0).map((block) => (
                      <div key={`t-${block.blockId}`} className="rounded-lg border border-border-subtle p-3">
                        <div className="mb-2 text-sm font-medium">{block.blockTitle}</div>
                        <div className="flex flex-wrap gap-2">
                          {block.teachers.map((t) => (
                            <Badge key={t.teacherId} tone={t.pending === 0 ? "success" : "neutral"}>
                              {t.teacherName} {t.reviewed}/{t.assigned}（{t.percent}%）
                            </Badge>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      )}

      {tab === "recheck" && (
        <Card>
          <CardHeader>
            <CardTitle>回评复核</CardTitle>
            <CardDescription>打开已批完的卷子重新打分，保存后写入审计（原分、新分、理由）。</CardDescription>
          </CardHeader>
          <CardContent>
            {recheckLoading ? (
              <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Spinner size={18} /> 读取中...</div>
            ) : rechecks.length === 0 ? (
              <EmptyState title="暂无可回评的卷子" description="批完至少一份后，这里可以重新打开核对。" />
            ) : (
              <TableWrap>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>学号</TableHead>
                      <TableHead>姓名</TableHead>
                      <TableHead>题块</TableHead>
                      <TableHead>得分</TableHead>
                      <TableHead>批阅人</TableHead>
                      <TableHead>批阅时间</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rechecks.map((row) => (
                      <TableRow key={row.cropId}>
                        <TableCell>{row.studentNumber ?? "—"}</TableCell>
                        <TableCell className="font-medium">{row.studentName ?? "—"}</TableCell>
                        <TableCell>{row.blockTitle ?? row.blockId ?? "—"}</TableCell>
                        <TableCell>{row.finalScore ?? "—"}</TableCell>
                        <TableCell>{row.reviewerName ?? "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{row.reviewedAt ?? "—"}</TableCell>
                        <TableCell className="text-right">
                          <Button size="sm" variant="outline" onClick={() => openRecheck(row)}>回评</Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableWrap>
            )}
          </CardContent>
        </Card>
      )}

      {tab === "papers" && selectedExam && hasPermission("scan:manage") && (
        <ScanPaperManager examId={selectedExam} examName={exams.find(exam => exam.id === selectedExam)?.name ?? `考试 ${selectedExam}`} />
      )}

      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>回评 · {editing?.studentName ?? ""}</DialogTitle>
            <DialogDescription>
              {editing?.blockTitle ?? ""} · 原分 {editing?.finalScore ?? "—"}，修改后将覆盖为新的最终分
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            {editing && (
              <div className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {Object.keys(editing.maxScores).map((q) => (
                    <label key={q} className="flex flex-col gap-1 text-sm">
                      <span className="text-muted-foreground">第 {q} 题（满分 {editing.maxScores[q]}）</span>
                      <Input
                        type="number"
                        step="0.5"
                        min={0}
                        max={editing.maxScores[q]}
                        value={editScores[q] ?? ""}
                        onChange={(e) => setEditScores((prev) => ({ ...prev, [q]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
                <div className="text-sm text-muted-foreground">回评合计：<span className="font-medium text-foreground">{editTotal}</span> 分</div>
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">改分理由（建议填写，便于溯源）</span>
                  <Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="如：第 3 空漏判" />
                </label>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)} disabled={saving}>取消</Button>
            <Button onClick={() => void submitRecheck()} disabled={saving}>{saving ? "保存中..." : "保存回评"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

