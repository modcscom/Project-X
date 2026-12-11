import type {
  AnswerCard,
  BodyBlock,
  EssayGridConfig,
  LayoutDocument,
  LayoutElement,
  ObjectiveBlock,
  ObjectiveDensity,
  PageLayout,
  PageRenderBlock,
  Rect,
  StudentAreaLayout,
  SubjectiveBlock,
  SubjectiveQuestion
} from "./types";
import { formatBlankLabel } from "./blankLabels";
import { createCardQrCode } from "./cardIdentity";
import { DEFAULT_STUDENT_NOTES, normalizeLayoutVersion } from "./defaultCard";
import { ESSAY_ROW_GAP_MM } from "./essayGrid";
import { compactRichTextRuns, parseRichText, sliceRichTextRuns, type RichTextRun } from "./richText";
import { objectiveQuestionDefinitions, type ObjectiveQuestionDefinition } from "./grading";

let PAGE_WIDTH = 210;
let PAGE_HEIGHT = 297;
const OUTER_MARGIN_X = 17;
let MARGIN_X = OUTER_MARGIN_X;
const TOP_MARGIN = 14;
const BOTTOM_MARGIN = 18;
let BODY_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const A3_PANEL_GAP = 8;
let IS_A3 = false;
let activeLayoutVersion: AnswerCard["layoutVersion"] = 1;
let ACTIVE_WARNINGS: string[] = [];
const OPTIONS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

type DensitySettings = {
  maxColumns: number;
  rowHeight: number;
  optionGap: number;
  optionWidth: number;
  optionHeight: number;
  questionGap: number;
};

type BlankLineSpec = {
  label: string;
  widthMm: number;
  heightMm: number;
  rightAnnotation?: string;
  breakBefore?: boolean;
  /** 属于某小题的第一个空（自带题号）；同一小题并排的后续空为 false */
  groupStart?: boolean;
};
type PlacedBlankLine = BlankLineSpec & { rect: Rect };

const DENSITY: Record<ObjectiveDensity, DensitySettings> = {
  loose: { maxColumns: 4, rowHeight: 7.7, optionGap: 8.1, optionWidth: 5.1, optionHeight: 3.0, questionGap: 6.4 },
  normal: { maxColumns: 4, rowHeight: 6.7, optionGap: 7.4, optionWidth: 4.8, optionHeight: 2.8, questionGap: 5.6 },
  compact: { maxColumns: 5, rowHeight: 5.9, optionGap: 6.7, optionWidth: 4.4, optionHeight: 2.5, questionGap: 4.8 },
  dense: { maxColumns: 6, rowHeight: 5.2, optionGap: 6.0, optionWidth: 4.1, optionHeight: 2.3, questionGap: 4.2 }
};
const OBJECTIVE_SETTINGS = DENSITY.compact;
const OBJECTIVE_FRAME_TOP = 6.2;
const OBJECTIVE_INNER_TOP = 1.4;
const OBJECTIVE_INNER_BOTTOM = 1.0;
const OBJECTIVE_ROW_MARKER_SIZE = 2.2;
const OBJECTIVE_OPTION_TOP_OFFSET = 0.9;
const OBJECTIVE_CONTENT_SIDE_INSET = 8.5;
const OBJECTIVE_LABEL_TO_OPTION_GAP = 6.3;
let OBJECTIVE_STANDARD_COLUMNS = 4;
const OBJECTIVE_GRID_CELL_QUESTIONS = 5;
const OBJECTIVE_VERTICAL_GROUP_QUESTIONS = 4;
const OBJECTIVE_VERTICAL_OPTION_GAP_MM = 1.4;
const OBJECTIVE_VERTICAL_OPTIONS_CELL_SLOTS = 6;
const OBJECTIVE_WIDE_OPTION_THRESHOLD = 5;
const OBJECTIVE_GRID_ROW_GAP = 0.4;

type ObjectiveArrangementMode = "rows" | "grid" | "vertical-grid" | "vertical-options";

/** 网格单元格槽位：span = 该题占据的物理行数（选项竖排题为多行）。 */
type ObjectiveGridSlot = { question: ObjectiveQuestionDefinition; span: number };

type ObjectiveRow =
  | { type: "standard"; questions: ObjectiveQuestionDefinition[] }
  | { type: "grid"; cells: ObjectiveGridSlot[][] }
  | { type: "wide"; question: ObjectiveQuestionDefinition };

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x: round(x), y: round(y), width: round(width), height: round(height) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function markerRects(): Array<{ role: string; rect: Rect }> {
  const w = 2.6;
  const heightFor = (role: "top" | "middle" | "bottom") => {
    if (!IS_A3) return 7;
    if (role === "middle") return 5.5;
    if (role === "bottom") return 9;
    return 7;
  };
  return [
    { role: "top-left", rect: rect(OUTER_MARGIN_X - 4.5, 21, w, heightFor("top")) },
    { role: "top-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, 21, w, heightFor("top")) },
    { role: "middle-left", rect: rect(OUTER_MARGIN_X - 4.5, 163, w, heightFor("middle")) },
    { role: "middle-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, 163, w, heightFor("middle")) },
    { role: "bottom-left", rect: rect(OUTER_MARGIN_X - 4.5, PAGE_HEIGHT - 35, w, heightFor("bottom")) },
    { role: "bottom-right", rect: rect(PAGE_WIDTH - OUTER_MARGIN_X + 1.9, PAGE_HEIGHT - 35, w, heightFor("bottom")) }
  ];
}

function pagePanels(): PageLayout["panels"] {
  if (!IS_A3) {
    return [{ index: 0, role: "single", rect: rect(OUTER_MARGIN_X, 0, PAGE_WIDTH - OUTER_MARGIN_X * 2, PAGE_HEIGHT) }];
  }
  const width = (PAGE_WIDTH - OUTER_MARGIN_X * 2 - A3_PANEL_GAP * 2) / 3;
  return (["left", "middle", "right"] as const).map((role, index) => ({
    index,
    role,
    rect: rect(OUTER_MARGIN_X + index * (width + A3_PANEL_GAP), 0, width, PAGE_HEIGHT)
  }));
}

function activatePanel(panel: PageLayout["panels"][number]): void {
  MARGIN_X = panel.rect.x;
  BODY_WIDTH = panel.rect.width;
  OBJECTIVE_STANDARD_COLUMNS = IS_A3 ? 3 : 4;
}

function createPage(card: AnswerCard, pageNumber: number, includeTitle: boolean): PageLayout {
  const panels = pagePanels();
  const headerPanel = panels[0].rect;
  const qrCode = createCardQrCode(card.id, pageNumber, rect(headerPanel.x + 41, 12, 18, 18));
  const markers = markerRects();
  const elements: LayoutElement[] = markers.map((marker) => ({
    id: `p${pageNumber}_marker_${marker.role}`,
    type: "marker",
    role: marker.role,
    rect: marker.rect
  }));

  return {
    pageNumber,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    markers,
    header: {
      id: card.id,
      title: includeTitle ? card.title : undefined,
      idTextX: headerPanel.x + 4,
      idTextY: 26,
      qrCode,
      titleX: includeTitle ? headerPanel.x + headerPanel.width / 2 : undefined,
      titleY: includeTitle ? 37 : undefined
    },
    panels,
    blocks: [],
    elements
  };
}

// 按方框内可用宽度自动换行（保留显式换行符），返回换行后的行数组。
// sizePt 取保守值 8（略大于实际渲染的 7.5pt），确保估算行宽不超过渲染宽度，文字不溢出框。
function wrapNotesLines(text: string, innerWidthMm: number, sizePt = 8): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    if (raw.length === 0) {
      out.push("");
      continue;
    }
    let current = "";
    let width = 0;
    for (const ch of raw) {
      const w = /[\x00-\x7F]/.test(ch) ? (sizePt / 72) * 25.4 * 0.5 : (sizePt / 72) * 25.4;
      if (width + w > innerWidthMm && current.length > 0) {
        out.push(current);
        current = ch;
        width = w;
      } else {
        current += ch;
        width += w;
      }
    }
    out.push(current);
  }
  return out.filter((line) => line.trim().length > 0);
}

