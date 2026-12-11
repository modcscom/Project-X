/**
 * 「参考答案及评分标准」解析：从答案 PDF/图片文本里读出每道题的分值，
 * 供答题卡一键回填（设计器里的「参考答案 → 自动分配分值」）。
 *
 * 设计取舍：不依赖大模型。这类评分标准文档的写法高度固定
 * （"一、填空题(每空2分,共28分)" ／ "二、选择题(每小题3分,共24分)" ／
 *  "四、实验探究题(第17题6分,第18题6分,第19题8分,共20分)"），
 * 用规则解析更准、更快、离线可用；解析不出的部分返回 warnings 由教师手工改。
 */

export type AnswerKeyQuestion = {
  /** 题号（本卷卷面题号） */
  number: number;
  /** 该题分值 */
  score: number;
  /** 填空题的空数（分值 = 空数 × 每空分） */
  blanks?: number;
  /** 选择题答案，如 "B" / "AC" */
  answer?: string;
};

export type AnswerKeySection = {
  title: string;
  kind: "fill" | "choice" | "draw" | "subjective" | "unknown";
  perQuestion?: number;
  perBlank?: number;
  /** 大题标注的合计分（用于校核） */
  total?: number;
  questions: AnswerKeyQuestion[];
};

export type AnswerKeyScoreTable = {
  sections: AnswerKeySection[];
  grandTotal: number;
  warnings: string[];
};

const SECTION_HEADER = /([一二三四五六七八九十]+)、\s*([^(\n]{1,16}?)\s*\(([^)]{0,160})\)/g;

function normalize(text: string): string {
  return text
    .replace(/[\u3000\t]+/g, " ")
    // "0. 5 分" → "0.5 分"，只合并 1~2 位小数："5. 100"（题号 5）不能被并成 "5.100"
    .replace(/(\d)\s*\.\s*(\d{1,2})(?!\d)/g, "$1.$2")
    .replace(/\s*、\s*/g, "、")
    .replace(/\s*（\s*/g, "(")
    .replace(/\s*）\s*/g, ")")
    .replace(/\s*，\s*/g, ",")
    .replace(/\s*；\s*/g, ";")
    .replace(/\s*：\s*/g, ":")
    .replace(/\s*,\s*/g, ",")
    .replace(/ {2,}/g, " ");
}

function numberOf(text: string, pattern: RegExp): number | undefined {
  const matched = text.match(pattern);
  if (!matched) return undefined;
  const value = Number(matched[1]);
  return Number.isFinite(value) ? value : undefined;
}

function kindOf(title: string): AnswerKeySection["kind"] {
  if (/填空/.test(title)) return "fill";
  if (/选择/.test(title)) return "choice";
  if (/作图|画图/.test(title)) return "draw";
  if (/实验|综合|应用|解答|计算|简答/.test(title)) return "subjective";
  return "unknown";
}

function parseHeaderInfo(info: string): {
  perBlank?: number;
  perQuestion?: number;
  total?: number;
  list: Array<{ number: number; score: number }>;
} {
  const flat = info.replace(/\s+/g, "");
  const perBlank = numberOf(flat, /每空([\d.]+)分/);
  const perQuestion = numberOf(flat, /每(?:小)?题([\d.]+)分/);
  const total = numberOf(flat, /共([\d.]+)分/);
  const list: Array<{ number: number; score: number }> = [];
  const re = /第(\d+)题([\d.]+)分/g;
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(flat))) list.push({ number: Number(matched[1]), score: Number(matched[2]) });
  return { perBlank, perQuestion, total, list };
}

/** 按「1. 2. 3.」切出各题正文，只接受从首题开始连续递增的题号，防止把小数/编号误判为题目 */
function splitByQuestionNumber(body: string): Array<{ number: number; text: string }> {
  // 题号形如 "5. 100"（点后空格），小数已在 normalize 里合并掉，不再出现 "1. 5"
  const re = /(^|[\s;。])(\d{1,2})\s*\.\s(?=\S)/g;
  const hits: Array<{ number: number; index: number }> = [];
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(body))) {
    hits.push({ number: Number(matched[2]), index: matched.index + matched[1].length });
  }
  const kept: Array<{ number: number; index: number }> = [];
  let expect = hits.length > 0 ? hits[0].number : 1;
  for (const hit of hits) {
    if (hit.number === expect) {
      kept.push(hit);
      expect += 1;
    }
  }
  return kept.map((hit, index) => ({
    number: hit.number,
    text: body.slice(hit.index, index + 1 < kept.length ? kept[index + 1].index : body.length),
  }));
}

/** 填空题空数：有 ①②③ 编号按编号数，否则按分号分段数 */
function countBlanks(text: string): number {
  const circled = text.match(/[①②③④⑤⑥⑦⑧⑨⑩]/g);
  if (circled && circled.length > 0) return new Set(circled).size;
  const parts = text.split(";").map((part) => part.trim()).filter(Boolean);
  return Math.max(1, parts.length);
}

