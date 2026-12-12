import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Save, Sparkles } from "lucide-react";
import { Button, Kbd } from "./ui/v2";
import { cn } from "../lib/utils";

/**
 * MarkingScorePanel —— 阅卷台右侧评分面板（v86）
 *
 * 参照成熟网阅软件的单题批改台：
 * 顶部「本题得分 / 满分」大字 → 得分模式·扣分模式切换 → 小题网格 →
 * 当前小题分值键盘（点数字即定分）→ 零分/满分/自定义分值 → 保存并下一份。
 *
 * 纯受控组件：分数与当前小题都由 GradePanel 持有，这里只负责呈现与回调，
 * 便于「逐小题给分」「题块总分给分」「段内给分」三种口径复用同一套界面。
 */

export type MarkingQuestion = {
  questionNumber: string;
  maxScore: number;
  scoreType: string;
};

type Props = {
  /** 本面板涉及的小题（已按分配范围过滤），空数组 = 按题块总分给分 */
  questions: MarkingQuestion[];
  /** true = 逐小题给分；false = 整块给分（题块总分模式 / 作文 / 无小题清单） */
  perQuestion: boolean;
  activeQuestion: string | null;
  onActiveQuestion: (questionNumber: string) => void;
  /** 逐小题分数：题号 → 分数 */
  scores: Record<string, number>;
  onQuestionScore: (questionNumber: string, score: number) => void;
  /** 整块分数（perQuestion=false 时使用） */
  blockScore: number;
  onBlockScore: (score: number) => void;
  /** 面板总满分：逐小题时为各小题满分之和，整块时为题块满分 */
  maxScore: number;
  hasHalfPoint: boolean;
  deductMode: boolean;
  onDeductModeChange: (value: boolean) => void;
  /** 本次任务是否缩小到了块内部分小题 */
  scopeActive: boolean;
  saving: boolean;
  canSubmit: boolean;
  onSubmit: () => void;
  error: { message: string; tone: "error" | "success" } | null;
  disabled?: boolean;
  /** AI 预评上下文（考试 + 当前切块）；缺省时不显示 AI 入口 */
  aiContext?: { examId: number; cropId: string } | null;
};

const clean = (value: number) => Math.round(value * 100) / 100;
const label = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

