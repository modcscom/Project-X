import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Eye, RefreshCw, RotateCcw, Unlock, X } from "lucide-react";
import { authFetch, fetchJson } from "../auth/api";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState, Input, notify, Spinner, StatCard, StatCardRow } from "../components/ui/v2";

interface ScanPage { recordId: string; layoutPage: number; side: string; ocrStatus: string; error: string | null; imageUrl: string }
interface PaperRow {
  studentId: number; name: string; studentNumber: string; className: string;
  scanState: "missing" | "scanned" | "abnormal"; pageCount: number; pages: ScanPage[]; reviewFlags: number;
  cropTotal: number; reviewed: number; pending: number;
  issue: null | { type: string; note: string; status: string; resolution: string | null };
}
interface PaperResponse { papers: PaperRow[]; summary: { total: number; missing: number; abnormal: number; unfinished: number; finished: number } }
type Filter = "all" | "unfinished" | "abnormal" | "missing" | "finished";
const ISSUE_LABELS: Record<string, string> = { scan_blur: "扫描不清", missing_page: "缺页", wrong_number: "考号异常", recognition: "识别异常", other: "其它问题" };

export function ScanPaperManager({ examId, examName }: { examId: number; examName: string }) {
  const [data, setData] = useState<PaperResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>("all");
  const [keyword, setKeyword] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [viewing, setViewing] = useState<PaperRow | null>(null);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await fetchJson<PaperResponse>(`/api/review/exams/${examId}/papers`);
      setData(result);
      setSelected(new Set());
    } catch (error) { notify.error(error instanceof Error ? error.message : "读取扫描试卷失败"); }
    finally { setLoading(false); }
  }, [examId]);
  useEffect(() => { void load(); }, [load]);

  const rows = useMemo(() => (data?.papers ?? []).filter(row => {
    if (keyword.trim() && !`${row.name} ${row.studentNumber} ${row.className}`.includes(keyword.trim())) return false;
    if (filter === "unfinished") return row.pending > 0;
    if (filter === "abnormal") return row.scanState === "abnormal" || row.issue?.status === "open";
    if (filter === "missing") return row.scanState === "missing";
    if (filter === "finished") return row.cropTotal > 0 && row.pending === 0;
    return true;
  }), [data, filter, keyword]);
  const allSelected = rows.length > 0 && rows.every(row => selected.has(row.studentId));

  const runBatch = async (action: "release" | "reset") => {
    if (!selected.size) return;
    if (action === "reset" && !confirm(`将所选 ${selected.size} 份试卷的未批完切块退回待阅。已批完成绩不会清除，确定继续？`)) return;
    setBusy(true);
    try {
      const result = await fetchJson<{ affected: number }>(`/api/review/exams/${examId}/papers/batch`, { method: "POST", body: JSON.stringify({ action, studentIds: [...selected] }) });
      notify.success(`已处理 ${result.affected} 个未批完切块`); await load();
    } catch (error) { notify.error(error instanceof Error ? error.message : "批量处理失败"); }
    finally { setBusy(false); }
  };
  const saveIssue = async (action: "mark" | "resolve", studentIds = [...selected]) => {
    if (!studentIds.length) return;
    let issueType = "other", note = "";
    if (action === "mark") {
      const choice = prompt("问题类型：1 扫描不清；2 缺页；3 考号异常；4 识别异常；5 其它", "1");
      if (choice === null) return;
      issueType = ({ "1": "scan_blur", "2": "missing_page", "3": "wrong_number", "4": "recognition", "5": "other" } as Record<string, string>)[choice.trim()] ?? "other";
      const input = prompt("问题说明（会保留在处理记录中）", ISSUE_LABELS[issueType]);
      if (input === null) return; note = input.trim();
    } else {
      const input = prompt("处理结果", "已核对处理"); if (input === null) return; note = input.trim();
    }
    setBusy(true);
    try {
      await fetchJson(`/api/review/exams/${examId}/papers/issues`, { method: "POST", body: JSON.stringify({ action, studentIds, issueType, note }) });
      notify.success(action === "mark" ? "异常已登记" : "已标记处理完成"); await load();
    } catch (error) { notify.error(error instanceof Error ? error.message : "保存处理记录失败"); }
    finally { setBusy(false); }
  };
  const openViewer = async (row: PaperRow) => {
    setViewing(row);
    const next: Record<string, string> = {};
    for (const page of row.pages) {
      try {
        const response = await authFetch(page.imageUrl);
        if (!response.ok) throw new Error("图片读取失败");
        next[page.recordId] = URL.createObjectURL(await response.blob());
      } catch { /* 页面中显示失败原因，不阻断其它页 */ }
    }
    setImageUrls(next);
  };
  const closeViewer = () => {
    Object.values(imageUrls).forEach(url => URL.revokeObjectURL(url));
    setImageUrls({}); setViewing(null);
  };

  return <div className="flex flex-col gap-4">
    <StatCardRow>
      <StatCard label="应考学生" value={String(data?.summary.total ?? 0)} />
      <StatCard label="未批完试卷" value={String(data?.summary.unfinished ?? 0)} hint="至少一个切块未批完" />
      <StatCard label="异常 / 待处理" value={String(data?.summary.abnormal ?? 0)} />
      <StatCard label="未扫描" value={String(data?.summary.missing ?? 0)} />
    </StatCardRow>
    <Card><CardHeader><CardTitle>扫描试卷管理 · {examName}</CardTitle><CardDescription>按学生查看原始扫描页与批阅完成情况；异常登记只记录问题，不会删除原图或成绩。</CardDescription></CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {([["all", "全部"], ["unfinished", "未批完"], ["abnormal", "异常卷"], ["missing", "未扫描"], ["finished", "已批完"]] as const).map(([value, label]) => <Button key={value} size="sm" variant={filter === value ? "primary" : "outline"} onClick={() => setFilter(value)}>{label}</Button>)}
          <Input className="ml-auto max-w-[230px]" placeholder="姓名 / 考号 / 班级" value={keyword} onChange={e => setKeyword(e.target.value)} />
          <Button size="sm" variant="outline" onClick={() => void load()}><RefreshCw />刷新</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-secondary/50 p-2 text-sm">
          <label className="mr-2 flex items-center gap-2"><input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map(r => r.studentId)))} />全选当前列表</label>
          <span className="mr-2 text-muted-foreground">已选 {selected.size} 份</span>
          <Button size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => void runBatch("release")}><Unlock />释放领取</Button>
          <Button size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => void runBatch("reset")}><RotateCcw />退回待阅</Button>
          <Button size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => void saveIssue("mark")}><AlertTriangle />登记异常</Button>
          <Button size="sm" variant="outline" disabled={!selected.size || busy} onClick={() => void saveIssue("resolve")}><CheckCircle2 />标记已处理</Button>
        </div>
        {loading ? <div className="flex justify-center py-10"><Spinner /></div> : rows.length === 0 ? <EmptyState title="当前筛选下没有试卷" /> : <div className="overflow-x-auto rounded-md border border-border-subtle"><table className="w-full min-w-[900px] text-left text-sm"><thead className="bg-secondary/60 text-xs text-muted-foreground"><tr><th className="w-10 p-2"></th><th className="p-2">学生 / 考号</th><th className="p-2">班级</th><th className="p-2">扫描状态</th><th className="p-2">批阅进度</th><th className="p-2">异常处理</th><th className="p-2 text-right">操作</th></tr></thead><tbody>
          {rows.map(row => <tr key={row.studentId} className="border-t border-border-subtle hover:bg-secondary/30"><td className="p-2"><input type="checkbox" checked={selected.has(row.studentId)} onChange={() => setSelected(previous => { const next = new Set(previous); if (next.has(row.studentId)) next.delete(row.studentId); else next.add(row.studentId); return next; })} /></td>
            <td className="p-2"><div className="font-medium">{row.name}</div><div className="text-xs text-muted-foreground">{row.studentNumber}</div></td><td className="p-2">{row.className}</td>
            <td className="p-2">{row.scanState === "missing" ? <Badge tone="warning">未扫描</Badge> : row.scanState === "abnormal" ? <Badge tone="danger">识别异常</Badge> : <Badge tone="success">已扫描 {row.pageCount} 页</Badge>}</td>
            <td className="p-2"><span className={row.pending ? "font-medium text-amber-600" : "text-green-600"}>{row.reviewed} / {row.cropTotal}</span>{row.pending > 0 && <span className="ml-1 text-xs">（余 {row.pending}）</span>}</td>
            <td className="p-2">{row.issue ? <div><Badge tone={row.issue.status === "open" ? "danger" : "success"}>{row.issue.status === "open" ? "待处理" : "已处理"}</Badge><div className="mt-1 max-w-[190px] truncate text-xs" title={row.issue.note}>{ISSUE_LABELS[row.issue.type] ?? row.issue.type}：{row.issue.note || "—"}</div></div> : <span className="text-muted-foreground">—</span>}</td>
            <td className="p-2 text-right"><Button size="sm" variant="outline" disabled={!row.pages.length} onClick={() => void openViewer(row)}><Eye />查看原卷</Button></td></tr>)}
        </tbody></table></div>}
      </CardContent></Card>
    {viewing && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"><div className="flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-lg bg-background shadow-xl"><div className="flex items-center justify-between border-b p-3"><div><b>{viewing.name} · {viewing.studentNumber}</b><span className="ml-3 text-sm text-muted-foreground">共 {viewing.pages.length} 页</span></div><Button variant="outline" onClick={closeViewer}><X />关闭</Button></div><div className="flex-1 overflow-auto bg-neutral-800 p-4"><div className="flex flex-col items-center gap-5">{viewing.pages.map(page => <div key={page.recordId} className="w-full max-w-4xl"><div className="mb-1 text-sm text-white">第 {page.layoutPage} 页 · {page.side === "back" ? "背面" : "正面"} · {page.ocrStatus}{page.error ? ` · ${page.error}` : ""}</div>{imageUrls[page.recordId] ? <img src={imageUrls[page.recordId]} alt={`${viewing.name}第${page.layoutPage}页`} className="w-full bg-white object-contain" /> : <div className="rounded bg-white p-10 text-center text-red-600">原图读取失败或没有权限</div>}</div>)}</div></div></div></div>}
  </div>;
}