function layoutStudentArea(card: AnswerCard, page: PageLayout, y: number): StudentAreaLayout {
  const info = card.studentInfo;
  // 身份信息载体：fill=涂考号 / barcode=条码粘贴处 / none=都不显示。
  // 涂号区与条码区互斥（贴条码就不再印涂号格）。
  // 未定义 markMode 时按旧开关推断：条码开关优先，其次 showStudentNumber（默认显示涂号）。
  const legacyFill = info.showStudentNumber !== false;
  const barcodeOn = info.barcodeEnabled === true;
  const markMode: "fill" | "barcode" | "none" =
    info.markMode === "barcode"
      ? "barcode"
      : info.markMode === "none"
        ? "none"
        : info.markMode === "fill" || info.markMode === "both"
          ? "fill"
          : barcodeOn
            ? "barcode"
            : legacyFill
              ? "fill"
              : "none";
  const showStudentNumber = markMode === "fill";
  const showBarcode = markMode === "barcode";
  // 手写字段行：学校/姓名/班级/考号，按此顺序自上而下，行距 7.5mm 紧凑排。
  // 学校、考号默认关闭（考号默认用涂号/条码，字段保留可随时打开）；座位号只有 2 位数字，
  // 跟在考号同一行右侧画两个小方格，不再单独占一行；没开考号时才自己占一行（同样只画方格）。
  const showExamNumber = info.showExamNumber === true;
  const showSeat = info.showSeat === true;
  const textFields = [
    { label: "学校", flag: info.showSchool === true },
    { label: "姓名", flag: info.showName !== false },
    { label: "班级", flag: info.showClass !== false },
    { label: "考号", flag: showExamNumber }
  ];
  // 考号（准考证号）按格显示：默认按格，格数可调（1~16，默认 9 格）
  const examNumberBoxes = info.examNumberStyle !== "line";
  // 考号位数：老卡/同步缺字段时回落到学号位数，最后才用 9，避免按 9 行排涂号区把整卡多撑一页。
  const examNumberDigits = Math.max(1, Math.min(16, Math.round(Number(info.examNumberDigits ?? info.studentNumberDigits) || 9)));
  // 座位号只有 2 位数字：考号格不超过 5 格时并到考号同一行右侧，
  // 考号格一多（>5）一行放不下，座位号自动换行单独占一行。
  const seatShareExamRow = showSeat && showExamNumber && examNumberBoxes && examNumberDigits <= 5;
  // 涂号区的行数＝要涂的位数：涂的是考号，所以跟「考号格数」走（旧版误用学号位数，
  // 导致设 12 位只印出学号那几行）。行高按位数压缩，位数多时不让信息栏吃掉半页。
  const rowCount = Math.max(1, examNumberBoxes ? examNumberDigits : Math.max(1, info.studentNumberDigits));
  const rowH = rowCount > 10 ? 4.0 : 4.8;
  if (showSeat && !seatShareExamRow) textFields.push({ label: "座位号", flag: true });
  const enabledFields = textFields.filter((field) => field.flag);
  // 学生信息行：行距 7.5mm（原 12mm 时 4 行要 50mm 以上，一行题都没地方排）
  const STUDENT_ROW_GAP = 7.5;
  const STUDENT_LABEL_INSET = 5.6;
  const STUDENT_LINE_INSET = 9;
  const SEAT_BOX_W = 5.4;
  const SEAT_BOX_H = 3.4;
  const SEAT_BOX_GAP = 0.8;

  const showNotes = info.showNotes === true;
  const rawNotes = showNotes ? (info.notesText || DEFAULT_STUDENT_NOTES) : "";
  // 右侧既没涂号区也没条码区时整行都空着：信息栏拉满整行，字段改横排一行
  const hasRightPane = showStudentNumber || showBarcode;
  // 涂号区宽度按内容定：手写列 + 10 列数字格（每列 7.4mm），剩余宽度留给信息区，
  // 这样数字格不会拉得很散，信息区的考号格也有余量。
  const DIGIT_LABEL_W = 8.3;
  const DIGIT_COL_W = 7.4;
  const DIGIT_GRID_TOP = 7;
  const digitContentW = DIGIT_LABEL_W + DIGIT_COL_W * 10 + 3;
  const digitPaneW = showStudentNumber ? Math.min(digitContentW, BODY_WIDTH - 60) : 0;
  const infoWidth = hasRightPane
    ? showStudentNumber
      ? BODY_WIDTH - digitPaneW - 4
      : IS_A3
        ? 48
        : 66
    : BODY_WIDTH;
  const notesInnerW = infoWidth - 14;
  const notesLines = showNotes ? wrapNotesLines(rawNotes, notesInnerW) : [];
  const notesLineH = 4.2;

  // 涂号区保底 29mm（5 行 × 4.8 加列标签）；信息区按字段行数/注意事项自适应
  const digitAreaHeight = showStudentNumber ? Math.max(29, rowCount * rowH + 6) : 0;
  const fieldRows: StudentAreaLayout["fieldRows"] = [];
  // 右侧没有涂号/条码时横排：把「学校 姓名 班级 考号」横向排成一行，只占约 11mm 高
  const inlineInfo = !hasRightPane && enabledFields.length > 0;
  if (inlineInfo) {
    const inlineGap = 7;
    const n = enabledFields.length;
    const itemW = (BODY_WIDTH - inlineGap * (n - 1)) / n;
    const labelY = y + 3.4;
    const lineY = y + 7.2;
    enabledFields.forEach((field, index) => {
      const x0 = MARGIN_X + index * (itemW + inlineGap);
      const label = `${field.label}：`;
      // 9pt 中文约 3.2mm/字，标签最多吃掉项宽的 60%
      const labelW = Math.min(itemW * 0.6, [...label].length * 3.2);
      const row: StudentAreaLayout["fieldRows"][number] = {
        label,
        labelX: x0,
        labelY,
        lineX1: x0 + labelW + 0.8,
        lineX2: x0 + itemW,
        lineY
      };
      if (field.label === "座位号") {
        // 横向时座位号只放两个小方格（不给整条下划线）
        row.lineX1 = row.lineX2 = x0 + labelW + 0.8;
        row.boxes = [0, 1].map((slot) => {
          const boxW = Math.min(SEAT_BOX_W, Math.max(4.2, (itemW - labelW - 1) / 2 - 0.8));
          const boxX = x0 + labelW + 1 + slot * (boxW + SEAT_BOX_GAP);
          return rect(boxX, lineY - SEAT_BOX_H + 0.6, boxW, SEAT_BOX_H);
        });
      }
      if (field.label === "考号" && examNumberBoxes) {
        // 考号按格显示：项内从标签后到项末均分若干小方格
        const startX = x0 + labelW + 0.8;
        const endX = x0 + itemW;
        const gapX = 0.4;
        const boxW = Math.max(1.9, Math.min(5.2, (endX - startX - gapX * (examNumberDigits - 1)) / examNumberDigits));
        row.lineX1 = row.lineX2 = startX;
        row.idBoxes = Array.from({ length: examNumberDigits }, (_, slot) =>
          rect(startX + slot * (boxW + gapX), lineY - SEAT_BOX_H + 0.6, boxW, SEAT_BOX_H)
        );
      }
      fieldRows.push(row);
    });
  } else {
    enabledFields.forEach((field, index) => {
    const labelY = y + STUDENT_LABEL_INSET + index * STUDENT_ROW_GAP;
    const lineY = y + STUDENT_LINE_INSET + index * STUDENT_ROW_GAP;
    const row: StudentAreaLayout["fieldRows"][number] = {
      label: `${field.label}：`,
      labelX: MARGIN_X + 5,
      labelY,
      lineX1: MARGIN_X + 18,
      lineX2: MARGIN_X + infoWidth - 9,
      lineY
    };
    // 座位号方格：考号格不超过 5 格时贴在考号行右侧（考号线缩短、右侧写「座号：」），
    // 否则座位号已单独成行——此时两格紧跟标签左侧对齐，不再固定缩到 31mm 处
    if (seatShareExamRow ? field.label === "考号" : field.label === "座位号") {
      const shareRow = field.label === "考号";
      // 考号按格时格子会往右占，座号标签跟着右移到格子后面，避免压字；
      // 9pt「座号：」约 9.5mm 宽，两格 11.6mm，信息栏内宽 66mm 刚好收在框内。
      const seatLabelX = MARGIN_X + (shareRow ? (examNumberBoxes ? 42.5 : 34) : 31);
      const boxesX = shareRow
        ? MARGIN_X + (examNumberBoxes ? 51.5 : 45)
        // 座位号换行独占一行时，两格紧跟「座位号：」文字后面（约 19mm 处），不再居中摆放
        : MARGIN_X + 19;
      if (shareRow) row.lineX2 = MARGIN_X + (examNumberBoxes ? 41 : 32);
      else row.lineX2 = row.lineX1;
      row.seatLabel = { text: shareRow ? "座号：" : "", x: seatLabelX, y: labelY };
      row.boxes = [0, 1].map((slot) => {
        const boxX = boxesX + slot * (SEAT_BOX_W + SEAT_BOX_GAP);
        return rect(boxX, lineY - SEAT_BOX_H + 0.8, SEAT_BOX_W, SEAT_BOX_H);
      });
    }
    // 考号按格显示：占标签后到座号/框右缘之间的空间，格数可调
    if (field.label === "考号" && examNumberBoxes) {
      const startX = MARGIN_X + 18;
      // 座号并排时把右侧 41mm 之后留给「座号：」+两格；座位号换行后考号格可用满整行
      const endX = seatShareExamRow ? MARGIN_X + 41 : MARGIN_X + infoWidth - 9;
      const gapX = 0.35;
      const boxW = Math.max(1.8, Math.min(5.2, (endX - startX - gapX * (examNumberDigits - 1)) / examNumberDigits));
      row.lineX1 = row.lineX2 = startX;
      row.idBoxes = Array.from({ length: examNumberDigits }, (_, slot) =>
        rect(startX + slot * (boxW + gapX), lineY - SEAT_BOX_H + 0.8, boxW, SEAT_BOX_H)
      );
    }
      fieldRows.push(row);
    });
  }
  const fieldsBottom = inlineInfo
    ? y + 10.2
    : enabledFields.length > 0
      ? y + STUDENT_LINE_INSET + (enabledFields.length - 1) * STUDENT_ROW_GAP
      : y + 10;
  const notesY = fieldsBottom + (inlineInfo ? 2 : 4);
  const notesBottom =
    showNotes && notesLines.length > 0 ? notesY + notesLines.length * notesLineH : fieldsBottom + 2.5;
  // 只有条码、没有涂号区时，信息栏高度按「字段行高」与「条码高 + 上下余量」取大，不再固定 29mm
  const barcodeMinHeight = showBarcode ? Math.min(info.barcodeHeightMm ?? 18, 40) + 4 : 0;
  const infoAreaHeight = Math.max(
    inlineInfo ? 12.5 : Math.max(showStudentNumber ? 29 : 14, barcodeMinHeight),
    notesBottom - y
  );
  const areaHeight = Math.max(digitAreaHeight, infoAreaHeight);
  const infoRect = rect(MARGIN_X, y, infoWidth, areaHeight);
  // 右侧区：涂号区 + 条码区（互斥）。digitRect 宽 0 时 firstBodyY 会跳过涂号区。
  const rightX = MARGIN_X + infoWidth + 4;
  const rightW = BODY_WIDTH - infoWidth - 4;
  const barcodeW = showBarcode
    ? Math.max(16, Math.min(info.barcodeWidthMm ?? 42, rightW))
    : 0;
  const barcodeH = showBarcode ? Math.max(8, Math.min(info.barcodeHeightMm ?? 18, areaHeight - 2)) : 0;
  const digitWidth = digitPaneW;
  const digitRect = rect(rightX, y, digitWidth, areaHeight);
  const barcodeRect = showBarcode
    ? rect(rightX + rightW - barcodeW, y + (areaHeight - barcodeH) / 2, barcodeW, barcodeH)
    : undefined;
  const digitCells: StudentAreaLayout["digitCells"] = [];
  const handCells: Rect[] = [];
  const cellGap = 0.8;
  const usableW = Math.max(20, digitRect.width - DIGIT_LABEL_W - 3);
  // 数字格按列宽均分（相邻共边），不再固定 4.6mm 小格居中留大片空隙
  const cellW = Math.max(3.4, (usableW - cellGap * 9) / 10);
  const cellH = Math.min(3.4, rowH - 1.2);
  const startX = digitRect.x + DIGIT_LABEL_W + 0.6;
  const extraTop = Math.max(0, areaHeight - DIGIT_GRID_TOP - rowCount * rowH) / 2;
  const startY = digitRect.y + DIGIT_GRID_TOP + extraTop;

  if (showStudentNumber) {
    for (let digitIndex = 0; digitIndex < rowCount; digitIndex += 1) {
      const rowTop = startY + digitIndex * rowH;
      // 最左一列：每行一个空格，留给学生手写考号（上方有「考号」标签）
      handCells.push(rect(digitRect.x + 0.6, rowTop, DIGIT_LABEL_W - 1.2, cellH));
      for (let digit = 0; digit <= 9; digit += 1) {
        const cell = rect(startX + digit * (cellW + cellGap), rowTop, cellW, cellH);
        digitCells.push({ digitIndex, digit, rect: cell });
        page.elements.push({
          id: `p${page.pageNumber}_student_${digitIndex}_${digit}`,
          type: "student_digit",
          digitIndex,
          digit,
          rect: cell
        });
      }
    }
  }

  page.studentArea = {
    infoRect: rect(MARGIN_X, y, infoWidth, areaHeight),
    digitRect,
    digitCells,
    ...(handCells.length > 0 ? { handCells } : {}),
    ...(digitCells.length > 0
      ? {
          // 「考号」标签放在最左一列手写格的上方（与「填涂号区」标题同一行）
          digitLabelRect: rect(digitRect.x + 0.4, digitRect.y + 1.3, DIGIT_LABEL_W, 4.8)
        }
      : {}),
    ...(barcodeRect
      ? { barcodeRect, barcodeLabel: (info.barcodeLabel || "").trim() || "条码粘贴处" }
      : {}),
    fieldRows,
    ...(showNotes && notesLines.length > 0 ? { notesLines, notesY } : {})
  };
  return page.studentArea;
}

function bodyBottom(): number {
  return PAGE_HEIGHT - BOTTOM_MARGIN;
}

function titleHeight(): number {
  // 大题标题只占 6mm（10pt 字高约 3.5mm），原来 8mm 会在标题与框之间白出一条
  return 6;
}

function objectiveArrangementMode(questions: ObjectiveQuestionDefinition[]): ObjectiveArrangementMode {
  if (questions.some(isVerticalQuestion)) {
    return "vertical-grid";
  }
  if (questions.some(isVerticalOptionsQuestion)) {
    return "vertical-options";
  }
  return questions.length >= 15 ? "grid" : "rows";
}

function isWideObjectiveQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionCount > OBJECTIVE_WIDE_OPTION_THRESHOLD;
}

function isVerticalQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionLayout === "vertical";
}

function isVerticalOptionsQuestion(question: ObjectiveQuestionDefinition): boolean {
  return question.optionLayout === "vertical-options";
}

/** 选项竖排题（A/B/C/D 纵向堆叠）自所在物理行顶部起占用的高度。 */
function objectiveQuestionContentHeight(question: ObjectiveQuestionDefinition): number {
  const settings = OBJECTIVE_SETTINGS;
  if (isVerticalOptionsQuestion(question)) {
    return OBJECTIVE_OPTION_TOP_OFFSET + question.optionCount * (settings.optionHeight + OBJECTIVE_VERTICAL_OPTION_GAP_MM);
  }
  return OBJECTIVE_OPTION_TOP_OFFSET + settings.optionHeight;
}

/** 该题需要预留的物理行数（行高 = rowHeight；竖排选项题按内容高度向上取整）。 */
function objectiveQuestionRowSpan(question: ObjectiveQuestionDefinition): number {
  if (!isVerticalOptionsQuestion(question)) return 1;
  return Math.max(1, Math.ceil(objectiveQuestionContentHeight(question) / OBJECTIVE_SETTINGS.rowHeight));
}

function isSoloRowQuestion(question: ObjectiveQuestionDefinition): boolean {
  return isWideObjectiveQuestion(question);
}

/**
 * 横排选项的水平间距：默认沿用密度设定，只在「该题实际可用的宽度」装不下时才收紧，
 * 避免选项压到相邻题目（正常 4 选项题目间距与此前完全一致）。
 */
function objectiveOptionGap(question: ObjectiveQuestionDefinition, availableWidthMm: number): number {
  const count = Math.max(1, question.optionCount);
  if (count <= 1) return OBJECTIVE_SETTINGS.optionGap;
  const available = availableWidthMm - OBJECTIVE_LABEL_TO_OPTION_GAP - OBJECTIVE_SETTINGS.optionWidth;
  return Math.max(1.2, Math.min(OBJECTIVE_SETTINGS.optionGap, available / (count - 1)));
}

