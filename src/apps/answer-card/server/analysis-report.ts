import PDFDocument from "pdfkit";
import type {
  ClassComparisonClassSummary,
  ExamMetrics,
  ExamOverview,
  QuestionAnalysisItem
} from "../../../shared/types";
import { applyChineseFont } from "./pdf";

/**
 * 考试质量分析报告（PDF）。
 *
 * 面向年级/教务的纸质归档件：一页概览（指标卡 + 分数段分布 + 班级对比），
 * 随后按需分页列出逐题得分明细与需重点关注的高错题。
 * 数据全部来自 AnalysisRepository 的既有口径，不在本文件里重算统计。
 */

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 42;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const CONTENT_BOTTOM = PAGE_HEIGHT - 58;

export type AnalysisReportInput = {
  examName: string;
  subject: string | null;
  /** 统计范围文案，如「全部班级」或「八年级01班」 */
  scopeLabel: string;
  generatedAt: string;
  overview: ExamOverview;
  metrics: ExamMetrics;
  questions: QuestionAnalysisItem[];
  classes: ClassComparisonClassSummary[];
  passLineRatio: number;
  excellentLineRatio: number;
};

type Column<T> = {
  label: string;
  width: number;
  align?: "left" | "right" | "center";
  value: (row: T) => string;
};

