// AnswerKeyScorePanel — 上传「参考答案及评分标准」，自动把每道题的分值回填到答题卡。
// 流程：选文件 → 服务端解析（规则解析，不写库）→ 预览「原分值 → 新分值」→ 教师可改 → 应用。
import { useRef, useState } from "react";
import { FileUp, Sparkles, TriangleAlert } from "lucide-react";
import { authFetch, fetchJson } from "../auth/api";
import { Button, Input, Panel } from "../components/ui/v2";

type ParsedQuestion = { number: number; score: number; blanks?: number; answer?: string };
type ParsedSection = { title: string; kind: string; total?: number; perBlank?: number; perQuestion?: number; questions: ParsedQuestion[] };
type ParsedTable = { sections: ParsedSection[]; grandTotal: number; warnings: string[] };

type PlanItem = { blockId: string; blockTitle: string; number: number; from: number; to: number };
type AnswerItem = { blockId: string; number: number; from: string; to: string };
type ParsePlan = { subjective: PlanItem[]; objective: PlanItem[]; answers: AnswerItem[]; unmatched: number[] };

type ParseResponse = { ok: boolean; table: ParsedTable; plan: ParsePlan; warnings: string[] };

/** 预览里的一行：把主观/客观合并显示，按题号排序 */
type Row = {
  kind: "subjective" | "objective";
  blockId: string;
  blockTitle: string;
  number: number;
  from: number;
  to: number;
  answerFrom?: string;
  answerTo?: string;
};

function toRows(plan: ParsePlan): Row[] {
  return [
    ...plan.subjective.map((item) => ({ kind: "subjective" as const, ...item })),
    ...plan.objective.map((item) => {
      const answer = plan.answers.find((a) => a.blockId === item.blockId && a.number === item.number);
      return {
        kind: "objective" as const,
        ...item,
        answerFrom: answer?.from ?? "",
        answerTo: answer?.to ?? "",
      };
    }),
  ].sort((a, b) => a.number - b.number);
}

