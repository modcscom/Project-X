import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  ArrowLeft, ChevronLeft, ChevronRight, ClipboardList, ZoomIn, ZoomOut, RotateCw, RotateCcw, PenLine,
  Maximize2, CircleUserRound, GripVertical, Minimize2
} from "lucide-react";
import { fetchJson, mediaUrl } from "../auth/api";
import { MarkingScorePanel, type MarkingQuestion } from "./MarkingScorePanel";
import { AnnotationOverlay } from "./AnnotationOverlay";
import type { ReviewPoolEntry, ReviewAnnotation, ReviewDraftEntry, ReviewSession, ReviewSubmitResult } from "../../../../shared/types";
import { Button, EmptyState, Spinner } from "./ui/v2";
import { cn } from "../lib/utils";
import { retryMediaTicketImage } from "../lib/mediaTicketRetry";

interface Props {
  examId: number;
  blockId: string;
  teacherId: number;
  onBack: () => void;
}

/** 单份卷子的面板草稿：小题分 + 上次用的给分方式 */
type CropDraft = { questions: Record<string, number>; mode?: "score" | "deduct"; total?: number };

type PoolSummary = {
  totalCount: number;
  reviewedCount: number;
  inPoolCount: number;
  claimedCount: number;
  pendingCount?: number;
  myClaimedCount?: number;
  /** v91：分段批改按「范围」统计（unitLabel/unitTotal/unitReviewed 由服务端给出） */
  unitLabel?: "范围" | "份";
  unitTotal?: number;
  unitReviewed?: number;
};

const clean = (value: number) => Math.round(value * 100) / 100;

/** 评分栏几何（相对阅卷舞台左上角），dock/float 共用存储格式 */
type PanelGeometry = { x: number; y: number; width: number; height: number };

/** 兼容老会话（数字 = 题块总分）与新会话（对象 = 逐小题草稿） */
function normalizeDrafts(raw: ReviewSession["draftScores"] | null | undefined): Record<string, CropDraft> {
  const out: Record<string, CropDraft> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number") {
      out[key] = { questions: {}, total: value };
      continue;
    }
    const entry = value as ReviewDraftEntry | null;
    if (!entry || typeof entry !== "object") continue;
    const questions: Record<string, number> = {};
    for (const [questionNumber, score] of Object.entries(entry.questions ?? {})) {
      const numeric = Number(score);
      if (Number.isFinite(numeric)) questions[String(questionNumber)] = numeric;
    }
    out[key] = { questions, mode: entry.mode, total: entry.total };
  }
  return out;
}

function draftToSession(drafts: Record<string, CropDraft>): Record<number, ReviewDraftEntry> {
  const out: Record<number, ReviewDraftEntry> = {};
  for (const [cropId, draft] of Object.entries(drafts)) {
    out[Number(cropId)] = { questions: draft.questions, mode: draft.mode, total: draft.total };
  }
  return out;
}