function num(value: number | null | undefined, digits = 1): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function pct(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

function safeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 单元格文本按列宽截断，避免 pdfkit 自动换行把行高撑破 */
function fitText(doc: PDFKit.PDFDocument, value: string, width: number): string {
  const limit = width - 8;
  if (doc.widthOfString(value) <= limit) return value;
  let text = value;
  while (text.length > 1 && doc.widthOfString(`${text}…`) > limit) {
    text = text.slice(0, -1);
  }
  return `${text}…`;
}

function pageHeader(doc: PDFKit.PDFDocument, font: string, title: string, subtitle: string): number {
  doc.font(font).fontSize(8).fillColor("#7a8290");
  doc.text(safeText(title), MARGIN, MARGIN - 14, { width: CONTENT_WIDTH * 0.7, lineBreak: false });
  doc.text(subtitle, MARGIN, MARGIN - 14, { width: CONTENT_WIDTH, align: "right", lineBreak: false });
  doc.moveTo(MARGIN, MARGIN + 4).lineTo(PAGE_WIDTH - MARGIN, MARGIN + 4).lineWidth(0.6).strokeColor("#d7dce4").stroke();
  doc.fillColor("#111827");
  return MARGIN + 16;
}

function ensureSpace(doc: PDFKit.PDFDocument, font: string, y: number, needed: number, header: () => number): number {
  if (y + needed <= CONTENT_BOTTOM) return y;
  doc.addPage();
  return header();
}

function sectionTitle(doc: PDFKit.PDFDocument, font: string, y: number, title: string): number {
  doc.font(font).fontSize(11).fillColor("#111827").text(title, MARGIN, y, { lineBreak: false });
  doc.moveTo(MARGIN, y + 16).lineTo(MARGIN + 28, y + 16).lineWidth(2).strokeColor("#2563eb").stroke();
  doc.fillColor("#111827");
  return y + 26;
}

function drawTable<T>(
  doc: PDFKit.PDFDocument,
  font: string,
  columns: Column<T>[],
  rows: T[],
  startY: number,
  header: () => number,
  emptyText = "无数据"
): number {
  const rowHeight = 19;
  let y = startY;

  const drawHead = () => {
    doc.rect(MARGIN, y, CONTENT_WIDTH, rowHeight).fill("#eef2f7");
    doc.font(font).fontSize(8.5).fillColor("#374151");
    let x = MARGIN;
    for (const column of columns) {
      doc.text(fitText(doc, column.label, column.width), x + 4, y + 5.5, {
        width: column.width - 8,
        align: column.align ?? "left",
        lineBreak: false
      });
      x += column.width;
    }
    y += rowHeight;
  };

  y = ensureSpace(doc, font, y, rowHeight * 2, header);
  drawHead();

  if (rows.length === 0) {
    doc.font(font).fontSize(9).fillColor("#6b7280").text(emptyText, MARGIN + 4, y + 6, { lineBreak: false });
    return y + rowHeight;
  }

  rows.forEach((row, index) => {
    if (y + rowHeight > CONTENT_BOTTOM) {
      doc.addPage();
      y = header();
      drawHead();
    }
    if (index % 2 === 1) {
      doc.rect(MARGIN, y, CONTENT_WIDTH, rowHeight).fill("#f7f9fc");
    }
    doc.font(font).fontSize(8.5).fillColor("#1f2937");
    let x = MARGIN;
    for (const column of columns) {
      const value = column.value(row);
      doc.text(fitText(doc, value, column.width), x + 4, y + 5.5, {
        width: column.width - 8,
        align: column.align ?? "left",
        lineBreak: false
      });
      x += column.width;
    }
    doc.moveTo(MARGIN, y + rowHeight).lineTo(PAGE_WIDTH - MARGIN, y + rowHeight).lineWidth(0.4).strokeColor("#e5e9f0").stroke();
    y += rowHeight;
  });

  return y + 10;
}

function drawMetricCards(
  doc: PDFKit.PDFDocument,
  font: string,
  y: number,
  items: Array<{ label: string; value: string; hint?: string }>
): number {
  const gap = 8;
  const perRow = 4;
  const cardWidth = (CONTENT_WIDTH - gap * (perRow - 1)) / perRow;
  const cardHeight = 46;
  items.forEach((item, index) => {
    const row = Math.floor(index / perRow);
    const col = index % perRow;
    const x = MARGIN + col * (cardWidth + gap);
    const cardY = y + row * (cardHeight + gap);
    doc.roundedRect(x, cardY, cardWidth, cardHeight, 4).fillAndStroke("#f8fafc", "#e2e8f0");
    doc.font(font).fontSize(7.5).fillColor("#6b7280").text(item.label, x + 8, cardY + 7, {
      width: cardWidth - 16,
      lineBreak: false
    });
    doc.font(font).fontSize(14).fillColor("#0f172a").text(item.value, x + 8, cardY + 19, {
      width: cardWidth - 16,
      lineBreak: false
    });
    if (item.hint) {
      doc.font(font).fontSize(7).fillColor("#94a3b8").text(item.hint, x + 8, cardY + 34, {
        width: cardWidth - 16,
        lineBreak: false
      });
    }
  });
  const rows = Math.ceil(items.length / perRow);
  return y + rows * (cardHeight + gap) + 8;
}

/** 分数段分布：表格 + 比例条，便于纸质阅读时直接看出形态 */
function drawDistribution(
  doc: PDFKit.PDFDocument,
  font: string,
  y: number,
  distribution: Array<{ range: string; count: number }>,
  header: () => number
): number {
  const maxCount = distribution.reduce((max, item) => Math.max(max, item.count), 0);
  const total = distribution.reduce((sum, item) => sum + item.count, 0);
  const rowHeight = 18;
  const barWidth = CONTENT_WIDTH - 250;

  y = ensureSpace(doc, font, y, rowHeight * 2, header);
  doc.rect(MARGIN, y, CONTENT_WIDTH, rowHeight).fill("#eef2f7");
  doc.font(font).fontSize(8.5).fillColor("#374151");
  doc.text("分数段", MARGIN + 4, y + 5, { width: 90, lineBreak: false });
  doc.text("人数", MARGIN + 100, y + 5, { width: 50, align: "right", lineBreak: false });
  doc.text("占比", MARGIN + 156, y + 5, { width: 60, align: "right", lineBreak: false });
  doc.text("分布", MARGIN + 230, y + 5, { width: barWidth, lineBreak: false });
  y += rowHeight;

  if (distribution.length === 0) {
    doc.font(font).fontSize(9).fillColor("#6b7280").text("无数据", MARGIN + 4, y + 4, { lineBreak: false });
    return y + rowHeight + 8;
  }

  for (const item of distribution) {
    y = ensureSpace(doc, font, y, rowHeight, header);
    doc.font(font).fontSize(8.5).fillColor("#1f2937");
    doc.text(item.range, MARGIN + 4, y + 4.5, { width: 90, lineBreak: false });
    doc.text(String(item.count), MARGIN + 100, y + 4.5, { width: 50, align: "right", lineBreak: false });
    doc.text(total > 0 ? pct((item.count / total) * 100) : "—", MARGIN + 156, y + 4.5, {
      width: 60,
      align: "right",
      lineBreak: false
    });
    const ratio = maxCount > 0 ? item.count / maxCount : 0;
    doc.rect(MARGIN + 230, y + 5, barWidth * ratio, 8).fill("#93b4f6");
    y += rowHeight;
  }
  return y + 10;
}

export function createAnalysisReportPdf(input: AnalysisReportInput): PDFKit.PDFDocument {
  const doc = new PDFDocument({
    size: "A4",
    margin: MARGIN,
    bufferPages: true,
    info: {
      Title: `${input.examName} 质量分析报告`,
      Author: "Project-X"
    }
  });
  const font = applyChineseFont(doc);
  const reportTitle = `${input.examName} 质量分析报告`;
  const header = () => pageHeader(doc, font, reportTitle, "Project-X 网上阅卷");

  let y = header();

  // ── 封面信息 ──
  // 考试名可能很长（含学年、学段、学科），先按宽度降档，仍放不下才折行，折行后按实际行高下移。
  const titleText = safeText(reportTitle);
  let titleSize = 19;
  doc.font(font).fontSize(titleSize);
  while (titleSize > 13 && doc.widthOfString(titleText) > CONTENT_WIDTH) {
    titleSize -= 1;
    doc.fontSize(titleSize);
  }
  const titleHeight = doc.heightOfString(titleText, { width: CONTENT_WIDTH });
  doc.fillColor("#0f172a").text(titleText, MARGIN, y + 6, { width: CONTENT_WIDTH });
  y += 6 + titleHeight + 8;
  const meta = [
    input.subject ? `科目：${input.subject}` : "科目：未设置",
    `统计范围：${input.scopeLabel}`,
    `生成时间：${input.generatedAt}`
  ].join("　　");
  doc.font(font).fontSize(9).fillColor("#5b6472").text(meta, MARGIN, y, { width: CONTENT_WIDTH, lineBreak: false });
  y += 20;

  const { overview, metrics } = input;
  const fullScoreKnown = overview.fullScore > 0;

  // ── 总体指标 ──
  y = sectionTitle(doc, font, y, "一、总体成绩");
  y = drawMetricCards(doc, font, y, [
    { label: "参考人数", value: String(overview.gradedCount), hint: "已产生成绩的学生" },
    { label: "平均分", value: num(overview.avgScore), hint: `满分 ${num(overview.fullScore)}` },
    { label: "最高分", value: num(overview.maxScore) },
    { label: "最低分", value: num(overview.minScore) },
    { label: "及格率", value: fullScoreKnown ? pct(overview.passRate) : "—", hint: fullScoreKnown ? `及格线 ${num(overview.passScore)}` : "缺满分依据" },
    { label: "优秀率", value: fullScoreKnown ? pct(overview.excellentRate) : "—", hint: fullScoreKnown ? `优秀线 ${num(overview.excellentScore)}` : "缺满分依据" },
    { label: "标准差", value: num(overview.stdDev), hint: `差异系数 ${metrics.cv == null ? "—" : num(metrics.cv, 3)}` },
    { label: "信度", value: metrics.reliability == null ? "—" : num(metrics.reliability, 3), hint: "样本不足时不计" }
  ]);
  doc.font(font).fontSize(8).fillColor("#6b7280").text(
    `难度系数 P = ${num(metrics.difficulty, 3)}　　区分度 D = ${num(metrics.discrimination, 3)}　　阈值配置：及格 ${pct(input.passLineRatio * 100)} / 优秀 ${pct(input.excellentLineRatio * 100)}`,
    MARGIN,
    y,
    { width: CONTENT_WIDTH, lineBreak: false }
  );
  y += 20;

  if (overview.gradedCount === 0) {
    doc.roundedRect(MARGIN, y, CONTENT_WIDTH, 30, 4).fillAndStroke("#fff7ed", "#fed7aa");
    doc.font(font).fontSize(9).fillColor("#9a3412").text(
      "该范围内暂无成绩数据：请确认学生已分配班级、答卷已扫描并完成阅卷后再导出报告。",
      MARGIN + 10,
      y + 10,
      { width: CONTENT_WIDTH - 20, lineBreak: false }
    );
    y += 40;
  }

  // ── 分数段分布 ──
  y = sectionTitle(doc, font, y, "二、分数段分布");
  y = drawDistribution(doc, font, y, overview.distribution, header);

  // ── 班级对比 ──
  if (input.classes.length > 0) {
    y = ensureSpace(doc, font, y, 120, header);
    y = sectionTitle(doc, font, y, "三、班级对比");
    const rows = input.classes.slice().sort((a, b) => b.avgScore - a.avgScore);
    y = drawTable<ClassComparisonClassSummary>(
      doc,
      font,
      [
        { label: "班级", width: 130, value: (row) => row.gradeName ? `${row.gradeName}${row.className}` : row.className },
        { label: "人数", width: 44, align: "right", value: (row) => String(row.count) },
        { label: "平均分", width: 58, align: "right", value: (row) => num(row.avgScore) },
        { label: "最高", width: 48, align: "right", value: (row) => num(row.maxScore) },
        { label: "最低", width: 48, align: "right", value: (row) => num(row.minScore) },
        { label: "及格率", width: 58, align: "right", value: (row) => pct(row.passRate) },
        { label: "优秀率", width: 58, align: "right", value: (row) => pct(row.excellentRate) },
        { label: "难度 P", width: 60, align: "right", value: (row) => num(row.difficulty, 3) }
      ],
      rows,
      y,
      header
    );
  }

  // ── 逐题得分明细 ──
  y = ensureSpace(doc, font, y, 120, header);
  y = sectionTitle(doc, font, y, `${input.classes.length > 0 ? "四" : "三"}、试题得分明细`);
  const questionRows = input.questions.slice().sort((a, b) => {
    const left = Number(a.questionNumber);
    const right = Number(b.questionNumber);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
    return String(a.questionNumber).localeCompare(String(b.questionNumber));
  });
  y = drawTable<QuestionAnalysisItem>(
    doc,
    font,
    [
      { label: "题号", width: 46, value: (row) => String(row.questionNumber) },
      { label: "题型", width: 54, value: (row) => row.questionType },
      { label: "满分", width: 44, align: "right", value: (row) => num(row.maxScore) },
      { label: "平均分", width: 52, align: "right", value: (row) => num(row.avgScore) },
      { label: "得分率", width: 54, align: "right", value: (row) => pct(row.scoreRate) },
      { label: "难度 P", width: 54, align: "right", value: (row) => num(row.difficulty, 3) },
      { label: "区分度 D", width: 58, align: "right", value: (row) => num(row.discrimination, 3) },
      { label: "低分率", width: 54, align: "right", value: (row) => pct(row.errorRate) },
      { label: "知识点", width: 95, value: (row) => row.knowledgePoint ?? "" }
    ],
    questionRows,
    y,
    header
  );

  // ── 重点关注题 ──
  const weakRows = questionRows.filter((row) => row.errorRateLevel === "high");
  if (weakRows.length > 0) {
    y = ensureSpace(doc, font, y, 100, header);
    y = sectionTitle(doc, font, y, `${input.classes.length > 0 ? "五" : "四"}、需重点关注试题`);
    const lines = weakRows
      .slice(0, 12)
      .map((row) => `第 ${row.questionNumber} 题（${row.questionType}）得分率 ${pct(row.scoreRate)}，低分率 ${pct(row.errorRate)}`)
      .join("；");
    doc.font(font).fontSize(9).fillColor("#1f2937").text(lines, MARGIN, y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap: 3
    });
    y = doc.y + 10;
  }

  y = ensureSpace(doc, font, y, 26, header);
  doc.font(font).fontSize(7.5).fillColor("#94a3b8").text(
    "说明：难度 P 越接近 1 越易；区分度 D 低于 0.2 表示区分能力不足；低分率按低于该题满分一半的作答统计。",
    MARGIN,
    y,
    { width: CONTENT_WIDTH }
  );

  // ── 页码 ──
  // 页码写在页面下边距之外，pdfkit 会因 y 越过 maxY 自动加空白页，所以先把下边距临时清零。
  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    const bottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font(font).fontSize(8).fillColor("#9aa3b2").text(
      `第 ${index + 1} / ${range.count} 页`,
      MARGIN,
      PAGE_HEIGHT - 34,
      { width: CONTENT_WIDTH, align: "center", lineBreak: false }
    );
    doc.page.margins.bottom = bottomMargin;
  }

  return doc;
}