export function AnswerKeyScorePanel({ cardId, onApplied }: { cardId: string; onApplied: () => void | Promise<void> }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [message, setMessage] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [parseInfo, setParseInfo] = useState<string>("");

  const parse = async (file: File) => {
    setBusy(true);
    setMessage(null);
    setRows(null);
    setWarnings([]);
    try {
      const form = new FormData();
      form.append("file", file);
      // 走 authFetch：同源 cookie / 跨源 Bearer / API base 都由它统一处理
      const response = await authFetch(`/api/cards/${encodeURIComponent(cardId)}/answer-key-scores/parse`, {
        method: "POST",
        body: form,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMessage({ text: body.message || body.error || "解析失败", tone: "err" });
        return;
      }
      const parsed = body as ParseResponse;
      setRows(toRows(parsed.plan));
      setWarnings(parsed.warnings ?? []);
      const questionCount = parsed.plan.subjective.length + parsed.plan.objective.length;
      setParseInfo(`识别到 ${parsed.table.sections.length} 个大题、${questionCount} 道题，合计 ${parsed.table.grandTotal} 分`);
      if (questionCount === 0) {
        setMessage({ text: "没有匹配到答题卡上的题号，请确认答案文件和答题卡是同一份试卷", tone: "err" });
      }
    } catch (error: any) {
      setMessage({ text: error?.message || "解析失败", tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (index: number, patch: Partial<Row>) => {
    setRows((prev) => (prev ? prev.map((row, i) => (i === index ? { ...row, ...patch } : row)) : prev));
  };

  const apply = async () => {
    if (!rows || rows.length === 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const plan = {
        subjective: rows.filter((row) => row.kind === "subjective").map((row) => ({ blockId: row.blockId, number: row.number, to: row.to })),
        objective: rows.filter((row) => row.kind === "objective").map((row) => ({ blockId: row.blockId, number: row.number, to: row.to })),
        answers: rows
          .filter((row) => row.kind === "objective" && row.answerTo && row.answerTo.trim())
          .map((row) => ({ blockId: row.blockId, number: row.number, to: row.answerTo!.trim().toUpperCase() })),
      };
      const result = await fetchJson<{ ok: boolean; updated?: { subjective: number; objective: number; answers: number }; message?: string }>(
        `/api/cards/${encodeURIComponent(cardId)}/answer-key-scores/apply`,
        { method: "POST", body: JSON.stringify({ plan }) },
      );
      if (result.ok) {
        const updated = result.updated;
        setMessage({
          text: `已写入：主观题 ${updated?.subjective ?? 0} 题、客观题 ${updated?.objective ?? 0} 题${updated?.answers ? `、答案键 ${updated.answers} 题` : ""}。请检查预览图上的分值。`,
          tone: "ok",
        });
        await onApplied();
      } else {
        setMessage({ text: result.message || "写入失败", tone: "err" });
      }
    } catch (error: any) {
      setMessage({ text: error?.message || "写入失败", tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel className="shrink-0">
      <div className="flex items-center justify-between border-b border-border-subtle px-3 py-2.5">
        <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Sparkles size={14} aria-hidden /> 参考答案自动配分值
        </span>
      </div>
      <div className="flex flex-col gap-3 p-3">
        <p className="m-0 text-xs text-muted-foreground">
          上传本次试卷的「参考答案及评分标准」（PDF/DOCX/TXT），自动读出每道题的分值并回填到答题卡；
          先预览再写入，不会直接改。
        </p>
        <input
          ref={fileRef}
          type="file"
          accept=".pdf,.docx,.txt"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void parse(file);
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>
            <FileUp size={14} /> {busy ? "处理中…" : rows ? "换一份答案" : "选择答案文件"}
          </Button>
          {parseInfo && <span className="text-xs text-muted-foreground">{parseInfo}</span>}
        </div>

        {message && (
          <p className={`m-0 rounded-md px-2 py-1.5 text-xs ${message.tone === "ok" ? "bg-success-soft text-success-fg" : "bg-destructive-soft text-destructive-fg"}`}>
            {message.text}
          </p>
        )}

        {warnings.length > 0 && (
          <div className="flex flex-col gap-1 rounded-md border border-warning-border bg-warning-soft p-2 text-xs text-warning-fg">
            {warnings.map((warning, index) => (
              <p key={index} className="m-0 flex items-start gap-1.5">
                <TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden />
                {warning}
              </p>
            ))}
          </div>
        )}

        {rows && rows.length > 0 && (
          <>
            <div className="max-h-64 overflow-auto rounded-md border border-border-subtle">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-secondary text-secondary-foreground">
                  <tr>
                    <th className="px-2 py-1 text-left font-medium">题号</th>
                    <th className="px-2 py-1 text-left font-medium">分值</th>
                    <th className="px-2 py-1 text-left font-medium">原分值</th>
                    <th className="px-2 py-1 text-left font-medium">答案</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={`${row.blockId}-${row.number}`} className="border-t border-border-subtle">
                      <td className="px-2 py-1 tabular-nums">{row.number}</td>
                      <td className="px-2 py-1">
                        <Input
                          type="number"
                          min={0}
                          step={0.5}
                          value={row.to}
                          className="h-7 w-20 tabular-nums"
                          aria-label={`第 ${row.number} 题分值`}
                          onChange={(event) => updateRow(index, { to: Number(event.target.value) })}
                        />
                      </td>
                      <td className="px-2 py-1 tabular-nums text-muted-foreground">
                        {row.from === row.to ? "" : row.from}
                      </td>
                      <td className="px-2 py-1">
                        {row.kind === "objective" ? (
                          <Input
                            value={row.answerTo ?? ""}
                            className="h-7 w-20"
                            aria-label={`第 ${row.number} 题答案`}
                            onChange={(event) => updateRow(index, { answerTo: event.target.value })}
                          />
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="primary" size="sm" disabled={busy} onClick={apply}>
                写入答题卡（{rows.length} 题）
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRows(null)}>
                取消
              </Button>
            </div>
          </>
        )}
      </div>
    </Panel>
  );
}
