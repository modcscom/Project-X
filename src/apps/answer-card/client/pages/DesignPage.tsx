// DesignPage — 答题卡设计器（严格按 design/designer-sandbox.html + demo.html 视觉规格）
// 两级流程：select=卡片画廊 / editor=三栏工作台
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  FileDown,
  FileUp,
  ListPlus,
  LayoutGrid,
  List,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Save,
  SquarePen,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { Group, Panel as ResizePanel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { useWorkspace } from "../WorkspaceContext";
import type { ObjectiveBlock, SubjectiveBlock } from "../../../../shared/types";
import { CURRENT_LAYOUT_VERSION } from "../../../../shared/defaultCard";
import type { AnswerCard, LayoutDocument } from "../../../../shared/types";
import { fetchJson } from "../auth/api";
import { cn } from "../lib/utils";
import { CardPreview, ObjectiveEditor, SubjectiveEditor } from "./DesignEditors";
import { AnswerKeyScorePanel } from "./AnswerKeyScorePanel";
import {
  Button,
  Card,
  CardDescription,
  CardTitle,
  ContextItem,
  ContextPanel,
  ContextPanelBody,
  ContextPanelHeader,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectItem,
} from "../components/ui/v2";

function formatDate(d?: string) {
  if (!d) return "";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return d;
  return date.toLocaleDateString("zh-CN");
}

export function DesignPage() {
  const {
    card,
    cards,
    layout,
    selectedBlockId,
    setSelectedBlockId,
    designScreen,
    setDesignScreen,
    loadCard,
    createCard,
    deleteCard,
    refreshCards,
    flushPendingCardSave,
    saveCard,
    exportPdfForCurrentCard,
    updateCard,
    updateBlock,
    moveBlock,
    removeBlock,
    addObjectiveBlock,
    addSubjectiveBlock,
    addBlankBlock,
    addEssayBlock,
    uploadImage,
    subjectiveBlockKindLabel,
    isBusy,
    autoSaveState,
    autoSaveLabel,
    canDesign,
  } = useWorkspace();

  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; cardId: string } | null>(null);
  const [galleryMode, setGalleryMode] = useState<"grid" | "list">(() => localStorage.getItem("answer-card-gallery-mode") === "list" ? "list" : "grid");
  const [selectedCardIds, setSelectedCardIds] = useState<Set<string>>(new Set());
  const [batchRunning, setBatchRunning] = useState(false);
  const switchGalleryMode = (mode: "grid" | "list") => {
    setGalleryMode(mode);
    localStorage.setItem("answer-card-gallery-mode", mode);
  };
  useEffect(() => {
    const ids = new Set(cards.map(c => c.id));
    setSelectedCardIds(previous => new Set([...previous].filter(id => ids.has(id))));
  }, [cards]);

  const selectedBlock = card ? (card.bodyBlocks.find((b) => b.id === selectedBlockId) ?? null) : null;

  // 右栏检查器：以标签页分离「基本信息」与「选中块设置」，避免同窄栏内堆叠混淆。
  const [inspectorTab, setInspectorTab] = useState<"info" | "block">("info");
  useEffect(() => {
    setInspectorTab(selectedBlock ? "block" : "info");
  }, [selectedBlock?.id]);

  // 三栏工作台（react-resizable-panels v4）：左右栏可拖拽调宽、左栏可折叠，
  // 布局经 useDefaultLayout 记忆到 localStorage（key 前缀 react-resizable-panels:）。
  // 面板尺寸统一用百分比字符串（评审 P2，2026-08-22）：此前左右栏为像素数值、
  // 中间栏为百分比，混合单位导致真实浏览器首次加载左栏被压到 ~2.2% 并自动折叠；
  // 布局 key 升到 -v2 使旧版已损坏的持久化布局失效（defaultLayout 优先级高于 defaultSize）。
  const blocksPanelRef = usePanelRef();
  const [blocksCollapsed, setBlocksCollapsed] = useState(false);
  const designerPanelLayout = useDefaultLayout({ id: "designer-panels-v2" });
  const toggleBlocksPanel = () => {
    const handle = blocksPanelRef.current;
    if (!handle) return;
    if (handle.isCollapsed()) {
      handle.expand();
      setBlocksCollapsed(false);
    } else {
      handle.collapse();
      setBlocksCollapsed(true);
    }
  };

  const blockSubLabel = (block: typeof selectedBlock) => {
    if (!block) return "";
    if (block.type === "objective") {
      return `${block.questionStart}–${block.questionStart + block.questionCount - 1} 题`;
    }
    return `${block.questions.length} 小题`;
  };

  const enterEditor = async (id: string) => {
    await loadCard(id);
    setDesignScreen("editor");
  };

  const createAndEnter = async () => {
    if (!canDesign) return;
    // 快捷创建「未命名答题卡」：subject/examDate 为后端必填，
    // 使用「其他」科目（无科目模板 → 空白卡）与当天日期作为默认值。
    const today = new Date();
    const examDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    try {
      // 257-08: 避免固定标题 409，去重后缀“空格+数字”（如 未命名答题卡 2）
      const baseTitle = "未命名答题卡";
      const existing = new Set(cards.map((c) => c.title));
      let title = baseTitle;
      let seq = 2;
      while (existing.has(title)) {
        title = `${baseTitle} ${seq++}`;
      }
      await createCard({
        title,
        subject: "other",
        subjectLabel: "",
        examDate,
        examAction: "none",
        paperSize: "A4",
      });
      setDesignScreen("editor");
    } catch (err) {
      alert(`创建答题卡失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteCard = async (id: string) => {
    const item = cards.find((c) => c.id === id);
    const ok = await deleteCard(id);
    if (ok && card?.id === id) {
      setDesignScreen("select");
    }
    if (ok) {
      setCtxMenu(null);
    }
    return ok;
  };

  // ── 复制 / 模板（v80）──────────────────────────────────
  // 复制与「从模板新建」都由服务端深拷贝块、小题与题图资产，前端只负责刷新列表。
  const handleCopyCard = async (id: string) => {
    const item = cards.find((c) => c.id === id);
    try {
      await flushPendingCardSave("switch");
      await fetchJson(`/api/cards/${id}/copy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      await refreshCards();
      setCtxMenu(null);
      alert(`已复制「${item?.title ?? id}」，副本出现在答题卡列表中`);
    } catch (err) {
      alert(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleToggleTemplate = async (id: string, isTemplate: boolean) => {
    try {
      await fetchJson(`/api/cards/${id}/template`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isTemplate })
      });
      await refreshCards();
      setCtxMenu(null);
    } catch (err) {
      alert(`${isTemplate ? "设为模板" : "取消模板"}失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleFromTemplate = async (id: string) => {
    try {
      const created = await fetchJson<{ card: { id: string } }>(`/api/cards/${id}/from-template`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      await refreshCards();
      setCtxMenu(null);
      if (created?.card?.id) {
        await enterEditor(created.card.id);
      }
    } catch (err) {
      alert(`从模板新建失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // ── 选择画廊 ──
  if (designScreen === "select") {
    const draftCards = cards.filter((c) => !c.isTemplate);
    const templateCards = cards.filter((c) => c.isTemplate);
    const ctxCard = ctxMenu ? cards.find((c) => c.id === ctxMenu.cardId) ?? null : null;
    const toggleSelected = (id: string) => setSelectedCardIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    const runBatch = async (action: "copy" | "delete" | "template") => {
      if (!canDesign || selectedCardIds.size === 0) return;
      if (action === "delete" && !confirm(`确定删除选中的 ${selectedCardIds.size} 张答题卡？已绑定考试的答题卡会被服务端拒绝删除。`)) return;
      setBatchRunning(true);
      let succeeded = 0;
      const errors: string[] = [];
      for (const id of selectedCardIds) {
        try {
          if (action === "delete") {
            const ok = await deleteCard(id);
            if (!ok) throw new Error("删除失败");
          } else {
            await fetchJson(`/api/cards/${id}/${action === "copy" ? "copy" : "template"}`, {
              method: action === "copy" ? "POST" : "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(action === "copy" ? {} : { isTemplate: true }),
            });
          }
          succeeded++;
        } catch (err) {
          errors.push(`${cards.find(c => c.id === id)?.title ?? id}：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await refreshCards();
      setSelectedCardIds(new Set());
      setBatchRunning(false);
      alert(`已完成 ${succeeded} 张${errors.length ? `，失败 ${errors.length} 张\n${errors.join("\n")}` : ""}`);
    };
    const renderCardTile = (c: (typeof cards)[number]) => (
      <div key={c.id} className="relative">
        {canDesign && (
          <input type="checkbox" aria-label={`选择${c.title}`} checked={selectedCardIds.has(c.id)}
            onChange={() => toggleSelected(c.id)} onClick={e => e.stopPropagation()}
            className="absolute left-2 top-2 z-10 h-4 w-4 cursor-pointer accent-primary" />
        )}
      <Card
        key={c.id}
        interactive
        className="flex h-[248px] cursor-pointer flex-col overflow-hidden"
        onClick={() => void enterEditor(c.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          setCtxMenu({ x: e.clientX, y: e.clientY, cardId: c.id });
        }}
      >
        <CardThumbnail cardId={c.id} />
        <div className="flex h-[68px] shrink-0 flex-col justify-center gap-1 overflow-hidden px-3 py-2.5">
          <CardTitle className="flex items-center gap-1.5 truncate text-sm" title={c.title}>
            {c.isTemplate && (
              <span className="shrink-0 rounded bg-accent px-1 py-0.5 text-[10px] font-medium text-accent-foreground">模板</span>
            )}
            <span className="truncate">{c.title}</span>
          </CardTitle>
          <CardDescription className="truncate text-xs">
            {c.subjectLabel || "未设科目"} · {formatDate(c.examDate)}
            {c.templateNote ? ` · ${c.templateNote}` : ""}
          </CardDescription>
        </div>
      </Card>
      </div>
    );
    const renderCardRow = (c: (typeof cards)[number]) => (
      <tr key={c.id} className="border-b border-border-subtle hover:bg-secondary/50">
        {canDesign && <td className="w-10 px-3 py-2"><input type="checkbox" aria-label={`选择${c.title}`} checked={selectedCardIds.has(c.id)} onChange={() => toggleSelected(c.id)} className="h-4 w-4 accent-primary" /></td>}
        <td className="cursor-pointer px-3 py-2 text-sm font-medium" onClick={() => void enterEditor(c.id)}>{c.title}{c.isTemplate && <span className="ml-2 rounded bg-accent px-1 py-0.5 text-[10px]">模板</span>}</td>
        <td className="px-3 py-2 text-sm text-muted-foreground">{c.subjectLabel || "未设科目"}</td>
        <td className="px-3 py-2 text-sm text-muted-foreground">{formatDate(c.examDate)}</td>
        <td className="px-3 py-2 text-right text-sm">
          <button type="button" className="mr-3 text-primary hover:underline" onClick={() => void enterEditor(c.id)}>打开</button>
          {canDesign && <button type="button" className="text-muted-foreground hover:text-foreground" onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setCtxMenu({ x: r.left, y: r.bottom, cardId: c.id }); }}><MoreHorizontal size={17} /></button>}
        </td>
      </tr>
    );
    return (
      <div className="flex h-full flex-col overflow-auto p-6 pt-8">
        {cards.length === 0 ? (
          <EmptyState
            icon={<SquarePen />}
            title="暂无答题卡"
            description="创建第一张答题卡，开始设计你的考试。"
            action={
              <Button variant="primary" size="sm" onClick={createAndEnter} disabled={!canDesign}>
                <Plus size={16} /> 新建答题卡
              </Button>
            }
          />
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-card px-3 py-2">
              <div className="flex items-center gap-2 text-sm">
                {canDesign && <label className="flex cursor-pointer items-center gap-2"><input type="checkbox" checked={selectedCardIds.size === cards.length && cards.length > 0} onChange={() => setSelectedCardIds(selectedCardIds.size === cards.length ? new Set() : new Set(cards.map(c => c.id)))} className="h-4 w-4 accent-primary" />全选</label>}
                <span className="text-muted-foreground">共 {cards.length} 张{selectedCardIds.size > 0 && `，已选 ${selectedCardIds.size} 张`}</span>
                {canDesign && selectedCardIds.size > 0 && <div className="ml-2 flex gap-2">
                  <Button size="sm" variant="secondary" disabled={batchRunning} onClick={() => void runBatch("copy")}>批量复制</Button>
                  <Button size="sm" variant="secondary" disabled={batchRunning} onClick={() => void runBatch("template")}>设为模板</Button>
                  <Button size="sm" variant="secondary" disabled={batchRunning} onClick={() => void runBatch("delete")} className="text-destructive-fg">批量删除</Button>
                </div>}
              </div>
              <div className="flex rounded-md border border-border-subtle p-0.5">
                <button type="button" title="卡片模式" onClick={() => switchGalleryMode("grid")} className={cn("rounded p-1.5", galleryMode === "grid" ? "bg-primary text-primary-foreground" : "text-muted-foreground")}><LayoutGrid size={17} /></button>
                <button type="button" title="列表模式" onClick={() => switchGalleryMode("list")} className={cn("rounded p-1.5", galleryMode === "list" ? "bg-primary text-primary-foreground" : "text-muted-foreground")}><List size={17} /></button>
              </div>
            </div>
            {galleryMode === "list" ? (
              <div className="overflow-x-auto rounded-lg border border-border-subtle bg-card">
                <table className="w-full border-collapse text-left"><thead className="bg-secondary/60 text-xs text-muted-foreground"><tr>{canDesign && <th className="w-10 px-3 py-2"></th>}<th className="px-3 py-2">答题卡名称</th><th className="px-3 py-2">科目</th><th className="px-3 py-2">考试日期</th><th className="px-3 py-2 text-right">操作</th></tr></thead><tbody>{cards.map(renderCardRow)}</tbody></table>
              </div>
            ) : <div className="flex flex-col gap-8">
            <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(228px,1fr))] items-stretch gap-4">
              {draftCards.map(renderCardTile)}
              <button
                type="button"
                onClick={createAndEnter}
                disabled={!canDesign}
                className={cn(
                  "flex h-[248px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong bg-card text-sm text-muted-foreground",
                  "transition-colors duration-(--px-dur-1) hover:border-primary hover:text-accent-foreground",
                  "disabled:opacity-50",
                )}
              >
                <span className="text-3xl font-light leading-none">+</span>
                <span>新建答题卡</span>
              </button>
            </div>

            {templateCards.length > 0 && (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="text-sm font-semibold text-foreground">答题卡模板</h3>
                  <span className="text-xs text-muted-foreground">
                    共 {templateCards.length} 张 · 右键「从模板新建」生成一张同样版式的普通答题卡
                  </span>
                </div>
                <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(228px,1fr))] items-stretch gap-4">
                  {templateCards.map(renderCardTile)}
                </div>
              </div>
            )}
            </div>}
          </div>
        )}

        {ctxMenu && (
          <>
            <div
              className="fixed inset-0 z-(--px-z-modal)"
              onClick={() => setCtxMenu(null)}
            />
            <div
              className="fixed z-[calc(var(--px-z-modal)+1)] min-w-[140px] overflow-hidden rounded-md border border-border-subtle bg-popover py-1 shadow-3"
              // 动态值：右键菜单出现位置 = 鼠标坐标，无法用工具类表达
              style={{ left: ctxMenu.x, top: ctxMenu.y }}
            >
              {ctxCard?.isTemplate && (
                <button
                  type="button"
                  className="w-full px-3 py-1.5 text-left text-sm font-medium text-primary hover:bg-secondary"
                  onClick={() => void handleFromTemplate(ctxMenu.cardId)}
                >
                  从模板新建
                </button>
              )}
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary"
                onClick={() => {
                  void enterEditor(ctxMenu.cardId);
                  setCtxMenu(null);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary"
                onClick={() => void handleCopyCard(ctxMenu.cardId)}
              >
                复制
              </button>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-foreground hover:bg-secondary"
                onClick={() => void handleToggleTemplate(ctxMenu.cardId, !ctxCard?.isTemplate)}
              >
                {ctxCard?.isTemplate ? "取消模板" : "设为模板"}
              </button>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm text-destructive-fg hover:bg-destructive-soft"
                onClick={() => {
                  const item = cards.find((c) => c.id === ctxMenu.cardId);
                  if (confirm(`确定删除「${item?.title ?? ctxMenu.cardId}」？此操作不可撤销。`)) {
                    void handleDeleteCard(ctxMenu.cardId);
                  }
                }}
              >
                删除
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ── 编辑器 ──
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 三栏工作台：Panel 宽度可拖拽（Separator），左栏可折叠；宽度记忆见 useDefaultLayout */}
      <Group
        orientation="horizontal"
        id="designer-panels-v2"
        className="min-h-0 flex-1"
        defaultLayout={designerPanelLayout.defaultLayout}
        onLayoutChanged={designerPanelLayout.onLayoutChanged}
      >
        <ResizePanel
          id="blocks"
          className="flex h-full min-h-0 flex-col"
          defaultSize="30%"
          minSize="15%"
          maxSize="40%"
          collapsible
          collapsedSize="2%"
          panelRef={blocksPanelRef}
          onResize={(size) => setBlocksCollapsed(size.inPixels < 60)}
        >
          <ContextPanel className="w-full min-h-0 flex-1 border-r-0">
            {blocksCollapsed ? (
              <div className="flex flex-col items-center gap-1 pt-2">
                <Button variant="ghost" size="icon-sm" aria-label="展开题块面板" onClick={toggleBlocksPanel}>
                  <PanelLeftOpen size={14} />
                </Button>
              </div>
            ) : (
              <>
                <ContextPanelHeader>
                  <span className="text-sm font-semibold text-foreground">正文题块</span>
                  <span className="flex items-center gap-1">
                    <span className="text-xs tabular-nums text-muted-foreground">{card?.bodyBlocks.length ?? 0} 块</span>
                    <Button variant="ghost" size="icon-sm" aria-label="折叠题块面板" onClick={toggleBlocksPanel}>
                      <PanelLeftClose size={14} />
                    </Button>
                  </span>
                </ContextPanelHeader>
                <ContextPanelBody>
            {card?.bodyBlocks.length ? (
              card.bodyBlocks.map((block, idx) => (
                <ContextItem
                  key={block.id}
                  active={selectedBlockId === block.id}
                  title={block.title || "未命名块"}
                  meta={`${block.type === "objective" ? "客观题" : subjectiveBlockKindLabel(block as never)} · ${blockSubLabel(block)}`}
                  onClick={() => setSelectedBlockId(block.id)}
                  trailing={
                    <span className="flex items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="上移"
                        disabled={idx === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveBlock(block.id, -1);
                        }}
                      >
                        <ArrowUp size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="下移"
                        disabled={idx === (card?.bodyBlocks.length ?? 0) - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          moveBlock(block.id, 1);
                        }}
                      >
                        <ArrowDown size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="在后面插入客观题"
                        onClick={(e) => {
                          e.stopPropagation();
                          addObjectiveBlock(idx);
                        }}
                      >
                        <Plus size={14} />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="删除块"
                        className="text-destructive-fg hover:bg-destructive-soft"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirm(`确定删除「${block.title || block.id}」？`)) {
                            removeBlock(block.id);
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </span>
                  }
                />
              ))
            ) : (
              <EmptyState size="sm" icon={<ListPlus />} title="暂无题块" description="点击下方按钮添加第一个题块。" />
            )}

            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button variant="outline" size="sm" onClick={() => addObjectiveBlock()}>
                客观题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addBlankBlock()}>
                填空题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addSubjectiveBlock()}>
                解答题块
              </Button>
              <Button variant="outline" size="sm" onClick={() => addEssayBlock()}>
                作文块
              </Button>
            </div>
          </ContextPanelBody>
              </>
            )}
          </ContextPanel>
        </ResizePanel>

        <Separator id="blocks-canvas" className="w-1 shrink-0 bg-border-subtle/70 transition-colors hover:bg-primary/60" />

        {/* Canvas */}
        <ResizePanel id="canvas" className="flex h-full min-h-0 flex-col" defaultSize="40%" minSize="40%">
        <section className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
          {layout?.warnings.length ? (
            <div className="mx-4 mt-3 rounded-md border border-warning-border bg-warning-soft p-2.5 text-xs text-warning-fg">
              {layout.warnings.map((w, i) => (
                <p key={i} className="m-0 flex items-start gap-1.5">
                  <TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden />
                  {w}
                </p>
              ))}
            </div>
          ) : null}

          {/* CardPreview 直接置于高度确定的滚动容器内：若再包一层高度随内容增长的
              包装层，fit-page 的 ResizeObserver 测量会与 SVG 高度互相反馈导致无限放大。 */}
          <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
            {card && layout ? (
              <CardPreview card={card} layout={layout} />
            ) : (
              <EmptyState
                icon={<SquarePen />}
                title="选择或新建答题卡"
                description="从左侧列表选择答题卡，或返回卡片列表新建。"
                action={
                  <Button variant="outline" size="sm" onClick={() => setDesignScreen("select")}>
                    <ArrowLeft size={16} /> 卡片列表
                  </Button>
                }
              />
            )}
          </div>
        </section>
        </ResizePanel>

        <Separator id="canvas-inspector" className="w-1 shrink-0 bg-border-subtle/70 transition-colors hover:bg-primary/60" />

        {/* Inspector：宽度可拖拽，默认 30%（约为原 380px，按窗口比例自适应） */}
        <ResizePanel id="inspector" className="flex h-full min-h-0 flex-col" defaultSize="30%" minSize="20%" maxSize="40%">
        <aside className="flex w-full min-h-0 flex-1 flex-col overflow-hidden bg-card">
          {card ? (
            <>
              <div className="flex shrink-0 border-b border-border-subtle">
              <button
                type="button"
                onClick={() => setInspectorTab("info")}
                className={cn(
                  "flex-1 px-3 py-2 text-sm font-medium transition-colors",
                  inspectorTab === "info" ? "border-b-2 border-primary text-foreground" : "text-secondary-foreground hover:text-foreground"
                )}
              >
                基本信息
              </button>
              <button
                type="button"
                disabled={!selectedBlock}
                onClick={() => setInspectorTab("block")}
                className={cn(
                  "flex-1 px-3 py-2 text-sm font-medium transition-colors",
                  inspectorTab === "block" ? "border-b-2 border-primary text-foreground" : "text-secondary-foreground hover:text-foreground",
                  !selectedBlock && "cursor-not-allowed opacity-50"
                )}
              >
                选中块设置
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
              {inspectorTab === "info" ? (
                <>
                  <BasicInfoPanel card={card} updateCard={updateCard} />
                  <AnswerKeyScorePanel cardId={card.id} onApplied={() => loadCard(card.id)} />
                </>
              ) : (
                selectedBlock && (
                  <Panel className="shrink-0">
                    <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">
                      选中块设置
                    </div>
                    <div className="flex flex-col gap-3 p-3">
                      {selectedBlock.type === "objective" ? (
                        <ObjectiveEditor
                          block={selectedBlock as ObjectiveBlock}
                          onChange={(mutator) => updateBlock(selectedBlock.id, mutator)}
                        />
                      ) : (
                        <SubjectiveEditor
                          block={selectedBlock as SubjectiveBlock}
                          layoutVersion={card.layoutVersion ?? 1}
                          onChange={(mutator) => updateBlock(selectedBlock.id, mutator)}
                          onUpload={uploadImage}
                        />
                      )}
                    </div>
                  </Panel>
                )
              )}
              {layout && layout.warnings.length > 0 && (
                <Panel className="shrink-0">
                  <details className="group" open>
                    <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-sm font-semibold text-foreground">
                      排版警告
                      <span className="text-muted-foreground transition-transform group-open:rotate-90">▶</span>
                    </summary>
                    <div className="flex flex-col gap-2 p-3 pt-0">
                      {layout.warnings.map((w, i) => (
                        <div key={i} className="rounded-md border border-warning-border bg-warning-soft p-2 text-xs text-warning-fg">
                          {w}
                        </div>
                      ))}
                    </div>
                  </details>
                </Panel>
              )}
            </div>
            </>
          ) : (
            <EmptyState
              size="sm"
              icon={<SquarePen />}
              title="请新建或载入答题卡"
              description="选择一张答题卡后开始编辑。"
            />
          )}
        </aside>
        </ResizePanel>
      </Group>
    </div>
  );
}

function CardThumbnail({ cardId }: { cardId: string }) {
  const [data, setData] = useState<{ card: AnswerCard; layout: LayoutDocument } | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.all([
      fetchJson<AnswerCard>(`/api/cards/${encodeURIComponent(cardId)}`),
      fetchJson<LayoutDocument>(`/api/cards/${encodeURIComponent(cardId)}/layout`),
    ]).then(([card, layout]) => {
      if (active) setData({ card, layout });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [cardId]);

  return (
    <div className="flex h-[180px] shrink-0 items-center justify-center overflow-hidden border-b border-border-subtle bg-muted">
      {data ? <CardPreview card={data.card} layout={data.layout} firstPageOnly /> : <span className="self-center text-xs text-muted-foreground">正在生成预览</span>}
    </div>
  );
}

function BasicInfoPanel({
  card,
  updateCard,
}: {
  card: NonNullable<ReturnType<typeof useWorkspace>["card"]>;
  updateCard: ReturnType<typeof useWorkspace>["updateCard"];
}) {
  // 涂号填涂区是否启用（markMode 优先，未定义时按旧开关推断）
  const fillOn =
    card.studentInfo.markMode === "fill" ||
    (card.studentInfo.markMode === undefined && card.studentInfo.showStudentNumber !== false);
  return (
    <Panel className="shrink-0">
      <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">基本信息</div>
      <div className="flex flex-col gap-3 p-3">
        <Field label="标题">
          <Input value={card.title} onChange={(e) => updateCard((d) => void (d.title = e.target.value))} />
        </Field>
        {card.subjectLabel && (
          <div className="flex items-center justify-between text-sm">
            <span className="text-secondary-foreground">科目</span>
            <span className="font-semibold text-foreground">{card.subjectLabel}</span>
          </div>
        )}
        {card.examDate && (
          <div className="flex items-center justify-between text-sm">
            <span className="text-secondary-foreground">考试时间</span>
            <span className="font-semibold text-foreground">{card.examDate}</span>
          </div>
        )}
        <Field label="答题卡纸型">
          <Select
            value={card.paper?.size ?? "A4"}
            onValueChange={(value) =>
              updateCard((d) => {
                const size = value as "A4" | "A3";
                d.paper = { size, orientation: size === "A3" ? "landscape" : "portrait" };
              })
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="A4">A4 纵向</SelectItem>
              <SelectItem value="A3">A3 横向三版</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {(card.layoutVersion ?? 1) < CURRENT_LAYOUT_VERSION && (
          <div className="rounded-md border border-info-border bg-info-soft p-2.5 text-xs text-info-fg">
            <strong className="block text-sm font-semibold">当前使用兼容排版</strong>
            <p className="mt-1">本卡沿用原印刷坐标。新版按客观题的实际高度分页，升级后请重新打印答题卡。</p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => {
                if (confirm("升级后，已经打印的旧答题卡不能再按新坐标识别。确认升级并立即重排吗？")) {
                  updateCard((d) => void (d.layoutVersion = CURRENT_LAYOUT_VERSION));
                }
              }}
            >
              升级到新排版
            </Button>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-secondary-foreground">学生信息栏（自上而下）</div>
          {([
            ["showSchool", "学校", false],
            ["showName", "姓名", true],
            ["showClass", "班级", true],
            ["showExamNumber", "考号", false],
            ["showSeat", "座位号", false]
          ] as const).map(([key, label, defaultValue]) => (
            <label key={key} className="flex items-center gap-2 text-xs text-secondary-foreground">
              <input
                type="checkbox"
                checked={((card.studentInfo as Record<string, unknown>)[key] as boolean | undefined) ?? defaultValue}
                onChange={(e) =>
                  updateCard((d) => void ((d.studentInfo as Record<string, unknown>)[key] = e.target.checked))
                }
              />
              {label}
            </label>
          ))}
          <p className="text-[11px] text-muted-foreground">勾选后按「学校 / 姓名 / 班级 / 考号 / 座位号」的顺序排，未勾的不占行。</p>
          <Field label="考号识别方式">
            <Select
              value={
                card.studentInfo.markMode === "barcode"
                  ? "barcode"
                  : card.studentInfo.markMode === "none"
                    ? "none"
                    : card.studentInfo.barcodeEnabled === true
                      ? "barcode"
                      : card.studentInfo.showStudentNumber === false
                        ? "none"
                        : "fill"
              }
              onValueChange={(value) =>
                updateCard((d) => {
                  d.studentInfo.markMode = value as "fill" | "barcode" | "none";
                  // 同步老字段，避免其它读取 showStudentNumber / barcodeEnabled 的地方各说各话
                  d.studentInfo.showStudentNumber = value === "fill";
                  d.studentInfo.barcodeEnabled = value === "barcode";
                })
              }
            >
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="fill">涂号填涂区</SelectItem>
                <SelectItem value="barcode">条码粘贴处（不印涂号格）</SelectItem>
                <SelectItem value="none">都不显示</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {/* 涂号区的位数与「考号格数」是同一个数（涂的就是考号），这里不再单独放一个输入框，
              只保留下面的「考号格数」，改动时同步回 studentNumberDigits 兼容老字段。 */}
          {(card.studentInfo.markMode === "barcode" || card.studentInfo.barcodeEnabled === true) && (
            <div className="grid grid-cols-2 gap-2">
              <Field label="条码提示文字">
                <Input
                  value={card.studentInfo.barcodeLabel ?? ""}
                  placeholder="条码粘贴处"
                  onChange={(e) => updateCard((d) => void (d.studentInfo.barcodeLabel = e.target.value))}
                />
              </Field>
              <Field label="条码区宽 / 高(mm)">
                <div className="flex gap-1">
                  <Input
                    type="number"
                    min={16}
                    max={90}
                    value={card.studentInfo.barcodeWidthMm ?? 42}
                    onChange={(e) => updateCard((d) => void (d.studentInfo.barcodeWidthMm = Number(e.target.value) || 42))}
                  />
                  <Input
                    type="number"
                    min={8}
                    max={40}
                    value={card.studentInfo.barcodeHeightMm ?? 18}
                    onChange={(e) => updateCard((d) => void (d.studentInfo.barcodeHeightMm = Number(e.target.value) || 18))}
                  />
                </div>
              </Field>
            </div>
          )}
          {(card.studentInfo.showExamNumber === true || fillOn) && (
            <div className={`mt-1 grid gap-2 ${card.studentInfo.showExamNumber === true ? "grid-cols-2" : "grid-cols-1"}`}>
              {card.studentInfo.showExamNumber === true && (
                <Field label="考号显示">
                  <Select
                    value={card.studentInfo.examNumberStyle ?? "boxes"}
                    onValueChange={(value) => updateCard((d) => void (d.studentInfo.examNumberStyle = value as "boxes" | "line"))}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="boxes">按格显示</SelectItem>
                      <SelectItem value="line">整条横线</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              )}
              <Field label={card.studentInfo.showExamNumber === true ? "考号格数（＝涂号位数）" : "考号格数 / 涂号位数"}>
                <Input
                  type="number"
                  min={1}
                  max={16}
                  disabled={card.studentInfo.showExamNumber === true && (card.studentInfo.examNumberStyle ?? "boxes") === "line"}
                  value={card.studentInfo.examNumberDigits ?? 9}
                  onChange={(e) => updateCard((d) => {
                    const digits = Math.max(1, Math.min(16, Number(e.target.value) || 9));
                    d.studentInfo.examNumberDigits = digits;
                    // 涂号区行数跟考号格数走，老字段一起改，别的读取点不会各说各话
                    d.studentInfo.studentNumberDigits = digits;
                  })}
                />
              </Field>
            </div>
          )}
        </div>
        <Field label="答题卡面">
          <Select
            value={card.sided ?? "double"}
            onValueChange={(value) => updateCard((d) => void (d.sided = value as "single" | "double"))}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="single">单面（仅正面有题）</SelectItem>
              <SelectItem value="double">双面（正反面均有题）</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
    </Panel>
  );
}

function BlockListPanel({
  card,
  selectedBlockId,
  onSelect,
}: {
  card: NonNullable<ReturnType<typeof useWorkspace>["card"]>;
  selectedBlockId: string | null;
  onSelect: (id: string) => void;
}) {
  const { subjectiveBlockKindLabel } = useWorkspace();
  return (
    <Panel>
      <div className="border-b border-border-subtle px-3 py-2.5 text-sm font-semibold text-foreground">正文题块</div>
      <div className="flex flex-col gap-2 p-3">
        {card.bodyBlocks.length === 0 ? (
          <span className="text-center text-sm text-muted-foreground">暂无题块</span>
        ) : (
          card.bodyBlocks.map((block) => (
            <ContextItem
              key={block.id}
              active={selectedBlockId === block.id}
              title={block.title || "未命名块"}
              meta={block.type === "objective" ? "客观题" : subjectiveBlockKindLabel(block as never)}
              onClick={() => onSelect(block.id)}
            />
          ))
        )}
      </div>
    </Panel>
  );
}