function parseFillSection(body: string, perBlank?: number, perQuestion?: number, total?: number): AnswerKeySection["questions"] {
  const items = splitByQuestionNumber(body);
  const questions = items.map((item) => {
    const blanks = countBlanks(item.text);
    const score = perBlank ? Number((blanks * perBlank).toFixed(3)) : (perQuestion ?? 0);
    return { number: item.number, score, blanks };
  });
  const sum = questions.reduce((acc, q) => acc + q.score, 0);
  if (total && questions.length > 0 && Math.abs(sum - total) > 1e-6) {
    // 空数没数对时退化为「大题总分平均到各题」，教师可在预览里改
    const even = Number((total / questions.length).toFixed(3));
    return questions.map((q) => ({ ...q, score: even }));
  }
  return questions;
}

function parseChoiceSection(body: string, perQuestion?: number): AnswerKeySection["questions"] {
  const numbersLine = body.match(/题号[:]?\s*([\d\s]+)/);
  const answersLine = body.match(/答案[:]?\s*((?:[A-D]+\s*)+)/);
  const numbers = numbersLine ? (numbersLine[1].match(/\d+/g) ?? []).map(Number) : [];
  const answers = answersLine ? (answersLine[1].match(/[A-D]+/g) ?? []) : [];
  return numbers.map((number, index) => ({
    number,
    score: perQuestion ?? 0,
    answer: answers[index],
  }));
}

function parseSubjectiveSection(
  body: string,
  perQuestion: number | undefined,
  list: Array<{ number: number; score: number }>,
  total: number | undefined,
): AnswerKeySection["questions"] {
  const items = splitByQuestionNumber(body);
  const questions = items.map((item) => {
    const fromList = list.find((entry) => entry.number === item.number);
    if (fromList) return { number: item.number, score: fromList.score };
    if (perQuestion) return { number: item.number, score: perQuestion };
    // 没有大题统一分值时，尝试用小题分值累加，如 "(1)(4分)(2)(2分)"
    const subScores = Array.from(item.text.matchAll(/\(\s*\d+\s*\)\s*\(\s*([\d.]+)\s*分\s*\)/g))
      .map((matched) => Number(matched[1]))
      .filter((value) => Number.isFinite(value));
    const sum = subScores.reduce((acc, value) => acc + value, 0);
    return { number: item.number, score: Number(sum.toFixed(3)) };
  });
  const sum = questions.reduce((acc, q) => acc + q.score, 0);
  if (total && questions.length > 0 && Math.abs(sum - total) > 1e-6) {
    const even = Number((total / questions.length).toFixed(3));
    return questions.map((q) => (q.score > 0 ? q : { ...q, score: even }));
  }
  return questions;
}

export function parseScoreTable(rawText: string): AnswerKeyScoreTable {
  const text = normalize(rawText);
  const warnings: string[] = [];
  const headers: Array<{ title: string; info: string; start: number; end: number }> = [];
  SECTION_HEADER.lastIndex = 0;
  let matched: RegExpExecArray | null;
  while ((matched = SECTION_HEADER.exec(text))) {
    headers.push({
      title: `${matched[1]}、${matched[2].trim()}`,
      info: matched[3],
      start: matched.index + matched[0].length,
      end: Number.MAX_SAFE_INTEGER,
    });
  }
  for (let i = 0; i < headers.length; i++) {
    headers[i].end = i + 1 < headers.length ? headers[i + 1].start : text.length;
  }

  const sections: AnswerKeySection[] = [];
  for (const header of headers) {
    const body = text.slice(header.start, header.end);
    const kind = kindOf(header.title);
    const { perBlank, perQuestion, total, list } = parseHeaderInfo(header.info);
    let questions: AnswerKeyQuestion[] = [];
    if (kind === "fill") questions = parseFillSection(body, perBlank, perQuestion, total);
    else if (kind === "choice") questions = parseChoiceSection(body, perQuestion);
    else questions = parseSubjectiveSection(body, perQuestion, list, total);

    if (questions.length === 0) {
      warnings.push(`「${header.title}」没有解析出题号，请在预览里手工补充`);
    }
    const sum = questions.reduce((acc, q) => acc + q.score, 0);
    if (total && Math.abs(sum - total) > 1e-6) {
      warnings.push(`「${header.title}」各题分值合计 ${sum} 分，与标注的 ${total} 分不一致，请核对`);
    }
    sections.push({
      title: header.title,
      kind,
      perQuestion,
      perBlank,
      total,
      questions,
    });
  }

  if (sections.length === 0) {
    warnings.push("没有识别到大题（一、二、三…），请确认上传的是「参考答案及评分标准」");
  }

  const grandTotal = Number(sections
    .reduce((acc, section) => acc + section.questions.reduce((sum, q) => sum + q.score, 0), 0)
    .toFixed(3));

  return { sections, grandTotal, warnings };
}