function objectiveGridCellQuestions(mode: ObjectiveArrangementMode): number {
  if (mode === "vertical-grid") return OBJECTIVE_VERTICAL_GROUP_QUESTIONS;
  if (mode === "vertical-options") return OBJECTIVE_VERTICAL_OPTIONS_CELL_SLOTS;
  return OBJECTIVE_GRID_CELL_QUESTIONS;
}

function objectiveRowsForQuestions(questions: ObjectiveQuestionDefinition[], mode: ObjectiveArrangementMode): ObjectiveRow[] {
  const rows: ObjectiveRow[] = [];

  if (mode === "rows") {
    let standardRow: ObjectiveQuestionDefinition[] = [];
    const flushStandardRow = () => {
      if (standardRow.length > 0) {
        rows.push({ type: "standard", questions: standardRow });
        standardRow = [];
      }
    };

    for (const question of questions) {
      if (isSoloRowQuestion(question)) {
        flushStandardRow();
        rows.push({ type: "wide", question });
        continue;
      }

      standardRow.push(question);
      if (standardRow.length === OBJECTIVE_STANDARD_COLUMNS) {
        flushStandardRow();
      }
    }
    flushStandardRow();
    return rows;
  }

  const gridCellQuestions = objectiveGridCellQuestions(mode);
  let gridCells: ObjectiveGridSlot[][] = [[]];
  const flushGridRow = () => {
    const nonEmptyCells = gridCells.filter((cell) => cell.length > 0);
    if (nonEmptyCells.length > 0) {
      rows.push({ type: "grid", cells: nonEmptyCells });
    }
    gridCells = [[]];
  };

  for (const question of questions) {
    if (isSoloRowQuestion(question)) {
      flushGridRow();
      rows.push({ type: "wide", question });
      continue;
    }

    const span = objectiveQuestionRowSpan(question);
    let currentCell = gridCells[gridCells.length - 1];
    const cellUsed = currentCell.reduce((sum, slot) => sum + slot.span, 0);
    if (cellUsed + span > gridCellQuestions) {
      if (gridCells.length === OBJECTIVE_STANDARD_COLUMNS) {
        flushGridRow();
      } else {
        gridCells.push([]);
      }
      currentCell = gridCells[gridCells.length - 1];
    }

    currentCell.push({ question, span });
  }
  flushGridRow();
  return rows;
}

function objectiveRowHeight(row: ObjectiveRow): number {
  if (activeLayoutVersion >= 3 && row.type === "wide") return objectiveQuestionRowSpan(row.question);
  if (row.type === "grid") {
    return Math.max(...row.cells.map((cell) => cell.reduce((sum, slot) => sum + slot.span, 0)));
  }
  return 1;
}

function objectivePhysicalRowOffsets(rows: ObjectiveRow[], mode: ObjectiveArrangementMode): number[] {
  const offsets: number[] = [];
  let yOffset = 0;

  rows.forEach((row, rowIndex) => {
    const rowHeight = objectiveRowHeight(row);
    for (let offset = 0; offset < rowHeight; offset += 1) {
      offsets.push(round(yOffset + offset * OBJECTIVE_SETTINGS.rowHeight));
    }
    yOffset += rowHeight * OBJECTIVE_SETTINGS.rowHeight;
    if (mode !== "rows" && rowIndex < rows.length - 1) {
      yOffset += OBJECTIVE_GRID_ROW_GAP;
    }
  });

  return offsets;
}

// V1/V2 PDFs allocated panels by row count, before measuring row gaps and tall options.
function legacyObjectiveRowCapacity(height: number): number {
  const firstRowHeight = OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + OBJECTIVE_SETTINGS.optionHeight + OBJECTIVE_INNER_BOTTOM;
  return Math.max(1, Math.floor((height - firstRowHeight) / OBJECTIVE_SETTINGS.rowHeight) + 1);
}

function objectiveSegmentForAvailableHeight(
  questions: ObjectiveQuestionDefinition[],
  mode: ObjectiveArrangementMode,
  availableHeightMm: number
): ObjectiveQuestionDefinition[] {
  const legacyRowLimit = legacyObjectiveRowCapacity(availableHeightMm);
  let segment: ObjectiveQuestionDefinition[] = [];

  for (const question of questions) {
    const candidate = [...segment, question];
    const exceedsPanel = activeLayoutVersion >= 3
      ? objectiveHeightForQuestions(candidate, mode) > availableHeightMm
      : objectiveRowsForQuestions(candidate, mode).reduce((sum, row) => sum + objectiveRowHeight(row), 0) > legacyRowLimit;
    if (segment.length > 0 && exceedsPanel) {
      return segment;
    }
    segment = candidate;
  }

  return segment.length > 0 ? segment : questions.slice(0, 1);
}

function objectiveHeightForQuestions(questions: ObjectiveQuestionDefinition[], mode: ObjectiveArrangementMode): number {
  const rows = objectiveRowsForQuestions(questions, mode);
  const rowOffsets = objectivePhysicalRowOffsets(rows, mode);
  if (rowOffsets.length === 0) {
    return OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + OBJECTIVE_INNER_BOTTOM;
  }
  const settings = OBJECTIVE_SETTINGS;
  let contentBottom = 0;
  let physicalRow = 0;
  // 逐题取「题所在物理行偏移 + 题内容高度」，选项竖排题的内容高度远超单行，需按题计算
  const noteQuestionBottom = (question: ObjectiveQuestionDefinition, slot: number) => {
    const slotOffset = rowOffsets[slot] ?? slot * settings.rowHeight;
    contentBottom = Math.max(contentBottom, slotOffset + objectiveQuestionContentHeight(question));
  };
  for (const row of rows) {
    if (row.type === "wide") {
      noteQuestionBottom(row.question, physicalRow);
      physicalRow += objectiveQuestionRowSpan(row.question);
    } else if (row.type === "standard") {
      row.questions.forEach((question) => noteQuestionBottom(question, physicalRow));
      physicalRow += 1;
    } else {
      row.cells.forEach((cell) => {
        let slotOffset = physicalRow;
        for (const slot of cell) {
          noteQuestionBottom(slot.question, slotOffset);
          slotOffset += slot.span;
        }
      });
      physicalRow += objectiveRowHeight(row);
    }
  }
  return OBJECTIVE_FRAME_TOP + OBJECTIVE_INNER_TOP + contentBottom + OBJECTIVE_INNER_BOTTOM;
}

function addObjectiveSegment(
  page: PageLayout,
  block: ObjectiveBlock,
  title: string,
  questions: ObjectiveQuestionDefinition[],
  mode: ObjectiveArrangementMode,
  y: number
): number {
  const settings = OBJECTIVE_SETTINGS;
  const objectiveRows = objectiveRowsForQuestions(questions, mode);
  const rowOffsets = objectivePhysicalRowOffsets(objectiveRows, mode);
  const blockHeight = objectiveHeightForQuestions(questions, mode);
  const blockRect = rect(MARGIN_X, y, BODY_WIDTH, blockHeight);
  const frameRect = rect(MARGIN_X, y + OBJECTIVE_FRAME_TOP, BODY_WIDTH, blockHeight - OBJECTIVE_FRAME_TOP);
  const itemAreaY = frameRect.y + OBJECTIVE_INNER_TOP;
  const contentStartX = frameRect.x + OBJECTIVE_CONTENT_SIDE_INSET;
  const contentWidth = frameRect.width - OBJECTIVE_CONTENT_SIDE_INSET * 2;
  const columnWidth = contentWidth / OBJECTIVE_STANDARD_COLUMNS;
  const rowMarkers = rowOffsets.map((rowOffset, row) => {
    const markerY =
      itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET + (settings.optionHeight - OBJECTIVE_ROW_MARKER_SIZE) / 2;
    const left = rect(frameRect.x + 3.4, markerY, OBJECTIVE_ROW_MARKER_SIZE, OBJECTIVE_ROW_MARKER_SIZE);
    const right = rect(frameRect.x + frameRect.width - 5.6, markerY, OBJECTIVE_ROW_MARKER_SIZE, OBJECTIVE_ROW_MARKER_SIZE);
    page.elements.push({
      id: `p${page.pageNumber}_obj_marker_${block.id}_${row}_left`,
      type: "objective_row_marker",
      blockId: block.id,
      row,
      side: "left",
      rect: left
    });
    page.elements.push({
      id: `p${page.pageNumber}_obj_marker_${block.id}_${row}_right`,
      type: "objective_row_marker",
      blockId: block.id,
      row,
      side: "right",
      rect: right
    });
    return { row, left, right };
  });
  const items: PageRenderBlock & { type: "objective" } = {
    type: "objective",
    blockId: block.id,
    title,
    rect: blockRect,
    frameRect,
    rowMarkers,
    items: [],
    density: "compact"
  };

  const addObjectiveQuestion = (question: ObjectiveQuestionDefinition, column: number, physicalRow: number) => {
    const questionNumber = question.questionNumber;
    const labelTextX = contentStartX + column * columnWidth;
    const labelX = labelTextX + 2.5;
    const rowOffset = rowOffsets[physicalRow] ?? physicalRow * settings.rowHeight;
    const labelY = itemAreaY + rowOffset + 2.9;
    const optionStartX = labelTextX + OBJECTIVE_LABEL_TO_OPTION_GAP;
    // 独占整行的题目（选项数超过阈值）可用宽度是整幅内容区，其余题目用所在列宽
    const optionGap = objectiveOptionGap(question, isSoloRowQuestion(question) ? contentWidth : columnWidth);
    const options = OPTIONS.slice(0, question.optionCount).map((label, optionIndex) => {
      // 横排：选项沿 X 展开；选项竖排：A/B/C/D 在题号下方纵向堆叠
      const optionRect = isVerticalOptionsQuestion(question)
        ? rect(
            optionStartX,
            itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET + optionIndex * (settings.optionHeight + OBJECTIVE_VERTICAL_OPTION_GAP_MM),
            settings.optionWidth,
            settings.optionHeight
          )
        : rect(
            optionStartX + optionIndex * optionGap,
            itemAreaY + rowOffset + OBJECTIVE_OPTION_TOP_OFFSET,
            settings.optionWidth,
            settings.optionHeight
          );
      page.elements.push({
        id: `p${page.pageNumber}_obj_${block.id}_${questionNumber}_${label}`,
        type: "objective_option",
        blockId: block.id,
        questionNumber,
        option: label,
        rect: optionRect
      });
      return { label, rect: optionRect };
    });

    items.items.push({ questionNumber, options, labelX: round(labelX), labelY: round(labelY) });
  };

  let physicalRow = 0;
  for (const objectiveRow of objectiveRows) {
    if (objectiveRow.type === "wide") {
      addObjectiveQuestion(objectiveRow.question, 0, physicalRow);
      physicalRow += objectiveQuestionRowSpan(objectiveRow.question);
      continue;
    }

    if (objectiveRow.type === "standard") {
      objectiveRow.questions.forEach((question, column) => addObjectiveQuestion(question, column, physicalRow));
      physicalRow += 1;
      continue;
    }

    const rowHeight = objectiveRowHeight(objectiveRow);
    objectiveRow.cells.forEach((cell, column) => {
      let slotOffset = 0;
      for (const slot of cell) {
        addObjectiveQuestion(slot.question, column, physicalRow + slotOffset);
        slotOffset += slot.span;
      }
    });
    physicalRow += rowHeight;
  }

  page.blocks.push(items);
  return y + blockHeight + BLOCK_GAP_AFTER;
}

function getScoreValues(score: number): Array<number | null> {
  if (score > 16) {
    const maxTens = Math.min(60, Math.floor(score / 10) * 10);
    const tens = Array.from({ length: Math.max(0, maxTens / 10) }, (_, index) => maxTens - index * 10).filter(
      (value) => value >= 10
    );
    return [...tens, null, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0.5];
  }

  const values: number[] = [];
  for (let value = score; value >= 0; value -= 1) {
    values.push(value);
  }
  if (!Number.isInteger(score)) {
    return values;
  }
  values.push(0.5);
  return values;
}