export function GradePanel({ examId, blockId, teacherId, onBack }: Props) {
  const [queue, setQueue] = useState<ReviewPoolEntry[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  /** v87：切块图按容器自适应缩放，宽条切块也能铺满作答区，而不是孤零零挂在左上角 */
  const [fitScale, setFitScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [annotateMode, setAnnotateMode] = useState<"text" | "drawing" | false>(false);
  const isTouchDevice = typeof window !== "undefined" && ("ontouchstart" in window || navigator.maxTouchPoints > 0);
  const [drafts, setDrafts] = useState<Record<string, CropDraft>>({});
  const [activeQuestion, setActiveQuestion] = useState<string | null>(null);
  const [deductMode, setDeductMode] = useState(false);
  const [progress, setProgress] = useState<PoolSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [errorTone, setErrorTone] = useState<"success" | "error">("error");
  const [scoringMode, setScoringMode] = useState<string>("block_total");
  const imageRef = useRef<HTMLDivElement>(null);
  const imageElRef = useRef<HTMLImageElement | null>(null);

  // v89：评分栏两种形态——「右侧分栏」（默认，答案与评分左右分布）与「悬浮窗」
  // 悬浮时可拖动位置，并可上下左右拉伸大小，避免挡住作答区。
  const stageRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ dx: number; dy: number; rect: DOMRect } | null>(null);
  const resizeRef = useRef<{ dir: string; startX: number; startY: number; geom: PanelGeometry } | null>(null);
  const dockResizeRef = useRef<{ startX: number; width: number } | null>(null);
  const PANEL_MIN_WIDTH = 300;
  const PANEL_MIN_HEIGHT = 240;
  const [panelMode, setPanelMode] = useState<"dock" | "float">(() => {
    try {
      const raw = window.localStorage.getItem("px.gradingPanelMode");
      if (raw === "float" || raw === "dock") return raw;
    } catch { /* 忽略 */ }
    return "dock";
  });
  const [panelGeom, setPanelGeom] = useState<PanelGeometry | null>(() => {
    try {
      const raw = window.localStorage.getItem("px.gradingPanelGeom");
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PanelGeometry>;
      if (
        Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)
        && Number.isFinite(parsed?.width) && Number.isFinite(parsed?.height)
      ) {
        return { x: Number(parsed.x), y: Number(parsed.y), width: Number(parsed.width), height: Number(parsed.height) };
      }
    } catch { /* 忽略坏存档 */ }
    return null;
  });
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [dockWidth, setDockWidth] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("px.gradingDockWidth");
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= PANEL_MIN_WIDTH) return parsed;
    } catch { /* 忽略 */ }
    return 380;
  });

  const persistPanel = useCallback((next: { mode?: "dock" | "float"; geom?: PanelGeometry | null; dockWidth?: number }) => {
    try {
      if (next.mode) window.localStorage.setItem("px.gradingPanelMode", next.mode);
      if (next.geom !== undefined) {
        if (next.geom) window.localStorage.setItem("px.gradingPanelGeom", JSON.stringify(next.geom));
        else window.localStorage.removeItem("px.gradingPanelGeom");
      }
      if (next.dockWidth) window.localStorage.setItem("px.gradingDockWidth", String(next.dockWidth));
    } catch { /* 存不了就算了 */ }
  }, []);

  const clampGeometry = useCallback((geometry: PanelGeometry, stageWidth: number, stageHeight: number): PanelGeometry => {
    const width = Math.min(Math.max(geometry.width, PANEL_MIN_WIDTH), Math.max(PANEL_MIN_WIDTH, stageWidth - 8));
    const height = Math.min(Math.max(geometry.height, PANEL_MIN_HEIGHT), Math.max(PANEL_MIN_HEIGHT, stageHeight - 8));
    return {
      width,
      height,
      x: Math.min(Math.max(0, geometry.x), Math.max(0, stageWidth - 60)),
      y: Math.min(Math.max(0, geometry.y), Math.max(0, stageHeight - 40))
    };
  }, []);

  // 悬浮模式首次进入：在右侧就地生成几何，之后一切都用绝对定位
  useEffect(() => {
    if (panelMode !== "float" || panelGeom) return;
    const stage = stageRef.current;
    const panel = panelRef.current;
    if (!stage || !panel) return;
    const stageRect = stage.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const width = panelRect.width || 380;
    const height = Math.min(panelRect.height || 560, stageRect.height - 24);
    setPanelGeom({
      x: Math.max(0, stageRect.width - width - 12),
      y: 12,
      width,
      height
    });
  }, [panelMode, panelGeom]);

  // 窗口/区域变化时把悬浮窗收回可见范围
  useEffect(() => {
    if (panelMode !== "float") return;
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setPanelGeom((geometry) => geometry ? clampGeometry(geometry, stage.clientWidth, stage.clientHeight) : geometry);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [panelMode, clampGeometry]);

  const startPanelDrag = (event: React.PointerEvent) => {
    const stage = stageRef.current;
    const panel = panelRef.current;
    if (!stage || !panel) return;
    const rect = stage.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    dragRef.current = { dx: event.clientX - panelRect.left, dy: event.clientY - panelRect.top, rect };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };

  const movePanel = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    const panel = panelRef.current;
    if (!drag || !panel) return;
    const maxX = Math.max(0, drag.rect.width - panel.offsetWidth);
    const maxY = Math.max(0, drag.rect.height - 40);
    setPanelGeom((geometry) => ({
      width: geometry?.width ?? panel.offsetWidth,
      height: geometry?.height ?? panel.offsetHeight,
      x: Math.min(Math.max(0, event.clientX - drag.rect.left - drag.dx), maxX),
      y: Math.min(Math.max(0, event.clientY - drag.rect.top - drag.dy), maxY)
    }));
  };

  const endPanelDrag = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setPanelGeom((geometry) => {
      if (geometry) persistPanel({ geom: geometry });
      return geometry;
    });
  };

  const startPanelResize = (dir: string) => (event: React.PointerEvent) => {
    const stage = stageRef.current;
    const panel = panelRef.current;
    if (!stage || !panel) return;
    const stageRect = stage.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    resizeRef.current = {
      dir,
      startX: event.clientX,
      startY: event.clientY,
      geom: {
        x: panelRect.left - stageRect.left,
        y: panelRect.top - stageRect.top,
        width: panelRect.width,
        height: panelRect.height
      }
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.stopPropagation();
  };

  const resizePanel = (event: React.PointerEvent) => {
    const resize = resizeRef.current;
    const stage = stageRef.current;
    if (!resize || !stage) return;
    const stageWidth = stage.clientWidth;
    const stageHeight = stage.clientHeight;
    const deltaX = event.clientX - resize.startX;
    const deltaY = event.clientY - resize.startY;
    let { x, y, width, height } = resize.geom;
    if (resize.dir.includes("e")) width = resize.geom.width + deltaX;
    if (resize.dir.includes("s")) height = resize.geom.height + deltaY;
    if (resize.dir.includes("w")) {
      width = resize.geom.width - deltaX;
      if (width < PANEL_MIN_WIDTH) width = PANEL_MIN_WIDTH;
      x = resize.geom.x + resize.geom.width - width;
    }
    if (resize.dir.includes("n")) {
      height = resize.geom.height - deltaY;
      if (height < PANEL_MIN_HEIGHT) height = PANEL_MIN_HEIGHT;
      y = resize.geom.y + resize.geom.height - height;
    }
    const next = clampGeometry({ x, y, width, height }, stageWidth, stageHeight);
    setPanelGeom(next);
  };

  const endPanelResize = () => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    setPanelGeom((geometry) => {
      if (geometry) persistPanel({ geom: geometry });
      return geometry;
    });
  };

  const resetPanel = () => {
    setPanelGeom(null);
    setPanelCollapsed(false);
    setDockWidth(380);
    persistPanel({ geom: null, dockWidth: 380 });
  };

  const switchPanelMode = (mode: "dock" | "float") => {
    setPanelMode(mode);
    setPanelCollapsed(false);
    if (mode === "dock") {
      setPanelGeom(null);
      persistPanel({ mode, geom: null });
      return;
    }
    persistPanel({ mode });
  };

  const current = queue[currentIndex];
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const parts = current?.reviewImages;
  const part = parts?.find(image => image.id === selectedPartId) ?? parts?.[0] ?? current;
  const partLabel = (index: number, page: number) => `作文第 ${index + 1} 段（第 ${page} 页）`;

  /** 本任务可见的小题：按分配范围过滤，并剔除满分为 0 的占位小题 */
  const questions = useMemo<MarkingQuestion[]>(() => {
    if (!current) return [];
    const raw = current.questionMaxScores ?? [];
    const scope = current.questionScope && current.questionScope.length > 0
      ? new Set(current.questionScope.map((item) => String(item)))
      : null;
    const scoped = scope ? raw.filter((item) => scope.has(String(item.questionNumber))) : raw;
    const usable = scoped.filter((item) => Number(item.maxScore) > 0);
    return usable.map((item) => ({
      questionNumber: String(item.questionNumber),
      maxScore: Number(item.maxScore),
      scoreType: item.scoreType ?? current.blockType ?? "subjective"
    }));
  }, [current]);

  const perQuestion = questions.length > 0;
  const questionMaxTotal = questions.reduce((sum, item) => sum + item.maxScore, 0);
  const panelMaxScore = perQuestion ? clean(questionMaxTotal) : (current?.maxScore ?? 0);
  const draft = current ? drafts[current.id] : undefined;
  const blockScore = draft?.total ?? current?.score ?? 0;
  const currentTotal = perQuestion
    ? clean(questions.reduce((sum, item) => sum + (draft?.questions[item.questionNumber] ?? 0), 0))
    : blockScore;
  const answeredCount = perQuestion ? questions.filter((item) => draft?.questions[item.questionNumber] !== undefined).length : 0;
  const hasEnteredScore = perQuestion ? answeredCount > 0 : draft?.total !== undefined;
  const scopeActive = Boolean(current?.questionScope && current.questionScope.length > 0);

  const pendingSession = useRef(Promise.resolve());
  const sessionUrl = `/api/review-session/exams/${examId}/blocks/${encodeURIComponent(blockId)}`;
  const fetchQueue = useCallback(async () => {
    const res = await fetchJson<{ data: { entries: ReviewPoolEntry[] } }>(
      `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}?mine=1`
    );
    return res.data.entries;
  }, [examId, blockId]);

  const fetchProgress = useCallback(async () => {
    try {
      const res = await fetchJson<{ ok: boolean; data: PoolSummary }>(
        `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}/summary`
      );
      if (res.ok) setProgress(res.data);
    } catch { /* 顶栏进度失败不影响批阅 */ }
  }, [examId, blockId]);

  // Issue #174: 从试卷池领取下一份（题块总分模式同样走池，避免重复批阅）
  const claimNext = useCallback(async () => {
    if (claiming) return;
    setClaiming(true);
    setError(null);
    try {
      const res = await fetchJson<{ ok: boolean; data?: ReviewPoolEntry; error?: string }>(
        `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}/claim`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }
      );
      if (!res.ok || !res.data) throw new Error(res.error ?? "领卷失败");
      setQueue((prev) => {
        setCurrentIndex(prev.length);
        return [...prev, res.data!];
      });
      void fetchProgress();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setClaiming(false);
    }
  }, [examId, blockId, claiming, fetchProgress]);

  // 选分、翻页和提交都写同一个会话，按操作顺序落库。
  const saveSession = useCallback((idx: number, snapshot: Record<string, CropDraft>, cropId?: string) => {
    const body = JSON.stringify({
      currentIndex: idx,
      positionJson: { zoom, rotation, cropId },
      draftScores: draftToSession(snapshot)
    });
    pendingSession.current = pendingSession.current
      .then(() => fetchJson<void>(sessionUrl, { method: "PUT", body }))
      .catch(() => { setError("阅卷进度未保存，请检查连接后重试。"); setErrorTone("error"); });
  }, [sessionUrl, zoom, rotation]);

  // 加载题块评分配置
  const loadConfig = useCallback(async () => {
    try {
      const res = await fetchJson<{ ok: boolean; data?: { scoringMode?: string } }>(
        `/api/block-grading-config/exams/${examId}/blocks/${encodeURIComponent(blockId)}`
      );
      if (res.ok && res.data?.scoringMode) setScoringMode(res.data.scoringMode);
    } catch { /* 使用默认题块总分模式 */ }
  }, [examId, blockId]);

  // 加载批注
  const activePartId = useRef<string | undefined>(undefined);
  const loadAnnotations = useCallback(async (cropId: string) => {
    try {
      const res = await fetchJson<{ ok: boolean; data: ReviewAnnotation[] }>(
        `/api/review-annotations?cropId=${encodeURIComponent(cropId)}`
      );
      if (activePartId.current === cropId && res.ok) setAnnotations(res.data);
    } catch { if (activePartId.current === cropId) setAnnotations([]); }
  }, []);

  useEffect(() => {
    let active = true;
    setSessionLoaded(false);
    setQueue([]);
    setDrafts({});
    void Promise.all([
      fetchQueue(),
      fetchJson<{ data: ReviewSession | null }>(sessionUrl),
      fetchProgress()
    ]).then(([entries, { data }]) => {
      if (!active) return;
      const savedIndex = entries.findIndex(entry => entry.id === data?.positionJson?.cropId);
      setQueue(entries);
      setCurrentIndex(savedIndex >= 0 ? savedIndex : Math.max(0, Math.min(data?.currentIndex ?? 0, entries.length - 1)));
      setDrafts(normalizeDrafts(data?.draftScores));
    }).catch((err: Error) => {
      if (active) { setError(err.message); setErrorTone("error"); }
    }).finally(() => { if (active) setSessionLoaded(true); });
    return () => { active = false; };
  }, [fetchQueue, sessionUrl, fetchProgress]);

  useEffect(() => { void loadConfig(); }, [loadConfig]);

  // 已批过的卷子（含回评/复核）把逐题分回填到网格，避免面板显示 0 分诱导重复打分
  useEffect(() => {
    if (queue.length === 0) return;
    setDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of queue) {
        const existing = next[item.id];
        const hasDraft = existing && Object.keys(existing.questions).length > 0;
        if (hasDraft) continue;
        const stored = (item.questionScores ?? []).filter((score) => Number(score.maxScore) > 0);
        if (stored.length === 0) continue;
        const questions: Record<string, number> = {};
        for (const score of stored) questions[String(score.questionNumber)] = Number(score.score ?? 0);
        next[item.id] = { questions, mode: existing?.mode, total: existing?.total };
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [queue]);

  // 当前切块变化时加载批注 + 默认选中小题
  useEffect(() => {
    activePartId.current = part?.id;
    setAnnotations([]);
    if (part) loadAnnotations(part.id);
    return () => { activePartId.current = undefined; };
  }, [part?.id, loadAnnotations]);

  useEffect(() => {
    setActiveQuestion(questions[0]?.questionNumber ?? null);
    setSelectedPartId(null);
    setDeductMode(draft?.mode === "deduct");
  }, [current?.id]);  // eslint-disable-line react-hooks/exhaustive-deps

  // v87：作答图按容器自适应（宽条切块铺满、长页切块整页可见），并跟随容器尺寸变化
  const applyFit = useCallback(() => {
    const box = imageRef.current;
    const image = imageElRef.current;
    if (!box || !image) return;
    const naturalWidth = image.naturalWidth || 1;
    const naturalHeight = image.naturalHeight || 1;
    const availableWidth = Math.max(120, box.clientWidth - 24);
    const availableHeight = Math.max(120, box.clientHeight - 24);
    const fit = Math.min(availableWidth / naturalWidth, availableHeight / naturalHeight);
    setFitScale(Number.isFinite(fit) && fit > 0 ? Math.min(Math.max(fit, 0.1), 4) : 1);
  }, []);

  useEffect(() => {
    const box = imageRef.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => applyFit());
    observer.observe(box);
    return () => observer.disconnect();
  }, [applyFit]);

  useEffect(() => {
    setZoom(1);
    const timer = window.setTimeout(applyFit, 60);
    return () => window.clearTimeout(timer);
  }, [current?.id, part?.id, applyFit]);

  // 导航
  const goTo = useCallback((index: number) => {
    const clamped = Math.max(0, Math.min(queue.length - 1, index));
    setCurrentIndex(clamped);
    setZoom(1);
    setRotation(0);
    setAnnotateMode(false);
    saveSession(clamped, drafts, queue[clamped]?.id);
  }, [queue, drafts, saveSession]);

  /** 逐小题给分 */
  const handleQuestionScore = useCallback((questionNumber: string, score: number) => {
    if (!current) return;
    const existing = drafts[current.id] ?? { questions: {} };
    const nextDraft: CropDraft = {
      ...existing,
      questions: { ...existing.questions, [questionNumber]: clean(score) },
      mode: deductMode ? "deduct" : "score"
    };
    const next = { ...drafts, [current.id]: nextDraft };
    setDrafts(next);
    saveSession(currentIndex, next, current.id);
  }, [current, currentIndex, drafts, deductMode, saveSession]);

  /** 整块给分（无小题清单 / 作文 / 题块总分口径） */
  const handleBlockScore = useCallback((score: number) => {
    if (!current) return;
    const nextDraft: CropDraft = { ...(drafts[current.id] ?? { questions: {} }), total: clean(score), mode: deductMode ? "deduct" : "score" };
    const next = { ...drafts, [current.id]: nextDraft };
    setDrafts(next);
    saveSession(currentIndex, next, current.id);
  }, [current, currentIndex, drafts, deductMode, saveSession]);

  // 保存并下一份
  const handleSubmit = useCallback(async () => {
    if (!current || saving || current.reviewIssue) return;
    if (!hasEnteredScore) {
      setError(perQuestion ? "请先给至少一个小题打分再提交" : "请先选择分数再提交，避免误提交 0 分");
      setErrorTone("error");
      return;
    }
    setSaving(true);
    setError(null);

    try {
      const scoresPayload = perQuestion
        ? questions.map((item) => ({
            questionNumber: Number(item.questionNumber),
            scoreType: item.scoreType,
            score: clean(draft?.questions[item.questionNumber] ?? 0)
          }))
        : (() => {
            // 没有小题清单时回退到原有口径：把整块分填给块内每个题号
            const scope = current.questionScope && current.questionScope.length > 0
              ? new Set(current.questionScope.map(Number))
              : null;
            const numbers = scope
              ? current.questionNumbers.filter((q: any) => scope.has(Number(q)))
              : current.questionNumbers;
            const effective = numbers.length > 0 ? numbers : current.questionNumbers;
            return effective.map((q: any) => ({
              questionNumber: Number(q),
              scoreType: current.blockType || "subjective",
              score: blockScore
            }));
          })();

      const res = await fetchJson<ReviewSubmitResult>(
        `/api/review/exams/${examId}/block-crops/${encodeURIComponent(current.id)}/submit`,
        {
          method: "POST",
          body: JSON.stringify({
            scores: scoresPayload,
            // 逐题评分模式不允许带题块总分；题块总分模式带上合计，后端在逐题分自洽时按逐题分落库
            ...(scoringMode === "per_question" ? {} : { blockTotalScore: currentTotal }),
            status: "reviewed",
          }),
        }
      );

      if (res.ok) {
        if (res.rankingsRecalculated === false) {
          setError(`分数已保存，但排名/赋分重算失败：${res.rankingError ?? "未知错误"}，请稍后联系管理员重算`);
          setErrorTone("error");
        } else if (res.assignedScoresRecalculated === false) {
          setError(`分数已保存，但赋分重算失败：${res.assignedScoreError ?? "未知错误"}，请稍后联系管理员重算`);
          setErrorTone("error");
        }
        if (res.disputed) {
          setError(`该卷已标记为争议：${res.disputeReason}`);
          setErrorTone("error");
        }

        // 清除草稿
        const next = { ...drafts };
        delete next[current.id];
        setDrafts(next);

        // Issue #174: 提交后试卷离开已领队列（待复核会回到池中），刷新队列
        // v85: 保存后停在原位置顺延下一份，而不是跳回第 1 份
        const nextLength = Math.max(queue.length - 1, 0);
        const nextIndex = Math.min(currentIndex, Math.max(nextLength - 1, 0));
        setQueue((prev) => prev.filter((item) => item.id !== current.id));
        setCurrentIndex(nextIndex);
        saveSession(nextIndex, next);
        void fetchQueue().then(setQueue).catch((err: Error) => setError(err.message));
        void fetchProgress();
      }
    } catch (err: any) {
      setError(err.message);
      setErrorTone("error");
    }
    setSaving(false);
  }, [
    current, saving, hasEnteredScore, perQuestion, questions, draft, blockScore, currentTotal,
    scoringMode, examId, drafts, queue.length, currentIndex, saveSession, fetchQueue, fetchProgress
  ]);

  // 缩放
  const zoomIn = () => setZoom((z) => Math.min(4, z + 0.25));
  const zoomOut = () => setZoom((z) => Math.max(0.25, z - 0.25));
  const zoomFit = () => { setZoom(1); setRotation(0); };

  // 旋转
  const rotateCW = () => setRotation((r) => (r + 90) % 360);
  const rotateCCW = () => setRotation((r) => (r - 90 + 360) % 360);

  // 滚轮缩放
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY < 0) zoomIn();
      else zoomOut();
    }
  }, []);

  // 保存批注
  const handleSaveAnnotation = useCallback(async (ann: any) => {
    if (!part) return;
    try {
      await fetchJson(`/api/review-annotations`, {
        method: "POST",
        body: JSON.stringify({
          cropId: part.id,
          type: ann.type,
          dataJson: ann.dataJson,
          positionX: ann.x,
          positionY: ann.y,
          width: ann.w,
          height: ann.h,
        }),
      });
      loadAnnotations(part.id);
    } catch { /* silent */ }
  }, [part, loadAnnotations]);

  // 快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, textarea, select"))) return;
      if (e.key === "Enter" && !saving && current) {
        e.preventDefault();
        handleSubmit();
      }
      if (e.key === "ArrowLeft" && currentIndex > 0) {
        goTo(currentIndex - 1);
      }
      if (e.key === "ArrowRight" && currentIndex < queue.length - 1) {
        goTo(currentIndex + 1);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [currentIndex, queue.length, saving, current, handleSubmit, goTo]);

  if (!sessionLoaded) return <div role="status" className="flex justify-center p-6"><Spinner size={20} /></div>;

  if (queue.length === 0) {
    return (
      <div className="p-6">
        <Button variant="outline" icon={<ArrowLeft />} onClick={onBack}>返回</Button>
        <div className="mt-6 flex items-center justify-center">
          <Button variant="primary" loading={claiming} onClick={() => void claimNext()}>
            {claiming ? "领取中..." : "从试卷池领取试卷"}
          </Button>
        </div>
        <EmptyState
          className="mt-4"
          icon={<ClipboardList />}
          title={error || "暂无待阅切块"}
        />
      </div>
    );
  }

  // v91：分段批改按「范围」统计，整块批改按「份」——服务端给 unitX 时以它为准
  const unitLabel = progress?.unitLabel ?? "份";
  const unitTotal = progress?.unitTotal ?? progress?.totalCount ?? 0;
  const unitReviewed = progress?.unitReviewed ?? progress?.reviewedCount ?? 0;
  const pendingCount = progress ? Math.max(0, unitTotal - unitReviewed) : null;
  const progressPercent = progress && unitTotal > 0
    ? Math.round((unitReviewed / unitTotal) * 100)
    : null;

  /* ── 评分栏：分栏宽度拖拽 ── */
  const startDockResize = (event: React.PointerEvent) => {
    dockResizeRef.current = { startX: event.clientX, width: dockWidth };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };
  const resizeDock = (event: React.PointerEvent) => {
    const state = dockResizeRef.current;
    if (!state) return;
    const stageWidth = stageRef.current?.clientWidth ?? window.innerWidth;
    const maxWidth = Math.max(PANEL_MIN_WIDTH, Math.round(stageWidth * 0.7));
    setDockWidth(Math.min(Math.max(state.width - (event.clientX - state.startX), PANEL_MIN_WIDTH), maxWidth));
  };
  const endDockResize = () => {
    if (!dockResizeRef.current) return;
    dockResizeRef.current = null;
    persistPanel({ dockWidth });
  };

  /** 评分栏标题条：分栏时提供「悬浮」，悬浮时提供拖动、停靠、复位、收起 */
  const panelHeader = (mode: "dock" | "float") => (
    <div
      {...(mode === "float"
        ? {
            onPointerDown: startPanelDrag,
            onPointerMove: movePanel,
            onPointerUp: endPanelDrag,
            onPointerCancel: endPanelDrag
          }
        : {})}
      className={cn(
        "flex touch-none select-none items-center gap-1.5 border-b border-border-subtle bg-surface-1 px-2.5 py-1.5 text-[11px] text-muted-foreground",
        mode === "float" && "cursor-move"
      )}
      title={mode === "float" ? "按住这里可以拖动评分栏，边角可拉伸大小" : undefined}
    >
      <GripVertical className={cn("size-3.5", mode === "dock" && "opacity-40")} aria-hidden />
      <span className="font-medium text-foreground">{mode === "float" ? "评分面板 · 可拖动可拉伸" : "评分面板"}</span>
      <div className="ml-auto flex items-center gap-1">
        <button
          type="button"
          onClick={() => switchPanelMode(mode === "dock" ? "float" : "dock")}
          className="rounded px-1.5 py-0.5 hover:bg-card hover:text-foreground"
          title={mode === "dock" ? "改成悬浮窗（可拖动位置与大小）" : "停靠到右侧，与题目左右分布"}
        >
          {mode === "dock" ? "悬浮" : "停靠"}
        </button>
        {mode === "float" && (
          <button
            type="button"
            onClick={resetPanel}
            className="rounded px-1.5 py-0.5 hover:bg-card hover:text-foreground"
          >
            复位
          </button>
        )}
        {mode === "float" && (
          <button
            type="button"
            onClick={() => setPanelCollapsed((value) => !value)}
            aria-label={panelCollapsed ? "展开评分栏" : "收起评分栏"}
            className="rounded p-0.5 hover:bg-card hover:text-foreground"
          >
            {panelCollapsed ? <Maximize2 className="size-3.5" /> : <Minimize2 className="size-3.5" />}
          </button>
        )}
      </div>
    </div>
  );

  const scorePanel = (
    <MarkingScorePanel
      questions={questions}
      perQuestion={perQuestion}
      activeQuestion={activeQuestion}
      onActiveQuestion={setActiveQuestion}
      scores={draft?.questions ?? {}}
      onQuestionScore={handleQuestionScore}
      blockScore={blockScore}
      onBlockScore={handleBlockScore}
      maxScore={panelMaxScore}
      hasHalfPoint={current?.hasHalfPoint === 1}
      deductMode={deductMode}
      onDeductModeChange={(value) => {
        setDeductMode(value);
        if (current) {
          const nextDraft: CropDraft = {
            ...(drafts[current.id] ?? { questions: {} }),
            mode: value ? "deduct" : "score"
          };
          const next = { ...drafts, [current.id]: nextDraft };
          setDrafts(next);
          saveSession(currentIndex, next, current.id);
        }
      }}
      scopeActive={scopeActive}
      saving={saving}
      canSubmit={Boolean(current) && !current?.reviewIssue && hasEnteredScore}
      onSubmit={() => void handleSubmit()}
      error={error ? { message: error, tone: errorTone === "success" ? "success" : "error" } : null}
      disabled={Boolean(current?.reviewIssue)}
      aiContext={current ? { examId, cropId: current.id } : null}
    />
  );

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      {/* 顶栏：试卷信息（左） · 进度与提交（右） */}
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border-subtle bg-card px-3">
        <Button variant="ghost" size="icon-sm" aria-label="返回阅卷列表" onClick={onBack}>
          <ArrowLeft />
        </Button>
        <span className="h-6 w-px shrink-0 bg-border" aria-hidden />

        <div className="flex min-w-0 items-center gap-2">
          <CircleUserRound className="size-7 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0">
            <div className="flex items-baseline gap-2 truncate text-sm font-medium text-foreground">
              <span className="truncate">
                {current?.anonymous
                  ? `匿名试卷 · 第 ${currentIndex + 1} 份`
                  : current?.studentName || (current?.studentId ? `学生 #${current.studentId}` : "未识别学生")}
              </span>
              {!current?.anonymous && current?.studentNumber && (
                <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                  考号 {current.studentNumber}
                </span>
              )}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {current?.blockTitle?.trim()
                || (perQuestion && questions.length > 0
                  ? `第 ${questions[0].questionNumber}${questions.length > 1 ? `–${questions[questions.length - 1].questionNumber}` : ""} 题`
                  : "整块批改")}
              {current?.blockTitle?.trim() && perQuestion && questions.length > 0 && (
                <span> · 第 {questions[0].questionNumber}–{questions[questions.length - 1].questionNumber} 题</span>
              )}
            </div>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-2 whitespace-nowrap">
          {progress && (
            <div className="hidden items-center gap-2 rounded-md border border-border-subtle bg-surface-1 px-2.5 py-1 sm:flex">
              <div className="text-right">
                <div className="text-[11px] leading-tight text-muted-foreground tabular-nums">
                  已阅 <span className="font-semibold text-foreground">{unitReviewed}</span>
                  <span className="mx-0.5">/</span>{unitTotal}
                  <span className="ml-1">{unitLabel}</span>
                  <span className="ml-1.5">剩余 {pendingCount}</span>
                </div>
                <div className="mt-1 h-1 w-24 overflow-hidden rounded-full bg-secondary">
                  <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progressPercent ?? 0}%` }} />
                </div>
              </div>
            </div>
          )}

          <div className="flex items-baseline gap-1 rounded-md bg-accent-soft px-2.5 py-1">
            <span className="text-[11px] text-accent-fg">本题满分</span>
            <span className="text-lg font-semibold leading-none text-accent-fg tabular-nums">{clean(panelMaxScore)}</span>
          </div>

          <div className="flex items-center rounded-md border border-border bg-card">
            <button
              type="button"
              aria-label="上一份"
              title="上一份（←）"
              onClick={() => goTo(currentIndex - 1)}
              disabled={currentIndex <= 0}
              className="inline-flex size-7 items-center justify-center rounded-l-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
            >
              <ChevronLeft className="size-4" />
            </button>
            <span className="min-w-10 border-x border-border-subtle px-1 text-center text-[11px] text-muted-foreground tabular-nums">
              {currentIndex + 1}/{Math.max(queue.length, 1)}
            </span>
            <button
              type="button"
              aria-label="下一份"
              title="下一份（→）"
              onClick={() => goTo(currentIndex + 1)}
              disabled={currentIndex >= queue.length - 1}
              className="inline-flex size-7 items-center justify-center rounded-r-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void claimNext()}
            disabled={claiming}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-3 text-[13px] text-foreground hover:border-accent-border hover:text-accent-fg disabled:cursor-default disabled:opacity-50"
          >
            {claiming ? "领取中..." : "领取下一份"}
          </button>
        </div>
      </header>

      {/* 主体 — 左侧试卷队列 + 作答区 + 评分栏（分栏）或悬浮窗 */}
      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 overflow-hidden"
      >
        {/* 左侧试卷队列：编号 + 已评状态，商业阅卷台的「卷袋」位 */}
        <nav
          aria-label="本次分配试卷队列"
          className="hidden w-14 shrink-0 flex-col border-r border-border-subtle bg-card py-2 sm:flex"
        >
          <div className="mb-1 text-center text-[10px] text-muted-foreground">卷袋</div>
          <div className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto px-1.5">
            {queue.map((item, index) => {
              const scored = Boolean(drafts[item.id] && (drafts[item.id].total !== undefined || Object.keys(drafts[item.id].questions ?? {}).length > 0));
              const activeItem = index === currentIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => goTo(index)}
                  title={item.anonymous ? `第 ${index + 1} 份` : (item.studentName || `第 ${index + 1} 份`)}
                  aria-current={activeItem ? "true" : undefined}
                  className={cn(
                    "relative flex size-9 shrink-0 items-center justify-center rounded-md border text-xs tabular-nums transition-colors",
                    activeItem
                      ? "border-accent-border bg-accent-soft font-semibold text-accent-fg"
                      : scored
                        ? "border-success-border bg-success-soft text-success-fg"
                        : "border-border-subtle bg-card text-muted-foreground hover:bg-secondary hover:text-foreground"
                  )}
                >
                  {index + 1}
                  {scored && !activeItem && (
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-success-bg" aria-hidden />
                  )}
                </button>
              );
            })}
          </div>
          <div className="mt-1 text-center text-[10px] text-muted-foreground tabular-nums">
            {Object.keys(drafts).length} 已给分
          </div>
        </nav>
        {/* 作答图 */}
        <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-secondary">
          {/* 页码切换 + 批改范围提示 */}
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            {parts && parts.length > 1 && parts.map((image, index) => (
              <Button
                key={image.id}
                size="sm"
                variant={image.id === part?.id ? "primary" : "outline"}
                aria-pressed={image.id === part?.id}
                onClick={() => setSelectedPartId(image.id)}
              >
                {partLabel(index, image.pageNumber)}
              </Button>
            ))}
            {scopeActive && (
              <span className="rounded bg-warning-soft px-2 py-0.5 text-xs text-warning-fg">
                只批第 {current?.questionScope?.join("、")} 题{panelMaxScore > 0 ? ` · 本段满分 ${clean(panelMaxScore)}` : ""}
              </span>
            )}
            {!perQuestion && (
              <span className="text-xs text-muted-foreground">
                整块批改（满分 {clean(panelMaxScore)}）
              </span>
            )}
          </div>

          {current?.reviewIssue && (
            <p role="alert" className="mx-3 mb-2 rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">
              {current.reviewIssue}
            </p>
          )}

          {/* 图片区域 */}
          <div
            ref={imageRef}
            className="relative flex min-h-0 flex-1 items-start justify-center overflow-auto p-4"
            onWheel={handleWheel}
          >
            {current && part && !current.reviewIssue && (
              <div
                className="relative origin-center transition-transform duration-(--px-dur-2) ease-standard"
                style={{ transform: `scale(${clean(fitScale * zoom)}) rotate(${rotation}deg)` }}
              >
                <img
                  ref={imageElRef}
                  src={mediaUrl(part.imageUrl)}
                  alt={parts?.length ? partLabel(parts.findIndex(p => p.id === part.id), part.pageNumber) : current.blockTitle || "作答切块"}
                  className="block bg-card shadow-sm"
                  draggable={false}
                  onLoad={applyFit}
                  onError={(event) => { retryMediaTicketImage(event.currentTarget); }}
                />
                <AnnotationOverlay
                  key={part.id}
                  cropId={part.id}
                  imageWidth={part.widthPx || 800}
                  imageHeight={part.heightPx || 600}
                  mode={annotateMode}
                  existingAnnotations={annotations}
                  onSaveAnnotation={handleSaveAnnotation}
                />
              </div>
            )}
          </div>

          {/* 工具栏 */}
          <div className="flex min-h-12 flex-wrap items-center gap-1 border-t border-border-subtle bg-card px-3 py-1.5">
            <Button variant="ghost" size="icon" aria-label="缩小" onClick={zoomOut}><ZoomOut /></Button>
            <span className="min-w-10 text-center text-xs text-muted-foreground tabular-nums">{Math.round(clean(fitScale * zoom) * 100)}%</span>
            <button
              type="button"
              onClick={() => setZoom(fitScale > 0 ? clean(1 / fitScale) : 1)}
              className="rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
              title="按扫描原尺寸显示（100%）"
            >
              原尺寸
            </button>
            <Button variant="ghost" size="icon" aria-label="放大" onClick={zoomIn}><ZoomIn /></Button>
            <Button variant="ghost" size="icon" aria-label="适应窗口" onClick={zoomFit}><Maximize2 /></Button>
            <div className="mx-1 h-5 w-px bg-border" aria-hidden />
            <Button variant="ghost" size="icon" aria-label="逆时针旋转" onClick={rotateCCW}><RotateCcw /></Button>
            <Button variant="ghost" size="icon" aria-label="顺时针旋转" onClick={rotateCW}><RotateCw /></Button>
            <div className="mx-1 h-5 w-px bg-border" aria-hidden />
            <Button
              variant="ghost"
              size="icon"
              aria-label="批注"
              aria-pressed={Boolean(annotateMode)}
              className={cn(annotateMode && "bg-primary text-primary-foreground hover:bg-primary-hover hover:text-primary-foreground")}
              onClick={() => setAnnotateMode(annotateMode ? false : (isTouchDevice ? "drawing" : "text"))}
            >
              <PenLine />
            </Button>
            <span className="ml-auto hidden text-[11px] text-muted-foreground lg:inline">
              Ctrl + 滚轮缩放
            </span>
          </div>
        </section>

        {/* 评分栏：默认「右侧分栏」与题目左右分布，也可以切成悬浮窗自由拖动/拉伸 */}
        {panelMode === "dock" ? (
          <aside
            className="relative flex h-full min-h-0 shrink-0 flex-col border-l border-border-subtle bg-card"
            style={{ width: dockWidth }}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整评分栏宽度"
              title="拖动调整评分栏宽度"
              onPointerDown={startDockResize}
              onPointerMove={resizeDock}
              onPointerUp={endDockResize}
              onPointerCancel={endDockResize}
              className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-ew-resize touch-none bg-transparent hover:bg-primary/30"
            />
            {panelHeader("dock")}
            <div className="flex min-h-0 flex-1 flex-col">{scorePanel}</div>
          </aside>
        ) : (
          <div
            ref={panelRef}
            className="absolute z-30 flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
            style={panelGeom
              ? {
                  left: panelGeom.x,
                  top: panelGeom.y,
                  width: panelGeom.width,
                  ...(panelCollapsed ? {} : { height: panelGeom.height })
                }
              : { right: 12, top: 12, width: 380, maxHeight: "calc(100% - 24px)" }}
          >
            {panelHeader("float")}
            {!panelCollapsed && <div className="flex min-h-0 flex-1 flex-col">{scorePanel}</div>}

            {!panelCollapsed && ([
              { dir: "n", cls: "inset-x-3 -top-1 h-2 cursor-ns-resize" },
              { dir: "s", cls: "inset-x-3 -bottom-1 h-2 cursor-ns-resize" },
              { dir: "e", cls: "-right-1 inset-y-3 w-2 cursor-ew-resize" },
              { dir: "w", cls: "-left-1 inset-y-3 w-2 cursor-ew-resize" },
              { dir: "ne", cls: "-right-1 -top-1 size-3 cursor-nesw-resize" },
              { dir: "nw", cls: "-left-1 -top-1 size-3 cursor-nwse-resize" },
              { dir: "se", cls: "-right-1 -bottom-1 size-3 cursor-nwse-resize" },
              { dir: "sw", cls: "-left-1 -bottom-1 size-3 cursor-nesw-resize" }
            ] as const).map((handle) => (
              <div
                key={handle.dir}
                role="separator"
                aria-label={`调整评分栏大小（${handle.dir}）`}
                onPointerDown={startPanelResize(handle.dir)}
                onPointerMove={resizePanel}
                onPointerUp={endPanelResize}
                onPointerCancel={endPanelResize}
                className={cn("absolute z-10 touch-none", handle.cls)}
              />
            ))}

            {!panelCollapsed && (
              <div className="pointer-events-none absolute bottom-0 right-0 z-10 m-0.5 text-muted-foreground/40">
                <GripVertical className="size-3" aria-hidden />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}