export type ScoreApplyPlan = {
  /** 主观题：块 → 题号 → 原分值 → 新分值 */
  subjective: Array<{ blockId: string; blockTitle: string; number: number; from: number; to: number }>;
  /** 客观题分值 */
  objective: Array<{ blockId: string; blockTitle: string; number: number; from: number; to: number }>;
  /** 客观题答案键 */
  answers: Array<{ blockId: string; number: number; from: string; to: string }>;
  /** 答案里出现、但答题卡上没有的题号 */
  unmatched: number[];
};

/** 把解析结果和答题卡现状对照，得到「将改成什么」的预览（不写库） */
export async function buildScoreApplyPlan(
  db: any,
  cardId: string,
  table: AnswerKeyScoreTable,
): Promise<ScoreApplyPlan> {
  const subjectiveRows = await db.all(
    `SELECT q.block_id, q.number, q.score, b.title
       FROM subjective_questions q JOIN subjective_blocks b ON b.id = q.block_id
      WHERE b.card_id = ?`,
    cardId,
  );
  const objectiveRows = await db.all(
    `SELECT q.block_id, q.question_number AS number, q.score, b.title
       FROM objective_questions q JOIN objective_blocks b ON b.id = q.block_id
      WHERE b.card_id = ?`,
    cardId,
  );
  const answerRows = await db.all(
    `SELECT k.block_id, k.question_number AS number, k.correct_options
       FROM objective_answer_keys k JOIN objective_blocks b ON b.id = k.block_id
      WHERE b.card_id = ?`,
    cardId,
  );

  const plan: ScoreApplyPlan = { subjective: [], objective: [], answers: [], unmatched: [] };
  for (const section of table.sections) {
    for (const question of section.questions) {
      const subjective = subjectiveRows.find((row: any) => Number(row.number) === question.number);
      const objective = objectiveRows.find((row: any) => Number(row.number) === question.number);
      if (subjective) {
        plan.subjective.push({
          blockId: subjective.block_id,
          blockTitle: subjective.title ?? "",
          number: question.number,
          from: Number(subjective.score ?? 0),
          to: question.score,
        });
        continue;
      }
      if (objective) {
        plan.objective.push({
          blockId: objective.block_id,
          blockTitle: objective.title ?? "",
          number: question.number,
          from: Number(objective.score ?? 0),
          to: question.score,
        });
        if (question.answer) {
          const existing = answerRows.find(
            (row: any) => row.block_id === objective.block_id && Number(row.number) === question.number,
          );
          let from = "";
          try {
            const parsed = existing ? JSON.parse(existing.correct_options) : [];
            from = Array.isArray(parsed) ? parsed.join("") : String(parsed ?? "");
          } catch {
            from = String(existing?.correct_options ?? "");
          }
          plan.answers.push({
            blockId: objective.block_id,
            number: question.number,
            from,
            to: question.answer,
          });
        }
        continue;
      }
      plan.unmatched.push(question.number);
    }
  }
  return plan;
}

/** 写库：按题号回填分值并（可选）写入客观题答案键。所有写入都限定在这张卡的块内，防止越权改别的卡 */
export async function applyScorePlan(db: any, cardId: string, plan: ScoreApplyPlan): Promise<void> {
  await db.transaction(async (tx: any) => {
    for (const item of plan.subjective) {
      await tx.run(
        `UPDATE subjective_questions SET score = ?
          WHERE block_id = ? AND ABS(number - ?) < 0.001
            AND block_id IN (SELECT id FROM subjective_blocks WHERE card_id = ?)`,
        item.to, item.blockId, item.number, cardId,
      );
    }
    for (const item of plan.objective) {
      await tx.run(
        `UPDATE objective_questions SET score = ?
          WHERE block_id = ? AND question_number = ?
            AND block_id IN (SELECT id FROM objective_blocks WHERE card_id = ?)`,
        item.to, item.blockId, item.number, cardId,
      );
    }
    for (const item of plan.answers) {
      const owned = await tx.get(
        "SELECT id FROM objective_blocks WHERE id = ? AND card_id = ?",
        item.blockId, cardId,
      );
      if (!owned) continue;
      const options = JSON.stringify(item.to.split(""));
      const existing = await tx.get(
        "SELECT block_id FROM objective_answer_keys WHERE block_id = ? AND question_number = ?",
        item.blockId, item.number,
      );
      if (existing) {
        await tx.run(
          "UPDATE objective_answer_keys SET correct_options = ? WHERE block_id = ? AND question_number = ?",
          options, item.blockId, item.number,
        );
      } else {
        await tx.run(
          "INSERT INTO objective_answer_keys (block_id, question_number, correct_options) VALUES (?, ?, ?)",
          item.blockId, item.number, options,
        );
      }
    }
  });
}