const V1_SCORE_CELL_STEP = 7.6;
const V1_SCORE_CELL_WIDTH = 6.8;
const V1_SCORE_CELL_HEIGHT = 6;
const V1_SCORE_HEADER_HEIGHT = 10;
const V2_SCORE_CELL_STEP = 5.6;
const V2_SCORE_CELL_WIDTH = 5;
const V2_SCORE_CELL_HEIGHT = 4;
const V2_SCORE_HEADER_HEIGHT = 6;
const BLANK_BLOCK_INSET_X = 4;
const BLANK_BLOCK_INSET_Y = 2;
const BLANK_ITEM_GAP_X = 1.6;
const BLANK_ITEM_ROW_HEIGHT = 11;
const BLANK_NUMBER_WIDTH = 8;
const V1_BLANK_SCORE_HEADER_HEIGHT = 7;
const BLANK_INNER_GAP_X = 2.4;
const BLANK_MAX_COLUMNS = 5;
const BLANK_MIN_LINE_WIDTH = 16;
const BLANK_MAX_SHRINK_RATIO = 0.7;
const BLANK_ROW_GAP_Y = 5;
const BLANK_ANNOTATION_CHAR_WIDTH = 2.2;
const BLANK_ANNOTATION_LINE_HEIGHT = 3.4;
const BLANK_ANNOTATION_GAP_Y = 1.5;
/** 解答题块多列排版（block.columns）的列间距（mm） */
const SUBJECTIVE_COLUMN_GAP = 4;
/** 大题与大题之间的垂直间距（mm）：标题本来就自带上方留白，这里只留 1mm，做到紧贴上一块 */
const BLOCK_GAP_AFTER = 1;
const BLANK_IMAGE_GAP_Y = 2;
/** 填空题「流式接排」：同一行内题与题之间的水平间隔（mm） */
const BLANK_FLOW_ITEM_GAP_X = 6;
/** 填空题「流式接排」：默认行间距（mm），块上可调 */
const BLANK_FLOW_ROW_GAP_Y = 2.4;
const BLANK_FLOW_ROW_GAP_MAX = 12;
/** 流式接排时整行联合压缩的比例下限：低于它才把小题推到下一行 */
const BLANK_FLOW_MIN_SCALE = 0.7;
/** 流式接排时单元格底部留白（比网格模式更紧，压掉原来每题一行的大空白） */
const BLANK_FLOW_CELL_PADDING_Y = 2;
const ESSAY_DEFAULT_CELL_MM = 7;
const ESSAY_DEFAULT_LINE_COLOR = "#222";
const ESSAY_DEFAULT_LINE_WIDTH = 0.15;
const ESSAY_GRID_INSET_X = 4;
const ESSAY_MAX_EMPTY_ADVANCES = 12;
const BLANK_ANNO_CHAR_WIDTH = 1.6;
const BLANK_ANNO_GAP = 1.2;

function addManualScoreCells(
  page: PageLayout,
  block: SubjectiveBlock,
  question: SubjectiveQuestion,
  y: number,
  rightX: number
): Array<{ score: number | null; rect: Rect }> {
  const values = getScoreValues(question.score);
  if (activeLayoutVersion >= 2 && question.score <= 0) return [];
  const step = activeLayoutVersion >= 2 ? V2_SCORE_CELL_STEP : V1_SCORE_CELL_STEP;
  const cellWidth = activeLayoutVersion >= 2 ? V2_SCORE_CELL_WIDTH : V1_SCORE_CELL_WIDTH;
  const cellHeight = activeLayoutVersion >= 2 ? V2_SCORE_CELL_HEIGHT : V1_SCORE_CELL_HEIGHT;
  const startX = rightX - values.length * step - 2;
  return values
    .map((score, index) => {
      const scoreRect = rect(startX + index * step, y, cellWidth, cellHeight);
      if (score !== null) {
        page.elements.push({
          id: `p${page.pageNumber}_score_${block.id}_${question.id}_${score}`,
          type: "score_cell",
          blockId: block.id,
          questionId: question.id,
          questionNumber: question.number,
          score,
          rect: scoreRect
        });
      }
      return { score, rect: scoreRect } as { score: number | null; rect: Rect };
    })
    .filter((cell) => cell.score !== null) as Array<{ score: number; rect: Rect }>;
}

function blankQuestionCount(question: SubjectiveQuestion): number {
  return Math.max(1, question.blanks?.items?.length ?? question.blanks?.count ?? 1);
}

function blankLineSpecs(question: SubjectiveQuestion): BlankLineSpec[] {
  const fallbackWidth = question.blanks?.widthMm ?? 22;
  const fallbackHeight = question.blanks?.heightMm ?? 6;
  const items = question.blanks?.items;
  if (items?.length) {
    // 一个小题可以并排多个空：item.lines 条横线共用一个题号，只有第一条画题号/批注
    return items.flatMap((item, index) => {
      const label = item.label ?? formatBlankLabel(question.blanks?.labelStyle, index);
      const lines = Math.max(1, Math.min(6, Math.round(item.lines ?? 1)));
      return Array.from({ length: lines }, (_, lineIndex) => ({
        label: lineIndex === 0 ? label : "",
        // 每条线可以单独设长度：lineWidths[线序]，缺省用 widthMm
        widthMm: Math.max(0, item.lineWidths?.[lineIndex] ?? item.widthMm ?? fallbackWidth),
        heightMm: item.heightMm || fallbackHeight,
        rightAnnotation: lineIndex === 0 ? item.rightAnnotation : undefined,
        breakBefore: lineIndex === 0 ? item.breakBefore === true : false,
        groupStart: lineIndex === 0
      }));
    });
  }

  return Array.from({ length: blankQuestionCount(question) }, (_, index) => ({
    label: formatBlankLabel(question.blanks?.labelStyle, index),
    widthMm: fallbackWidth,
    heightMm: fallbackHeight,
    groupStart: true
  }));
}

function blankAnnotationWidth(text?: string): number {
  if (!text) return 0;
  return text.length * BLANK_ANNO_CHAR_WIDTH + BLANK_ANNO_GAP;
}

function blankLabelWidth(question: SubjectiveQuestion, index: number): number {
  const label = blankLineSpecs(question)[index]?.label ?? "";
  return label ? label.length * 1.5 + 0.5 : 0;
}

function maxBlankLabelWidth(question: SubjectiveQuestion): number {
  return Math.max(0, ...blankLineSpecs(question).map((_, index) => blankLabelWidth(question, index)));
}

/**
 * 题号槽宽：按块内最大题号字符数估算。
 * 题号渲染在单元格左内边 3mm、8pt 左对齐，一位数只需 ~5mm，
 * 原来固定 8mm 会在每个小题前面白出一条（两位数题号才需要更宽）。
 */
function blankNumberSlotWidth(questions: SubjectiveQuestion[]): number {
  const maxChars = Math.max(1, ...questions.map((question) => String(question.number ?? "").length));
  return 2.8 + maxChars * 1.55 + 0.4;
}

/**
 * 填空题块：返回每个空的实际横线宽度（mm）。
 * 优先使用逐空自定义宽度；整列放不下时按比例整体缩小，且不低于最小线宽。
 */
function blankColumnLineWidths(
  question: SubjectiveQuestion,
  columnW: number,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): number[] {
  const specs = blankLineSpecs(question);
  const blankCount = specs.length;
  if (blankCount === 0) return [];
  const labelWidth = labelSlotWidth * blankCount;
  const annoWidth = specs.reduce((sum, spec) => sum + blankAnnotationWidth(spec.rightAnnotation), 0);
  const available =
    columnW - numberSlotWidth - labelWidth - annoWidth - BLANK_INNER_GAP_X * blankCount - 2;
  // 宽度 0 表示「只留题号、不画横线」，不参与缩放
  const requested = (spec: BlankLineSpec) =>
    spec.widthMm <= 0 ? 0 : Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm);
  const totalRequested = specs.reduce((sum, spec) => sum + requested(spec), 0);
  const scale = totalRequested > 0 ? Math.min(1, Math.max(0, available) / totalRequested) : 1;
  return specs.map((spec) => (spec.widthMm <= 0 ? 0 : Math.max(BLANK_MIN_LINE_WIDTH, round(spec.widthMm * scale))));
}

function blankQuestionFitsColumn(
  question: SubjectiveQuestion,
  columnW: number,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): boolean {
  const specs = blankLineSpecs(question);
  const blankCount = specs.length;
  const labelWidth = labelSlotWidth * blankCount;
  const annoWidth = specs.reduce((sum, spec) => sum + blankAnnotationWidth(spec.rightAnnotation), 0);
  const minLineWidth = specs.reduce(
    (sum, spec) => sum + (spec.widthMm <= 0 ? 0 : Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm * BLANK_MAX_SHRINK_RATIO)),
    0
  );
  const needed =
    numberSlotWidth + labelWidth + annoWidth + minLineWidth + BLANK_INNER_GAP_X * blankCount + 2;
  return needed <= columnW;
}

/**
 * 解答题块的「每行小题数」：1（整行）/ 2（半幅）/ 3（三分之一幅），上限 3。
 * 越界、非数字、历史卡片一律按 1，保证老数据排版完全不变。
 */
function subjectiveBlockColumns(block: SubjectiveBlock): number {
  const raw = Number((block as { columns?: number }).columns ?? 1);
  if (!Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(3, Math.round(raw)));
}

function blankBlockColumnCount(questions: SubjectiveQuestion[]): number {
  const labelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const usableW = BODY_WIDTH - BLANK_BLOCK_INSET_X * 2;
  const maxColumns = Math.min(BLANK_MAX_COLUMNS, questions.length);

  for (let columns = maxColumns; columns >= 1; columns -= 1) {
    const columnW = (usableW - BLANK_ITEM_GAP_X * (columns - 1)) / columns;
    if (questions.every((question) => blankQuestionFitsColumn(question, columnW, labelSlotWidth))) {
      return columns;
    }
  }

  return 1;
}

/** 填空题块排版模式：flow = 题与题接排（默认，仿标准答题卡）；grid = 每题一格（旧行为，保留兼容）。 */
function fillBlankLayoutMode(block?: SubjectiveBlock): "flow" | "grid" {
  return block?.fillBlankLayout === "grid" ? "grid" : "flow";
}

/** 填空题流式接排的行间距（mm），块上可调，越界夹到 0~12。 */
function fillBlankRowGap(block?: SubjectiveBlock): number {
  const raw = Number(block?.fillBlankRowGapMm);
  if (!Number.isFinite(raw)) return BLANK_FLOW_ROW_GAP_Y;
  return Math.max(0, Math.min(BLANK_FLOW_ROW_GAP_MAX, raw));
}

/** 该小题按自身设定宽度排下所需的宽度（题号槽 + 各空标签/横线/批注 + 每空后间距）。 */
function blankQuestionIdealWidth(
  question: SubjectiveQuestion,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): number {
  const specs = blankLineSpecs(question);
  if (specs.length === 0) return numberSlotWidth + 2;
  const items = specs.reduce(
    (sum, spec) =>
      sum + labelSlotWidth + Math.max(0, spec.widthMm) + blankAnnotationWidth(spec.rightAnnotation) + BLANK_INNER_GAP_X,
    0
  );
  return numberSlotWidth + items + 3;
}

/** 该小题压到最小线宽后仍能排下的宽度；剩余宽度小于它就换行，避免横线被压成一点。 */
function blankQuestionNeededWidth(
  question: SubjectiveQuestion,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): number {
  const specs = blankLineSpecs(question);
  if (specs.length === 0) return numberSlotWidth + 2;
  const items = specs.reduce(
    (sum, spec) =>
      sum +
      labelSlotWidth +
      (spec.widthMm <= 0 ? 0 : Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm * BLANK_MAX_SHRINK_RATIO)) +
      blankAnnotationWidth(spec.rightAnnotation) +
      BLANK_INNER_GAP_X,
    0
  );
  return numberSlotWidth + items + 3;
}

type BlankFlowItem = { question: SubjectiveQuestion; width: number; stretch?: boolean };
type BlankFlowRow = { items: BlankFlowItem[]; height: number; gapAfter: number };

/** 小题宽度的两段式拆分：fixed 段（题号/标签/批注/间距）不缩，line 段（横线）按比例缩。 */
function blankQuestionWidthParts(
  question: SubjectiveQuestion,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): { fixed: number; line: number } {
  const specs = blankLineSpecs(question);
  const fixed =
    numberSlotWidth +
    specs.reduce(
      (sum, spec) => sum + labelSlotWidth + blankAnnotationWidth(spec.rightAnnotation) + BLANK_INNER_GAP_X,
      0
    );
  const line = specs.reduce((sum, spec) => sum + Math.max(0, spec.widthMm), 0);
  return { fixed, line };
}