export function MarkingScorePanel({
  questions,
  perQuestion,
  activeQuestion,
  onActiveQuestion,
  scores,
  onQuestionScore,
  blockScore,
  onBlockScore,
  maxScore,
  hasHalfPoint,
  deductMode,
  onDeductModeChange,
  scopeActive,
  saving,
  canSubmit,
  onSubmit,
  error,
  disabled,
  aiContext
}: Props) {
  const step = hasHalfPoint ? 0.5 : 1;
  /** v87：打分后自动跳到下一个未给分小题（默认开，和成熟网阅软件一致） */
  const [autoNext, setAutoNext] = useState(true);
  /* AI 预评（v90）：只出建议，教师在下面点「采纳」才写入分值 */
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResult, setAiResult] = useState<{
    suggestions: Array<{ questionNumber: string; maxScore: number; score: number; reason: string }>;
    comment: string;
    model: string;
    providerName: string;
  } | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  useEffect(() => {
    setAiResult(null);
    setAiError(null);
    setAiLoading(false);
  }, [aiContext?.cropId]);

  const runAiSuggest = async () => {
    if (!aiContext || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await fetch("/api/review-ai/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ examId: aiContext.examId, cropId: aiContext.cropId })
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.ok) throw new Error(payload?.error || `AI 预评失败（HTTP ${res.status}）`);
      setAiResult(payload.data);
    } catch (err: any) {
      setAiError(err?.message ?? "AI 预评失败");
    } finally {
      setAiLoading(false);
    }
  };
  const active = perQuestion ? (questions.find((q) => q.questionNumber === activeQuestion) ?? questions[0] ?? null) : null;
  const activeMax = perQuestion ? (active?.maxScore ?? 0) : maxScore;
  const activeValue = perQuestion
    ? (active ? scores[active.questionNumber] ?? null : null)
    : blockScore;
  const total = perQuestion
    ? questions.reduce((sum, q) => sum + (scores[q.questionNumber] ?? 0), 0)
    : (Number.isFinite(blockScore) ? blockScore : 0);
  const gradedCount = perQuestion ? questions.filter((q) => scores[q.questionNumber] !== undefined).length : 0;

  /** 键盘取值：0..满分按步进枚举；按钮过多（>41）时退化为步进按钮 + 输入框 */
  const keypadValues = useMemo(() => {
    if (activeMax <= 0) return [];
    const count = Math.floor(activeMax / step) + 1;
    if (count > 41) return [];
    const values: number[] = [];
    for (let v = 0; v <= activeMax + 1e-9; v = clean(v + step)) values.push(clean(v));
    return values;
  }, [activeMax, step]);

  const commit = (value: number) => {
    if (disabled) return;
    const clamped = clean(Math.max(0, Math.min(value, activeMax)));
    if (perQuestion && active) {
      onQuestionScore(active.questionNumber, clamped);
      // 给了分就自动挪到下一个还没打分的题，减少鼠标移动
      if (autoNext) {
        const index = questions.findIndex((q) => q.questionNumber === active.questionNumber);
        for (let cursor = index + 1; cursor < questions.length; cursor += 1) {
          if (scores[questions[cursor].questionNumber] === undefined) {
            onActiveQuestion(questions[cursor].questionNumber);
            break;
          }
        }
      }
    }
    if (!perQuestion) onBlockScore(clamped);
  };

  /** 键盘上的数字在两种模式下的含义不同：得分模式=给多少分，扣分模式=从满分扣多少 */
  const clickKey = (value: number) => commit(deductMode ? activeMax - value : value);
  const selectedKey = activeValue == null ? null : (deductMode ? clean(activeMax - activeValue) : clean(activeValue));

  const cellClass = (isActive: boolean, hasScore: boolean) =>
    cn(
      "relative flex min-h-11 flex-col items-center justify-center rounded-lg border text-sm font-medium tabular-nums",
      "transition-colors duration-(--px-dur-1) ease-standard outline-none focus-visible:shadow-focus",
      isActive
        ? "border-primary bg-primary text-primary-foreground"
        : hasScore
          ? "border-success/40 bg-success-soft text-success-foreground"
          : "border-border bg-card text-foreground hover:border-border-strong"
    );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      {/* 本题得分 */}
      <div className="border-b border-border-subtle px-4 pb-3 pt-4">
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-medium text-foreground">{scopeActive ? "本段得分" : "本题得分"}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            满分 {label(maxScore)}
            {perQuestion && <span> · 共 {questions.length} 个小题</span>}
          </span>
        </div>
        <div className="mt-1 flex items-end gap-2">
          <span className="text-5xl font-semibold leading-none text-primary tabular-nums">{label(clean(total))}</span>
          <span className="pb-1 text-sm text-muted-foreground">分</span>
          {activeValue != null && (
            <span className="ml-auto pb-1 text-xs text-muted-foreground tabular-nums">
              {deductMode ? `扣 ${label(clean(activeMax - activeValue))}` : `本题 ${label(clean(activeValue))} / ${label(activeMax)}`}
            </span>
          )}
        </div>

        {aiContext && (
          <div className="mt-3 rounded-lg border border-dashed border-accent-border bg-accent-soft/50 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1 text-[11px] font-medium text-accent-fg">
                <Sparkles className="size-3.5" aria-hidden /> AI 预评
              </span>
              <button
                type="button"
                onClick={() => void runAiSuggest()}
                disabled={aiLoading || disabled}
                className="cursor-pointer rounded border border-accent-border bg-card px-2 py-0.5 text-[11px] text-accent-fg hover:bg-accent-soft disabled:cursor-default disabled:opacity-50"
              >
                {aiLoading ? "判分中…" : aiResult ? "重新预评" : "开始预评"}
              </button>
            </div>
            {aiError && (
              <p className="mt-1.5 text-[11px] leading-relaxed text-destructive-fg">{aiError}</p>
            )}
            {aiResult && (
              <div className="mt-1.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>建议分值（点击采纳，仅写入草稿）</span>
                  <button
                    type="button"
                    onClick={() => {
                      for (const item of aiResult.suggestions) onQuestionScore(item.questionNumber, item.score);
                    }}
                    className="cursor-pointer rounded px-1.5 py-0.5 text-accent-fg hover:bg-card"
                  >
                    全部采纳
                  </button>
                </div>
                <ul className="mt-1 flex flex-col gap-1">
                  {aiResult.suggestions.map((item) => (
                    <li key={item.questionNumber} className="flex items-start gap-2 rounded bg-card px-2 py-1 text-[11px]">
                      <span className="shrink-0 font-medium text-foreground tabular-nums">
                        {item.questionNumber} 题 {label(item.score)}/{label(item.maxScore)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={item.reason}>
                        {item.reason || "—"}
                      </span>
                      <button
                        type="button"
                        onClick={() => onQuestionScore(item.questionNumber, item.score)}
                        className="shrink-0 cursor-pointer rounded border border-accent-border px-1.5 text-accent-fg hover:bg-accent-soft"
                      >
                        采纳
                      </button>
                    </li>
                  ))}
                </ul>
                {aiResult.comment && (
                  <p className="mt-1 text-[11px] leading-relaxed text-secondary-foreground">评语：{aiResult.comment}</p>
                )}
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {aiResult.providerName} · {aiResult.model} · 仅供参考，提交前请复核
                </p>
              </div>
            )}
          </div>
        )}
        <div className="mt-3 grid grid-cols-2 gap-1 rounded-lg bg-secondary p-1 text-sm">
          <button
            type="button"
            aria-pressed={!deductMode}
            onClick={() => onDeductModeChange(false)}
            className={cn(
              "cursor-pointer rounded-md py-2 font-medium transition-colors",
              !deductMode ? "bg-primary text-primary-foreground shadow-sm" : "text-secondary-foreground hover:text-foreground"
            )}
          >
            得分模式
          </button>
          <button
            type="button"
            aria-pressed={deductMode}
            onClick={() => onDeductModeChange(true)}
            className={cn(
              "cursor-pointer rounded-md py-2 font-medium transition-colors",
              deductMode ? "bg-primary text-primary-foreground shadow-sm" : "text-secondary-foreground hover:text-foreground"
            )}
          >
            扣分模式
          </button>
        </div>
      </div>

      {/* 小题网格 */}
      {perQuestion && questions.length > 0 && (
        <div className="border-b border-border-subtle px-4 py-3">
          <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
            <span>共 {questions.length} 个小题</span>
            <span className="tabular-nums">已给分 {gradedCount} / {questions.length}</span>
          </div>
          <div className={cn("grid gap-1.5", questions.length === 1 ? "grid-cols-1" : questions.length > 8 ? "grid-cols-5" : "grid-cols-4")}>
            {questions.map((question) => {
              const isActive = active?.questionNumber === question.questionNumber;
              const hasScore = scores[question.questionNumber] !== undefined;
              return (
                <button
                  key={question.questionNumber}
                  type="button"
                  onClick={() => onActiveQuestion(question.questionNumber)}
                  aria-pressed={isActive}
                  title={`第 ${question.questionNumber} 题 · 满分 ${label(question.maxScore)}${hasScore ? ` · 已给 ${label(scores[question.questionNumber])} 分` : ""}`}
                  className={cn(cellClass(isActive, hasScore), "min-h-12")}
                >
                  <span className="leading-none">{question.questionNumber}</span>
                  <span
                    className={cn(
                      "mt-0.5 text-[10px] leading-none tabular-nums",
                      isActive ? "text-primary-foreground/80" : "text-muted-foreground"
                    )}
                  >
                    {hasScore ? `${label(scores[question.questionNumber])}/${label(question.maxScore)}` : `/${label(question.maxScore)}`}
                  </span>
                  {hasScore && !isActive && (
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-success" aria-hidden />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 当前小题键盘 */}
      <div className="flex-1 px-4 py-3">
        <div className="mb-2 flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">
            {perQuestion && active ? `第 ${active.questionNumber} 题 · 满分 ${label(activeMax)}` : `整块给分 · 满分 ${label(maxScore)}`}
          </span>
          <span className="text-muted-foreground">{deductMode ? "点数字 = 扣除" : "点数字 = 给分"}</span>
        </div>

        {keypadValues.length > 0 ? (
          <div className={cn("grid gap-1.5", keypadValues.length > 8 ? "grid-cols-5" : "grid-cols-4")}>
            {keypadValues.map((value) => {
              const isSelected = selectedKey != null && Math.abs(selectedKey - value) <= 1e-9;
              return (
                <button
                  key={value}
                  type="button"
                  disabled={disabled}
                  onClick={() => clickKey(value)}
                  aria-pressed={isSelected}
                  className={cn(
                    "flex min-h-14 cursor-pointer items-center justify-center rounded-lg border text-lg font-medium tabular-nums",
                    "transition-colors duration-(--px-dur-1) ease-standard outline-none focus-visible:shadow-focus",
                    isSelected
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground hover:border-border-strong hover:bg-secondary",
                    disabled && "cursor-default opacity-50"
                  )}
                >
                  {label(value)}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => commit((activeValue ?? 0) - step)}>
              −{step}
            </Button>
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => commit((activeValue ?? 0) + step)}>
              +{step}
            </Button>
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => commit(0)}>零分</Button>
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => commit(activeMax)}>满分</Button>
          </div>
        )}

        {/* 快捷：零分 / 满分 / 自定义 */}
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => commit(0)}
            className={cn(
              "min-h-10 cursor-pointer rounded-lg border border-border bg-card text-sm font-medium text-foreground",
              "hover:border-border-strong hover:bg-secondary disabled:cursor-default disabled:opacity-50",
              activeValue === 0 && "border-destructive/40 bg-destructive-soft text-destructive-fg"
            )}
          >
            零分
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => commit(activeMax)}
            className={cn(
              "min-h-10 cursor-pointer rounded-lg border border-border bg-card text-sm font-medium text-foreground",
              "hover:border-border-strong hover:bg-secondary disabled:cursor-default disabled:opacity-50",
              activeValue != null && Math.abs(activeValue - activeMax) <= 1e-9 && "border-success/40 bg-success-soft text-success-foreground"
            )}
          >
            满分 {label(activeMax)}
          </button>
        </div>

        <div className="mt-2 flex items-center gap-2">
          <label htmlFor="marking-custom-score" className="shrink-0 text-xs text-muted-foreground">
            自定义分值
          </label>
          <input
            id="marking-custom-score"
            type="number"
            inputMode="decimal"
            min={0}
            max={activeMax}
            step={step}
            disabled={disabled}
            value={activeValue ?? ""}
            onChange={(event) => {
              const raw = event.target.value;
              if (raw === "") return;
              const parsed = Number(raw);
              if (Number.isFinite(parsed)) commit(parsed);
            }}
            placeholder={`0 - ${label(activeMax)}`}
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm tabular-nums text-foreground outline-none focus-visible:shadow-focus"
          />
        </div>

        {perQuestion && (
          <label htmlFor="marking-auto-next" className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              id="marking-auto-next"
              type="checkbox"
              checked={autoNext}
              onChange={(event) => setAutoNext(event.target.checked)}
              className="size-3.5 rounded border-border"
            />
            打分后自动跳到下一个未打分小题
          </label>
        )}

        {perQuestion && gradedCount < questions.length && (
          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
            还有 {questions.length - gradedCount} 个小题未给分，保存时按 0 分计入本卷。
          </p>
        )}
        {scopeActive && (
          <p className="mt-1 text-[11px] leading-relaxed text-warning-fg">
            本任务只批分配范围内的题，其余题由其他教师批改。
          </p>
        )}
      </div>

      {/* 提交区 */}
      <div className="sticky bottom-0 border-t border-border-subtle bg-card px-4 py-3">
        {error && (
          <div
            role="status"
            className={cn(
              "mb-2 flex items-start gap-2 rounded-lg px-3 py-2 text-sm",
              error.tone === "success" ? "bg-success-soft text-success-foreground" : "bg-destructive-soft text-destructive-fg"
            )}
          >
            {error.tone === "success"
              ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
              : <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />}
            <span className="min-w-0">{error.message}</span>
          </div>
        )}
        <Button
          variant="primary"
          block
          className="min-h-13 text-base [touch-action:manipulation]"
          icon={<Save className="size-5" />}
          loading={saving}
          disabled={!canSubmit}
          onClick={onSubmit}
        >
          {saving ? "保存中..." : "保存并下一份"}
        </Button>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-1 text-[11px] text-muted-foreground">
          <Kbd>Enter</Kbd> 保存并下一份 · <Kbd>←</Kbd> <Kbd>→</Kbd> 翻页 · 滚轮 缩放
        </div>
      </div>
    </div>
  );
}