/**
 * 把填空题块内的小题切成「行」。
 * flow：逐题贪心接排，放不下才换行；一题不跨行——保证每题仍是可独立切分的矩形；
 * grid：按 blankBlockColumnCount 决定列数，每题一格（旧行为）。
 * 高度估算与正式排版共用本函数，避免两者算出不同的行数。
 */
function blankFlowRows(
  questions: SubjectiveQuestion[],
  usableWidth: number,
  labelSlotWidth: number,
  block?: SubjectiveBlock
): BlankFlowRow[] {
  const numberSlotWidth = blankNumberSlotWidth(questions);
  if (fillBlankLayoutMode(block) === "grid") {
    const columns = blankBlockColumnCount(questions);
    const columnW = (usableWidth - BLANK_ITEM_GAP_X * (columns - 1)) / columns;
    const heights = blankRowHeights(questions, columns, columnW, labelSlotWidth, numberSlotWidth);
    const rows: BlankFlowRow[] = [];
    for (let start = 0; start < questions.length; start += columns) {
      rows.push({
        items: questions.slice(start, start + columns).map((question) => ({ question, width: columnW })),
        height: heights[start / columns] ?? 0,
        gapAfter: 0,
      });
    }
    return rows;
  }

  const rowGap = fillBlankRowGap(block);
  const rows: BlankFlowRow[] = [];
  let current: BlankFlowItem[] = [];
  let used = 0;
  const flush = () => {
    if (current.length === 0) return;
    // 行内统一缩放：整行按设定宽度放不下时，只压横线（fixed 段含题号/标签不动），
    // 同一行的小题一起铺满整行；独占整行的题则反向拉伸横线，像标准卡末题那样排长线。
    const parts = current.map((item) => blankQuestionWidthParts(item.question, labelSlotWidth, numberSlotWidth));
    const gaps = BLANK_FLOW_ITEM_GAP_X * (current.length - 1);
    const fixedSum = parts.reduce((sum, part) => sum + part.fixed, 0);
    const lineSum = parts.reduce((sum, part) => sum + part.line, 0);
    const available = usableWidth - 1.5;
    const need = fixedSum + lineSum + gaps;
    const canStretch = current.length === 1 && current[0].stretch === true && lineSum > 0;
    if (lineSum > 0 && (need > available || canStretch)) {
      const rawScale = (available - fixedSum - gaps) / lineSum;
      const scale = canStretch
        ? Math.max(0.55, Math.min(1.8, rawScale))
        : Math.max(0.55, Math.min(1, rawScale));
      current = current.map((item, index) => ({
        ...item,
        width: Math.min(usableWidth, parts[index].fixed + parts[index].line * scale),
      }));
    }
    const height = Math.max(
      ...current.map((item) =>
        fillBlankCellHeight(item.question, item.width, labelSlotWidth, true, numberSlotWidth)
      )
    );
    rows.push({ items: current, height, gapAfter: rowGap });
    current = [];
    used = 0;
  };

  for (const question of questions) {
    const ideal = Math.min(usableWidth, blankQuestionIdealWidth(question, labelSlotWidth, numberSlotWidth));
    const needed = Math.min(usableWidth, blankQuestionNeededWidth(question, labelSlotWidth, numberSlotWidth));
    const forceOwnRow = question.fullRow === true || ideal >= usableWidth - 0.01;
    if (question.breakBefore === true) flush();
    if (forceOwnRow) {
      flush();
      current = [{ question, width: usableWidth, stretch: true }];
      flush();
      continue;
    }
    if (current.length > 0) {
      // 能否与本行共存：按「整行联合压缩」判断，压缩比跌破下限才换行。
      // 逐题 needed 相加会过于保守，导致明明能压进同一行的题被推到下一行。
      const parts = current
        .map((item) => blankQuestionWidthParts(item.question, labelSlotWidth, numberSlotWidth))
        .concat([blankQuestionWidthParts(question, labelSlotWidth, numberSlotWidth)]);
      const fixedSum = parts.reduce((sum, part) => sum + part.fixed, 0);
      const lineSum = parts.reduce((sum, part) => sum + part.line, 0);
      const gaps = BLANK_FLOW_ITEM_GAP_X * current.length;
      const scale = lineSum > 0 ? (usableWidth - 1.5 - fixedSum - gaps) / lineSum : 0;
      if (scale < BLANK_FLOW_MIN_SCALE) flush();
    }
    const gap = current.length > 0 ? BLANK_FLOW_ITEM_GAP_X : 0;
    const remaining = usableWidth - used - gap;
    const width = Math.max(needed, Math.min(ideal, remaining));
    current.push({ question, width });
    used += gap + width;
  }
  flush();
  return rows;
}

function blankScoreQuestion(questions: SubjectiveQuestion[]): SubjectiveQuestion | undefined {
  if (activeLayoutVersion >= 2) {
    return questions.find((question) => question.style === "manual_score_grid" && question.score > 0);
  }
  return questions.find((question) => question.style === "manual_score_grid") ?? questions[0];
}

/**
 * 按单元格宽度把注记文字按字符折行（中文按全角字符估算宽度）。
 * 折行按去掉 `**`/`*` 标记并折叠空白后的纯文本长度切，行文本与加粗/斜体片段
 * 都从同一个折叠后的 run 序列切片，保证两者严格同窗口（不因 trim/折叠错位）。
 */
function wrapAnnotationLines(text: string, maxWidthMm: number): Array<{ text: string; runs: RichTextRun[] }> {
  const runs = compactRichTextRuns(parseRichText(text));
  const plain = runs.map((run) => run.text).join("");
  if (!plain) return [];
  const charsPerLine = Math.max(1, Math.floor(maxWidthMm / BLANK_ANNOTATION_CHAR_WIDTH));
  const lines: Array<{ text: string; runs: RichTextRun[] }> = [];
  for (let i = 0; i < plain.length; i += charsPerLine) {
    const end = Math.min(i + charsPerLine, plain.length);
    lines.push({ text: plain.slice(i, end), runs: sliceRichTextRuns(runs, i, end) });
  }
  return lines;
}

type FillBlankCellLayout = {
  annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }>;
  blanks: Rect[];
  blankLabels: string[];
  blankRightAnnotations: string[];
  images: QuestionImageRender[];
  bottom: number;
};

type QuestionImageRender = { assetId: string; originalName?: string; rect: Rect; border: boolean };

/**
 * 单张题图的落位：按 mm 宽高摆放（超过可用宽按比例缩），
 * align 决定水平基准，offsetXMm / offsetYMm 是相对基准的微调，
 * 最后统一夹在作答区内，避免负偏移或超大偏移把图拱出框外。
 */
function placeQuestionImage(
  image: NonNullable<SubjectiveQuestion["images"]>[number],
  area: Rect,
  baseY: number
): { rect: Rect; scaled: boolean } {
  const inset = area.width > 40 ? 4 : 2;
  const maxWidth = Math.max(10, area.width - inset * 2);
  const scale = image.widthMm > maxWidth ? maxWidth / image.widthMm : 1;
  const width = Math.max(2, image.widthMm * scale);
  const height = Math.max(2, image.heightMm * scale);
  const baseX =
    image.align === "center"
      ? area.x + (area.width - width) / 2
      : image.align === "right"
        ? area.x + area.width - width - inset
        : area.x + inset;
  const rawX = baseX + (image.offsetXMm ?? 0);
  const minX = area.x + 0.5;
  const maxX = area.x + area.width - width - 0.5;
  const x = maxX <= minX ? minX : Math.min(Math.max(rawX, minX), maxX);
  const y = Math.max(area.y + 0.5, baseY + (image.offsetYMm ?? 0));
  return { rect: rect(round(x), round(y), width, height), scaled: scale < 1 };
}

/**
 * 填空题块单元格内容布局：文字注释（折行）→ 逐空横线（每空独立宽度，可换行）→ 图片。
 * 返回内容绝对坐标与内容底部位置，供高度估算与正式排版共用。
 */
function layoutFillBlankCell(
  question: SubjectiveQuestion,
  cellRect: Rect,
  labelSlotWidth: number,
  pushImageElement?: (image: { assetId: string; originalName?: string; rect: Rect }) => void,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): FillBlankCellLayout {
  const widths = blankColumnLineWidths(question, cellRect.width, labelSlotWidth, numberSlotWidth);
  const specs = blankLineSpecs(question);
  const cellRight = cellRect.x + cellRect.width - 2;
  const startX = cellRect.x + numberSlotWidth;
  let cursorY = cellRect.y + 2;

  const annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }> = [];
  if (question.annotation?.trim()) {
    const lines = wrapAnnotationLines(question.annotation, Math.max(8, cellRect.width - numberSlotWidth - 3));
    lines.forEach((line, index) => {
      annotationLines.push({
        text: line.text,
        rect: rect(
          cellRect.x + BLANK_NUMBER_WIDTH + 1,
          cursorY + index * BLANK_ANNOTATION_LINE_HEIGHT,
          cellRect.width - BLANK_NUMBER_WIDTH - 2,
          BLANK_ANNOTATION_LINE_HEIGHT
        ),
        runs: line.runs
      });
    });
    cursorY += lines.length * BLANK_ANNOTATION_LINE_HEIGHT + BLANK_ANNOTATION_GAP_Y;
  }

  const blanks: Rect[] = [];
  const blankLabels: string[] = [];
  const blankRightAnnotations: string[] = [];
  let x = startX;
  let blankY = cursorY;
  let rowHeight = 0;
  specs.forEach((spec, index) => {
    const lineWidth = widths[index] ?? (spec.widthMm <= 0 ? 0 : Math.max(BLANK_MIN_LINE_WIDTH, spec.widthMm));
    const lineHeight = Math.max(4, spec.heightMm || 6);
    const annoWidth = blankAnnotationWidth(spec.rightAnnotation);
    const itemWidth = labelSlotWidth + lineWidth + annoWidth + BLANK_INNER_GAP_X;
    const hasPrevOnRow = x > startX;
    // 逐空勾选「换行」：该空强制另起一行（前面已有空时才起作用）；
    // 同一小题并排的后续空（groupStart === false）不在这里断行，跟着题号一起排
    const forceBreak = index > 0 && spec.breakBefore === true;
    const sameGroup = spec.groupStart === false;
    if (!sameGroup && ((forceBreak && hasPrevOnRow) || (hasPrevOnRow && x + itemWidth > cellRight))) {
      x = startX;
      blankY += rowHeight + BLANK_ROW_GAP_Y;
      rowHeight = 0;
    }
    const blankX = x + labelSlotWidth;
    blanks.push(rect(blankX, blankY, lineWidth, lineHeight));
    blankLabels.push(spec.label);
    blankRightAnnotations.push(spec.rightAnnotation ?? "");
    x = blankX + lineWidth + annoWidth + BLANK_INNER_GAP_X;
    rowHeight = Math.max(rowHeight, lineHeight);
  });
  const blanksBottom = blanks.length > 0 ? Math.max(...blanks.map((blank) => blank.y + blank.height)) : cursorY;

  const images: Array<{ assetId: string; originalName?: string; rect: Rect; border: boolean }> = [];
  let imageY = blanksBottom + 2;
  for (const image of question.images ?? []) {
    const placed = placeQuestionImage(image, cellRect, imageY);
    images.push({
      assetId: image.assetId,
      originalName: image.originalName,
      rect: placed.rect,
      border: image.border === true
    });
    if (pushImageElement) {
      pushImageElement({ assetId: image.assetId, originalName: image.originalName, rect: placed.rect });
    }
    imageY = placed.rect.y + placed.rect.height + BLANK_IMAGE_GAP_Y;
  }
  const bottom = images.length > 0 ? imageY - BLANK_IMAGE_GAP_Y : blanksBottom;

  return { annotationLines, blanks, blankLabels, blankRightAnnotations, images, bottom };
}

function fillBlankCellHeight(
  question: SubjectiveQuestion,
  columnW: number,
  labelSlotWidth: number,
  tight = false,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): number {
  const cell = layoutFillBlankCell(question, rect(0, 0, columnW, 0), labelSlotWidth, undefined, numberSlotWidth);
  const padding = tight ? BLANK_FLOW_CELL_PADDING_Y : 5;
  return Math.max(tight ? 0 : BLANK_ITEM_ROW_HEIGHT, cell.bottom + padding);
}

function blankRowHeights(
  questions: SubjectiveQuestion[],
  columns: number,
  columnW: number,
  labelSlotWidth: number,
  numberSlotWidth = BLANK_NUMBER_WIDTH
): number[] {
  const rows = Math.ceil(questions.length / columns);
  const heights: number[] = [];
  for (let row = 0; row < rows; row += 1) {
    let height = 0;
    for (let col = 0; col < columns; col += 1) {
      const question = questions[row * columns + col];
      if (question) height = Math.max(height, fillBlankCellHeight(question, columnW, labelSlotWidth, false, numberSlotWidth));
    }
    heights.push(height);
  }
  return heights;
}

function answerBlankLabelWidth(spec: BlankLineSpec): number {
  return spec.label ? spec.label.length * 1.8 + 0.8 : 0;
}

function layoutAnswerBlankLines(question: SubjectiveQuestion, contentRect: Rect, topOffset = 13): PlacedBlankLine[] {
  const specs = blankLineSpecs(question);
  // 同一小题内的多个空挤一点，题与题之间留宽一点，避免「线数」把题目连成一片
  const gapInsideGroup = 5;
  const gapBetweenGroups = 9;
  const gapY = 4;
  const leftInset = 5;
  const usableWidth = contentRect.width - leftInset - 5;
  const startX = contentRect.x + leftInset;
  let x = startX;
  let y = contentRect.y + topOffset;
  let rowHeight = 0;
  const placed: PlacedBlankLine[] = [];

  // 同一小题并排的多个空作为一组整体换行，避免「（1）____」和它后面的空被拆到两行
  const groups: BlankLineSpec[][] = [];
  specs.forEach((spec) => {
    if (spec.groupStart !== false || groups.length === 0) groups.push([spec]);
    else groups[groups.length - 1].push(spec);
  });

  const specWidth = (spec: BlankLineSpec) =>
    answerBlankLabelWidth(spec) + spec.widthMm + blankAnnotationWidth(spec.rightAnnotation);

  groups.forEach((group) => {
    const groupWidth = group.reduce((sum, spec, index) => sum + specWidth(spec) + (index > 0 ? gapInsideGroup : 0), 0);
    const rowHasItems = x > startX;
    // 手动换行（breakBefore）或整组放不下 → 整组另起一行
    if (rowHasItems && (group[0].breakBefore || x + groupWidth > startX + usableWidth)) {
      x = startX;
      y += rowHeight + gapY;
      rowHeight = 0;
    }

    group.forEach((spec, index) => {
      const labelWidth = answerBlankLabelWidth(spec);
      const annoWidth = blankAnnotationWidth(spec.rightAnnotation);
      const blankRect = rect(x + labelWidth, y, spec.widthMm, spec.heightMm);
      placed.push({ ...spec, rect: blankRect });
      const gapAfter = index === group.length - 1 ? gapBetweenGroups : gapInsideGroup;
      x = blankRect.x + spec.widthMm + annoWidth + gapAfter;
      rowHeight = Math.max(rowHeight, spec.heightMm);
    });
  });

  return placed;
}

/**
 * 题内第一行空相对「题目矩形顶部」的偏移（不是相对 contentRect）。
 * 有得分格时先让 14mm 给格子，再空 4mm 起排；没有格子时题号占 8mm。
 */
function answerBlankTopOffset(question: SubjectiveQuestion): number {
  if (activeLayoutVersion < 2) return 12;
  const hasHeader =
    question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false && question.score > 0;
  return hasHeader ? 18 : 8;
}

function answerBlankLinesHeight(question: SubjectiveQuestion): number {
  const contentRect = rect(0, 0, BODY_WIDTH, 1);
  const placed = layoutAnswerBlankLines(question, contentRect, answerBlankTopOffset(question));
  if (placed.length === 0) return 0;
  const bottom = Math.max(...placed.map((item) => item.rect.y + item.rect.height));
  return bottom + 3;
}

/** 选择题小题：选项字母（默认 A/B/C/D），块内可按列排布，一行放几个由 choice.columns 决定。 */
const CHOICE_DEFAULT_LABELS = ["A", "B", "C", "D"];

function choiceLabels(question: SubjectiveQuestion): string[] {
  const labels = (question.choice?.labels ?? [])
    .map((label) => String(label ?? "").trim())
    .filter((label) => label.length > 0);
  return labels.length > 0 ? labels : CHOICE_DEFAULT_LABELS;
}

function choiceColumns(question: SubjectiveQuestion): number {
  const labels = choiceLabels(question);
  const configured = Math.floor(question.choice?.columns ?? 4);
  return Math.max(1, Math.min(Number.isFinite(configured) ? configured : 4, Math.max(1, labels.length)));
}

function choiceRowHeight(question: SubjectiveQuestion): number {
  const size = Math.max(2.5, Math.min(8, question.choice?.boxSizeMm ?? 4.4));
  return size + 4;
}

function choiceTotalHeight(question: SubjectiveQuestion): number {
  const labels = choiceLabels(question);
  const rows = Math.ceil(labels.length / choiceColumns(question));
  return 10 + rows * choiceRowHeight(question) + 4;
}

/** 排选项：每行 columns 个，字母在左、填涂方框在右，列宽均分作答区宽度。 */
function layoutChoiceItems(question: SubjectiveQuestion, area: Rect): Array<{ label: string; box: Rect }> {
  const labels = choiceLabels(question);
  const columns = choiceColumns(question);
  const size = Math.max(2.5, Math.min(8, question.choice?.boxSizeMm ?? 4.4));
  const rowHeight = choiceRowHeight(question);
  const columnWidth = area.width / columns;
  return labels.map((label, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const cellX = area.x + column * columnWidth;
    const labelWidth = Math.max(2.4, label.length * 1.7 + 0.8);
    const box = rect(
      cellX + labelWidth + 1.2,
      area.y + row * rowHeight + (rowHeight - size) / 2,
      size,
      size
    );
    return { label, box };
  });
}

function subjectiveQuestionHeight(question: SubjectiveQuestion, columnWidth = BODY_WIDTH): number {
  const scoreHeader = activeLayoutVersion === 1 && question.style === "manual_score_grid" ? 11 : 0;
  const blanksHeight = question.kind === "blank" ? answerBlankLinesHeight(question) : 0;
  const choiceHeight = question.kind === "choice" ? choiceTotalHeight(question) : 0;
  // 图片按 mm 高占位；垂直偏移为正时还要多让出这段距离，否则会压到下一题。
  const imageHeight = (question.images ?? []).reduce(
    (sum, image) => sum + image.heightMm + Math.max(0, image.offsetYMm ?? 0) + 2,
    0
  );
  const annotationHeight = answerAnnotationHeight(question, columnWidth);
  const fixedLinesHeight = fixedAnswerLinesHeight(question);
  // 填空型小题的高度由 answerBlankLinesHeight 从题目矩形顶部起算（含得分格与题号行），
  // 不再叠 baseInset，否则会白出一大块；选择题的选项高度同样自带题号行。
  // 纯图片小题（作图题常见）没有得分格时首图从 +8 起，留 10 的顶端余量就够，不必按 18 计。
  const headerlessImageOnly =
    (question.images?.length ?? 0) > 0 &&
    !(question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false && question.score > 0);
  const baseInset = question.kind === "blank" ? 0 : question.kind === "choice" ? 2 : headerlessImageOnly ? 10 : 18;
  return Math.max(
    question.minHeightMm,
    baseInset + scoreHeader + blanksHeight + choiceHeight + imageHeight + annotationHeight,
    fixedLinesHeight > 0 ? fixedLinesHeight + annotationHeight : 0
  );
}

/**
 * 固定行数全部排出所需的题目高度（不含注记）。V1 的题块高度包含标题占位，
 * V2 标题另行叠加；与 addSubjectiveQuestion 里 firstLineY / lineBottom 的排布公式对齐。
 */
function fixedAnswerLinesHeight(question: SubjectiveQuestion): number {
  if (question.kind !== "lined_answer" || !question.lineGrid?.enabled) return 0;
  const count = Math.min(question.lineGrid.fixedLineCount ?? 0, 30);
  if (count <= 0) return 0;
  const spacing = question.lineGrid.lineSpacingMm || 8;
  const linesHeight = (count - 1) * spacing;
  if (activeLayoutVersion >= 2) {
    const hasHeader = question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false;
    return (hasHeader ? 14 : 10) + linesHeight + 4;
  }
  const header = question.style === "manual_score_grid" ? V1_SCORE_HEADER_HEIGHT : 0;
  return titleHeight() + header + 12 + linesHeight + 5;
}

/** 注记文字（横线上方说明）占用的高度：行数按整幅栏宽估算，与 addSubjectiveQuestion 的排布一致。 */
function answerAnnotationHeight(question: SubjectiveQuestion, columnWidth = BODY_WIDTH): number {
  if (!question.annotation?.trim()) return 0;
  const lines = wrapAnnotationLines(question.annotation, Math.max(8, columnWidth - 12));
  if (lines.length === 0) return 0;
  return lines.length * BLANK_ANNOTATION_LINE_HEIGHT + BLANK_ANNOTATION_GAP_Y;
}

function blankSubjectiveSegmentHeight(
  questions: SubjectiveQuestion[],
  blockTitle: string,
  includeScoreHeader = true,
  block?: SubjectiveBlock,
  insetTop = true,
  insetBottom = true
): number {
  const titleH = blockTitle ? titleHeight() : 0;
  // 只有「真的会画得分格」时才留出顶部高度；关了得分格还留位会让第一行上方空一大块。
  const scoreQuestion = includeScoreHeader ? blankScoreQuestion(questions) : undefined;
  const scoreHeader = scoreQuestion && scoreQuestion.scoreGrid?.enabled !== false
    ? (activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : V1_BLANK_SCORE_HEADER_HEIGHT)
    : 0;
  const usableW = BODY_WIDTH - BLANK_BLOCK_INSET_X * 2;
  const labelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const rows = blankFlowRows(questions, usableW, labelSlotWidth, block);
  const contentH = rows.reduce(
    (sum, row, index) => sum + row.height + (index < rows.length - 1 ? row.gapAfter : 0),
    0
  );
  // 阅卷分组时，组与组之间不留上下内缩：相邻两段共用一条边，版面和整块一张时一致。
  const insets = (insetTop ? BLANK_BLOCK_INSET_Y : 0) + (insetBottom ? BLANK_BLOCK_INSET_Y : 0);
  return titleH + scoreHeader + insets + contentH;
}

function addSubjectiveQuestion(
  page: PageLayout,
  block: SubjectiveBlock,
  question: SubjectiveQuestion,
  blockTitle: string,
  y: number,
  columnRect?: Rect,
  rowTitleHeight = 0
): number {
  const questionHeight = subjectiveQuestionHeight(question, columnRect?.width ?? BODY_WIDTH);
  // 多列时标题只画在该行第一列，但整行共用的标题高度要让每一列都让位，
  // 否则同排的小题框顶会高低不齐（第一列下移、后续列贴着行顶）。
  const titleH = blockTitle ? titleHeight() : rowTitleHeight;
  const height = activeLayoutVersion >= 2 ? questionHeight + titleH : questionHeight;
  // 多列排版（block.columns > 1）时由调用方传入本小题的列矩形；
  // 单列时保持原行为：整个版心宽。
  const colX = columnRect?.x ?? MARGIN_X;
  const colW = columnRect?.width ?? BODY_WIDTH;
  const blockRect = rect(colX, y, colW, height);
  const questionY = y + titleH;
  const questionRect = rect(colX, questionY, colW, activeLayoutVersion >= 2 ? questionHeight : height - titleH);
  const scoreHeaderH = activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : (question.style === "manual_score_grid" ? V1_SCORE_HEADER_HEIGHT : 0);
  const contentRect = rect(
    questionRect.x,
    questionRect.y + scoreHeaderH,
    questionRect.width,
    questionRect.height - scoreHeaderH
  );
  const scoreCells: Array<{ score: number | null; rect: Rect }> = [];
  const lineYs: number[] = [];
  const blanks: Rect[] = [];
  const blankLabels: string[] = [];
  const blankRightAnnotations: string[] = [];
  const images: QuestionImageRender[] = [];
  const choiceItems: Array<{ label: string; box: Rect }> = [];

  if (question.style === "manual_score_grid" && question.scoreGrid?.enabled !== false) {
    scoreCells.push(...addManualScoreCells(page, block, question, questionRect.y + (activeLayoutVersion >= 2 ? 1 : 1.6), questionRect.x + questionRect.width));
  }

  // 横线上方的注记文字（问题反馈 2026-09-23 第 3 条）：
  // 解答题/作文块此前没有注记入口，这里与填空题一致地排在作答区上方，并按占用高度下移作答区。
  const annotationOffset = answerAnnotationHeight(question, questionRect.width);
  const hasV2ScoreHeader = activeLayoutVersion >= 2 && question.style === "manual_score_grid" && scoreCells.length > 0;
  const annotationTopY = activeLayoutVersion >= 2
    ? questionRect.y + (hasV2ScoreHeader ? 14 : 10)
    : contentRect.y + 12;
  const annotationLines: Array<{ text: string; rect: Rect; runs?: RichTextRun[] }> = [];
  if (question.annotation?.trim()) {
    wrapAnnotationLines(question.annotation, Math.max(8, questionRect.width - 12)).forEach((line, index) => {
      annotationLines.push({
        text: line.text,
        rect: rect(questionRect.x + 6, annotationTopY + index * BLANK_ANNOTATION_LINE_HEIGHT, Math.max(8, questionRect.width - 12), BLANK_ANNOTATION_LINE_HEIGHT),
        runs: line.runs
      });
    });
  }

  if (question.kind === "lined_answer" && question.lineGrid?.enabled) {
    const lineSpacing = question.lineGrid.lineSpacingMm || 8;
    const fixedCount = question.lineGrid.fixedLineCount;
    const firstLineY = activeLayoutVersion >= 2
      ? questionRect.y + (hasV2ScoreHeader ? 14 : 10) + annotationOffset
      : contentRect.y + 12 + annotationOffset;
    const lineBottom = activeLayoutVersion >= 2 ? questionRect.y + questionRect.height - 4 : contentRect.y + contentRect.height - 5;

    if (fixedCount && fixedCount > 0) {
      for (let i = 0; i < Math.min(fixedCount, 30); i++) {
        const lineY = firstLineY + i * lineSpacing;
        if (lineY <= lineBottom + 0.5) lineYs.push(round(lineY));
      }
    } else {
      for (let lineY = firstLineY; activeLayoutVersion >= 2 ? lineY <= lineBottom : lineY < lineBottom; lineY += lineSpacing) {
        lineYs.push(round(lineY));
      }
    }
  }

  if (question.kind === "blank") {
    // 用题目矩形本身（含得分格）计算，避免 contentRect 已扣过分格高度、这里再叠一次。
    const answerRect = rect(questionRect.x, questionRect.y, questionRect.width, questionRect.height);
    const placedBlanks = layoutAnswerBlankLines(question, answerRect, answerBlankTopOffset(question));
    blanks.push(...placedBlanks.map((item) => item.rect));
    blankLabels.push(...placedBlanks.map((item) => item.label));
    blankRightAnnotations.push(...placedBlanks.map((item) => item.rightAnnotation || ""));
  }

  // 选择题小题：选项按列排在作答区顶部（题号、得分格由上层统一画）
  if (question.kind === "choice") {
    const choiceTopY = activeLayoutVersion >= 2
      ? questionRect.y + (hasV2ScoreHeader ? 14 : 10) + annotationOffset
      : contentRect.y + 12 + annotationOffset;
    const choiceArea = rect(questionRect.x + 6, choiceTopY, Math.max(20, questionRect.width - 12), choiceRowHeight(question));
    choiceItems.push(...layoutChoiceItems(question, choiceArea));
  }

  let imageY = activeLayoutVersion >= 2
    ? questionRect.y + answerBlankTopOffset(question) + annotationOffset
    : contentRect.y + 8 + annotationOffset;
  // 图片可活动区域从得分格下沿起算：负的垂直偏移顶多贴到得分格，不会压住分数。
  const imageArea = rect(
    questionRect.x,
    hasV2ScoreHeader ? questionRect.y + 14 : questionRect.y,
    questionRect.width,
    questionRect.height - (hasV2ScoreHeader ? 14 : 0)
  );
  for (const image of question.images ?? []) {
    const placed = placeQuestionImage(image, imageArea, imageY);
    if (placed.scaled) {
      ACTIVE_WARNINGS.push(`${block.title} 第 ${question.number} 题的图片宽度超过当前版面，已按比例缩小。`);
    }
    images.push({
      assetId: image.assetId,
      originalName: image.originalName,
      rect: placed.rect,
      border: image.border === true
    });
    page.elements.push({
      id: `p${page.pageNumber}_image_${block.id}_${question.id}_${image.assetId}`,
      type: "image_area",
      blockId: block.id,
      questionId: question.id,
      assetId: image.assetId,
      rect: placed.rect
    });
    imageY = placed.rect.y + placed.rect.height + 2;
  }

  page.elements.push({
    id: `p${page.pageNumber}_subj_${block.id}_${question.id}`,
    type: "subjective_box",
    blockId: block.id,
    questionId: question.id,
    questionNumber: question.number,
    rect: questionRect
  });

  page.blocks.push({
    type: "subjective",
    blockId: block.id,
    title: blockTitle,
    rect: blockRect,
    questions: [
      {
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        score: question.score,
        style: question.style,
        kind: question.kind,
        rect: questionRect,
        contentRect,
        scoreCells,
        lineYs,
        lineGrid: question.lineGrid,
        scoreGrid: question.scoreGrid,
        blanks,
        blankLabels,
        blankRightAnnotations,
        annotationLines,
        blankLabelStyle: question.blanks?.labelStyle,
        blankLabelSlotWidth: maxBlankLabelWidth(question),
        images,
        choiceItems
      }
    ]
  });

  return y + height + BLOCK_GAP_AFTER;
}

function addBlankSubjectiveSegment(
  page: PageLayout,
  block: SubjectiveBlock,
  questions: SubjectiveQuestion[],
  blockTitle: string,
  includeScoreHeader: boolean,
  y: number,
  insetTop = true,
  insetBottom = true,
  gapAfter = BLOCK_GAP_AFTER
): number {
  const height = blankSubjectiveSegmentHeight(questions, blockTitle, includeScoreHeader, block, insetTop, insetBottom);
  const titleH = blockTitle ? titleHeight() : 0;
  const blockRect = rect(MARGIN_X, y, BODY_WIDTH, height);
  const frameRect = rect(MARGIN_X, y + titleH, BODY_WIDTH, height - titleH);
  const renderQuestions: Extract<PageRenderBlock, { type: "subjective" }>["questions"] = [];
  const itemAreaW = frameRect.width - BLANK_BLOCK_INSET_X * 2;
  const scoreQuestion = includeScoreHeader ? blankScoreQuestion(questions) : undefined;
  const scoreCellsByQuestionId = new Map<string, Array<{ score: number | null; rect: Rect }>>();
  const scoreHeader = scoreQuestion && scoreQuestion.scoreGrid?.enabled !== false
    ? (activeLayoutVersion >= 2 ? V2_SCORE_HEADER_HEIGHT : V1_BLANK_SCORE_HEADER_HEIGHT)
    : 0;
  const blankLabelSlotWidth = Math.max(0, ...questions.map(maxBlankLabelWidth));
  const blankNumberSlot = blankNumberSlotWidth(questions);
  const rows = blankFlowRows(questions, itemAreaW, blankLabelSlotWidth, block);

  if (scoreQuestion && scoreQuestion.scoreGrid?.enabled !== false) {
    scoreCellsByQuestionId.set(
      scoreQuestion.id,
      addManualScoreCells(page, block, scoreQuestion, frameRect.y + 1.6, frameRect.x + frameRect.width)
    );
  }

  let rowY = frameRect.y + scoreHeader + (insetTop ? BLANK_BLOCK_INSET_Y : 0);
  rows.forEach((row) => {
    let itemX = frameRect.x + BLANK_BLOCK_INSET_X;
    row.items.forEach((item) => {
      const question = item.question;
      const cellRect = rect(itemX, rowY, item.width, row.height);
      const cell = layoutFillBlankCell(question, cellRect, blankLabelSlotWidth, (image) => {
        page.elements.push({
          id: `p${page.pageNumber}_image_${block.id}_${question.id}_${image.assetId}`,
          type: "image_area",
          blockId: block.id,
          questionId: question.id,
          assetId: image.assetId,
          rect: image.rect
        });
      }, blankNumberSlot);

      page.elements.push({
        id: `p${page.pageNumber}_subj_${block.id}_${question.id}`,
        type: "subjective_box",
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        rect: cellRect
      });

      renderQuestions.push({
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        score: question.score,
        style: question.id === scoreQuestion?.id ? "manual_score_grid" : "plain_subjective",
        kind: question.kind,
        rect: cellRect,
        contentRect: cellRect,
        scoreCells: scoreCellsByQuestionId.get(question.id) ?? [],
        lineYs: [],
        lineGrid: question.lineGrid,
        scoreGrid: question.scoreGrid,
        blanks: cell.blanks,
        blankLabels: cell.blankLabels,
        blankRightAnnotations: cell.blankRightAnnotations,
        annotationLines: cell.annotationLines,
        blankLabelStyle: question.blanks?.labelStyle,
        blankLabelSlotWidth,
        images: cell.images
      });

      itemX += item.width + BLANK_FLOW_ITEM_GAP_X;
    });
    rowY += row.height + row.gapAfter;
  });

  page.blocks.push({
    type: "subjective",
    blockId: block.id,
    title: blockTitle,
    rect: blockRect,
    frameRect,
    frameKind: "fill_blank",
    questions: renderQuestions
  });

  return y + height + gapAfter;
}

function availableHeight(y: number): number {
  return bodyBottom() - y;
}

function firstBodyY(card: AnswerCard, page: PageLayout): number {
  const studentArea = layoutStudentArea(card, page, 48);
  const infoBottom = studentArea.infoRect.y + studentArea.infoRect.height;
  const digitBottom =
    studentArea.digitRect.width > 0 ? studentArea.digitRect.y + studentArea.digitRect.height : 0;
  return Math.max(infoBottom, digitBottom) + 2;
}

function nextPageY(): number {
  return 36;
}

export function buildLayout(card: AnswerCard): LayoutDocument {
  IS_A3 = card.paper?.size === "A3";
  activeLayoutVersion = normalizeLayoutVersion(card.layoutVersion);
  PAGE_WIDTH = IS_A3 ? 420 : 210;
  PAGE_HEIGHT = 297;
  MARGIN_X = OUTER_MARGIN_X;
  BODY_WIDTH = IS_A3
    ? (PAGE_WIDTH - OUTER_MARGIN_X * 2 - A3_PANEL_GAP * 2) / 3
    : PAGE_WIDTH - OUTER_MARGIN_X * 2;
  OBJECTIVE_STANDARD_COLUMNS = IS_A3 ? 3 : 4;
  const warnings: string[] = [];
  ACTIVE_WARNINGS = warnings;
  const pages: PageLayout[] = [createPage(card, 1, true)];
  let page = pages[0];
  let panelIndex = 0;
  activatePanel(page.panels[panelIndex]);
  let y = firstBodyY(card, page);

  const nextPanel = () => {
    panelIndex += 1;
    if (panelIndex >= page.panels.length) {
      page = createPage(card, pages.length + 1, false);
      pages.push(page);
      panelIndex = 0;
    }
    activatePanel(page.panels[panelIndex]);
    y = nextPageY();
  };

  // 前进到下一个「物理页」：作文块等需独占整页的内容使用，避免跨栏碎片。
  const nextPage = () => {
    page = createPage(card, pages.length + 1, false);
    pages.push(page);
    panelIndex = 0;
    activatePanel(page.panels[panelIndex]);
    y = nextPageY();
  };

  const ensureSpace = (height: number) => {
    if (height > availableHeight(y) && page.blocks.length > 0) {
      nextPanel();
    }
  };

  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      let remaining = objectiveQuestionDefinitions(block);
      const arrangementMode = objectiveArrangementMode(remaining);
      let firstSegment = true;

      while (remaining.length > 0) {
        if (activeLayoutVersion >= 3) {
          ensureSpace(objectiveHeightForQuestions([remaining[0]], arrangementMode));
        } else if (page.blocks.length > 0) {
          const firstRow = objectiveRowsForQuestions(remaining, arrangementMode)[0];
          if (objectiveRowHeight(firstRow) > legacyObjectiveRowCapacity(availableHeight(y))) nextPanel();
        }
        const segmentQuestions = objectiveSegmentForAvailableHeight(remaining, arrangementMode, availableHeight(y));
        const height = objectiveHeightForQuestions(segmentQuestions, arrangementMode);

        ensureSpace(height);
        if (height > availableHeight(y)) {
          warnings.push(`${block.title} 的题量较多，当前密度下单页空间不足，已尽量分页排版。`);
        }

        y = addObjectiveSegment(
          page,
          block,
          firstSegment ? block.title : `${block.title}（续）`,
          segmentQuestions,
          arrangementMode,
          y
        );
        remaining = remaining.slice(segmentQuestions.length);
        firstSegment = false;

        if (remaining.length > 0) {
          nextPanel();
        }
      }
      continue;
    }

    layoutSubjectiveBlock(block, ensureSpace, nextPanel, nextPage, () => page, (nextY) => {
      y = nextY;
    }, () => y);
  }

  const allElements = pages.flatMap((item) => item.elements);
  return {
    cardId: card.id,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    pages,
    elements: allElements,
    warnings
  };
}

/* ── Essay Grid Layout ─────────────────────────────── */

function layoutEssayBlock(
  block: SubjectiveBlock,
  nextPanel: () => void,
  getPage: () => PageLayout,
  setY: (value: number) => void,
  getY: () => number
): void {
  const question = block.questions[0];
  if (!question) return;

  const grid: EssayGridConfig = question.essayGrid ?? {
    columns: 0, rows: 0, cellWidthMm: ESSAY_DEFAULT_CELL_MM,
    cellHeightMm: ESSAY_DEFAULT_CELL_MM, targetChars: 600,
    showTitle: true, lineColor: ESSAY_DEFAULT_LINE_COLOR,
    lineWidthMm: ESSAY_DEFAULT_LINE_WIDTH, showFrame: true, showWordScale: true,
  };
  const cellW = Math.max(1, grid.cellWidthMm || ESSAY_DEFAULT_CELL_MM);
  const cellH = Math.max(1, grid.cellHeightMm || ESSAY_DEFAULT_CELL_MM);
  const showTitle = grid.showTitle !== false;
  const showFrame = grid.showFrame !== false;

  // 每栏独立算列数（栏内居中）；A4 单栏。一行只占一栏宽（A3 即纸宽三等分），
  // 一栏填满后换下一栏 / 下一页，而不是让一行横跨三栏（问题反馈 2026-09-23 第 4、5 条）。
  const panelW = BODY_WIDTH;
  const panelInsetX = ESSAY_GRID_INSET_X;
  const usableW = panelW - panelInsetX * 2;
  const columns = grid.columns > 0 ? grid.columns : Math.max(1, Math.floor(usableW / cellW));

  // 标题区高度统一基准；续写栏标题区留白。
  const gridTopBase = showTitle ? 9 : 2;
  const bottomPad = 2;

  // 目标总格子数 = targetChars；跨栏/跨页连续生成，直到累计格子数 >= 目标字数。
  const targetCells = Math.max(1, grid.targetChars || 600);
  let produced = 0;          // 全局已生成格子数
  let isFirstPanelOverall = true;

  while (produced < targetCells) {
    const startY = getY();
    const availableH = availableHeight(startY) - gridTopBase - bottomPad - 4;
    // 行缝（essayGrid.ts）计入高度分配：blockHeight = gridTop + n*(cellH+gap) - gap + bottomPad，
    // 与 essayGridGeometry 的行数公式互为逆运算，保证预览/PDF 解出的行数与分配一致。
    let rowsThisPanel = Math.max(0, Math.floor((availableH + ESSAY_ROW_GAP_MM) / (cellH + ESSAY_ROW_GAP_MM)));
    if (rowsThisPanel <= 0) {
      // 格子高度超过整栏可用高度：换栏/换页也放不下，直接停在当前进度并提示，
      // 避免此前 nextPhysicalPage() + continue 在极端参数下不断建空页。
      ACTIVE_WARNINGS.push(`${block.title} 的格子高度超过版心可用高度，作文格未完整排布。`);
      break;
    }

    const minRowsNeeded = Math.ceil((targetCells - produced) / columns);
    const rowsToDraw = Math.min(rowsThisPanel, minRowsNeeded);
    const blockHeight = gridTopBase + rowsToDraw * (cellH + ESSAY_ROW_GAP_MM) - ESSAY_ROW_GAP_MM + bottomPad;

    const blockRect = rect(MARGIN_X, startY, panelW, blockHeight);
    getPage().blocks.push({
      type: "subjective",
      blockId: block.id,
      title: isFirstPanelOverall ? block.title : "",
      rect: blockRect,
      frameRect: showFrame ? blockRect : undefined,
      essayStartCell: produced,
      questions: [{
        blockId: block.id,
        questionId: question.id,
        questionNumber: question.number,
        score: question.score,
        style: question.style,
        kind: question.kind,
        rect: blockRect,
        contentRect: rect(MARGIN_X + panelInsetX, startY + gridTopBase, usableW, blockHeight - gridTopBase - bottomPad),
        scoreCells: [],
        lineYs: [],
        blanks: [],
        images: [],
      }],
    });

    produced += rowsToDraw * columns;
    setY(startY + blockHeight + 4);
    isFirstPanelOverall = false;

    if (produced < targetCells) {
      nextPanel();
    }
  }
}

function layoutSubjectiveBlock(
  block: SubjectiveBlock,
  ensureSpace: (height: number) => void,
  nextPanel: () => void,
  nextPhysicalPage: () => void,
  getPage: () => PageLayout,
  setY: (value: number) => void,
  getY: () => number
): void {
  if (activeLayoutVersion >= 2) {
    for (const question of block.questions) {
      if (question.style === "manual_score_grid" && question.score <= 0) {
        ACTIVE_WARNINGS.push(`${block.title} 第 ${question.number} 题启用了分数格，但分值为 0；分数格暂不显示，请先设置分值。`);
      }
    }
  }
  const isEssayBlock = block.blockKind === "essay";

  if (isEssayBlock) {
    // 作文块独占新物理页：若当前页已有内容，先跳到下一物理页顶部，
    // 避免作文格嵌入上一页答题区（截图所见「第一页底部窄条」问题）。
    if (getPage().blocks.length > 0) {
      nextPhysicalPage();
    }
    layoutEssayBlock(block, nextPanel, getPage, setY, getY);
    return;
  }

  const isFillBlankBlock =
    block.blockKind === "fill_blank" ||
    (!block.blockKind &&
      !block.title.includes("解答") &&
      block.questions.length > 0 &&
      block.questions.every((question) => question.kind === "blank"));

  if (isFillBlankBlock) {
    let remaining = [...block.questions];
    let firstSegment = true;
    const reviewGroupSize = Math.max(0, Math.floor(Number(block.segmentSize) || 0));

    while (remaining.length > 0) {
      // 开了阅卷分组就不写「（续）」标题：组与组之间只是切块边界，版面上不该多出一行标题。
      const title = firstSegment
        ? block.title
        : reviewGroupSize > 0
          ? ""
          : `${block.title}（续）`;
      const grouped = reviewGroupSize > 0;
      // 分组时：首段保留上内缩，中间段上下都不留（与整块一张的版面对齐）。
      const topInset = grouped ? firstSegment : true;
      const bottomInsetFor = (used: number) => (grouped ? used >= remaining.length : true);
      const firstHeight = blankSubjectiveSegmentHeight(
        [remaining[0]], title, firstSegment, block, topInset, bottomInsetFor(1)
      );

      ensureSpace(firstHeight);
      if (firstHeight > availableHeight(getY()) && getPage().blocks.length > 0) {
        nextPanel();
      }

      let count = 0;
      let height = firstHeight;
      // 阅卷分组：设了 segmentSize 就限定「一段最多几题」，切块图按段出（1-2 / 3-4 / 5-6）。
      // 未设或非法值保持旧行为：一段能塞多少塞多少。
      const limit = grouped ? Math.min(remaining.length, reviewGroupSize) : remaining.length;
      for (let index = 1; index <= limit; index += 1) {
        const nextQuestions = remaining.slice(0, index);
        const nextHeight = blankSubjectiveSegmentHeight(
          nextQuestions, title, firstSegment, block, topInset, bottomInsetFor(index)
        );
        if (index > 1 && nextHeight > availableHeight(getY())) break;
        count = index;
        height = nextHeight;
      }

      const segmentQuestions = remaining.slice(0, Math.max(1, count));
      const isLastSegment = segmentQuestions.length >= remaining.length;
      const nextY = addBlankSubjectiveSegment(
        getPage(), block, segmentQuestions, title, firstSegment, getY(),
        topInset, bottomInsetFor(segmentQuestions.length), isLastSegment ? BLOCK_GAP_AFTER : 0
      );
      setY(nextY);
      remaining = remaining.slice(segmentQuestions.length);
      firstSegment = false;

      // 只有「一段没装完全部题目」才换栏继续；按阅卷分组主动断段时保持接排，
      // 否则 6 题分 3 组会把整卡撑成 3 页。
      if (remaining.length > 0 && reviewGroupSize <= 0) {
        nextPanel();
      }
    }
    return;
  }

  const columns = subjectiveBlockColumns(block);

  if (columns <= 1) {
    const frameAll = block.frameAll === true;
    // 整块外框的块尽量不拆页：整块能放进一个空页时，先整体换页再排。
    if (frameAll && block.questions.length > 0 && getPage().blocks.length > 0) {
      const totalHeight =
        block.questions.reduce((sum, item) => sum + subjectiveQuestionHeight(item), 0) + (block.title ? titleHeight() : 0);
      if (totalHeight > availableHeight(getY()) && totalHeight <= availableHeight(0)) {
        nextPanel();
      }
    }
    const placed: Array<{ page: PageLayout; index: number; top: number; bottom: number }> = [];
    let firstQuestion = true;

    for (const question of block.questions) {
      const title = firstQuestion ? block.title : "";
      const height = subjectiveQuestionHeight(question) + (title ? titleHeight() : 0);

      ensureSpace(height);
      if (height > availableHeight(getY()) && getPage().blocks.length > 0) {
        nextPanel();
      }

      const page = getPage();
      const index = page.blocks.length;
      const top = getY() + (title ? titleHeight() : 0);
      const nextY = addSubjectiveQuestion(page, block, question, title, getY());
      placed.push({ page, index, top, bottom: nextY - 4 });
      setY(nextY);
      firstQuestion = false;
    }

    // 整块外框：块内小题不再各画一个框，改成整块一个外框 + 题间细线。
    // 跨页时按页分组，每页各自成框（两页之间不能连成一个框）。
    if (frameAll) {
      const groups = new Map<PageLayout, typeof placed>();
      for (const item of placed) {
        const list = groups.get(item.page) ?? [];
        list.push(item);
        groups.set(item.page, list);
      }
      for (const [page, items] of groups) {
        const top = items[0].top;
        const bottom = items[items.length - 1].bottom;
        if (bottom - top <= 4) continue;
        const outer = rect(MARGIN_X, top, BODY_WIDTH, bottom - top);
        const dividers: number[] = [];
        items.forEach((item, index) => {
          const segment = page.blocks[item.index];
          if (!segment || segment.type !== "subjective") return;
          segment.frameRect = outer;
          segment.frameKind = "answer";
          if (index < items.length - 1) dividers.push(round(item.bottom + 2));
        });
        const firstSegment = page.blocks[items[0].index];
        if (dividers.length > 0 && firstSegment && firstSegment.type === "subjective") {
          firstSegment.dividers = dividers;
        }
      }
    }
    return;
  }

  // 多列排版：一行放 columns 个小题，行高取该行最高者，行内每个小题仍各自成段，
  // 这样扫描切块、批改分配看到的还是「一题一块」，只是版面上并排。
  const colW = (BODY_WIDTH - SUBJECTIVE_COLUMN_GAP * (columns - 1)) / columns;
  let firstRow = true;

  for (let start = 0; start < block.questions.length; start += columns) {
    const rowQuestions = block.questions.slice(start, start + columns);
    const title = firstRow ? block.title : "";
    const titleH = title ? titleHeight() : 0;
    const rowHeight = Math.max(...rowQuestions.map((item) => subjectiveQuestionHeight(item, colW))) + titleH;

    ensureSpace(rowHeight);
    if (rowHeight > availableHeight(getY()) && getPage().blocks.length > 0) {
      nextPanel();
    }

    const rowY = getY();
    rowQuestions.forEach((question, index) => {
      const x = MARGIN_X + index * (colW + SUBJECTIVE_COLUMN_GAP);
      addSubjectiveQuestion(getPage(), block, question, index === 0 ? title : "", rowY, rect(x, rowY, colW, rowHeight), titleH);
    });
    setY(rowY + rowHeight + 4);
    firstRow = false;
  }
}
