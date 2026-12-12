/**
 * AI 预评（v90 新增）—— 把切块作答图送到多模态模型，产出「逐小题建议分 + 评语」。
 *
 * 定位：**只做建议，不落库**。教师点「采纳」才把分值写进草稿，最终仍由教师提交，
 * 因此这里不写 question_scores、不改切块状态，仅在 ai_analysis_runs 里留一条观测。
 *
 * 服务商复用既有 ai_providers（is_system=1 的校级配置或教师个人配置），
 * api_key 经 decryptField 解密；只支持 OpenAI 兼容的 /chat/completions（含 vision）。
 */
import type { DbAdapter } from "../db";
import { CardRepository } from "../repositories/CardRepository";
import { decryptField } from "../lib/field-crypto";
import { blockCropsDir } from "../../apps/answer-card/server/storage";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AnswerCard } from "../../shared/types";

export interface AiReviewSuggestion {
  questionNumber: string;
  maxScore: number;
  score: number;
  reason: string;
}

export interface AiReviewResult {
  suggestions: AiReviewSuggestion[];
  comment: string;
  model: string;
  providerName: string;
  tokensIn: number;
  tokensOut: number;
}

export interface AiReviewConfig {
  providerId: number;
  name: string;
  providerType: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export class AiReviewError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = "AI_REVIEW_ERROR") {
    super(message);
    this.name = "AiReviewError";
    this.status = status;
    this.code = code;
  }
}

/** base_url 轻量护栏：https 公网，或 http 回环（本机推理）。避免把 Key 发去明文公网地址。 */
function assertSafeBaseUrl(baseUrl: string) {
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch {
    throw new AiReviewError("AI 服务地址不合法", 409, "AI_BAD_BASE_URL");
  }
  if (parsed.protocol === "https:") return;
  const host = parsed.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "http:" && loopback) return;
  throw new AiReviewError("AI 服务地址必须是 https，或本机 http（127.0.0.1）", 409, "AI_UNSAFE_BASE_URL");
}

/** 取一个可用的服务商：优先请求指定的，其次校级，最后个人。 */
export async function resolveAiReviewConfig(
  db: DbAdapter,
  userId: number,
  providerId?: number | null
): Promise<AiReviewConfig> {
  const pick = async (row: any): Promise<AiReviewConfig | null> => {
    if (!row) return null;
    const baseUrl = String(row.base_url ?? "").trim().replace(/\/+$/, "");
    if (!baseUrl) return null;
    const model = firstModel(row.models);
    if (!model) return null;
    const apiKey = decryptField(row.api_key) ?? "";
    if (!apiKey) return null;
    assertSafeBaseUrl(baseUrl);
    return {
      providerId: Number(row.id),
      name: String(row.name ?? "AI 服务商"),
      providerType: String(row.provider_type ?? "openai"),
      baseUrl,
      apiKey,
      model
    };
  };

  if (providerId) {
    const row = await db.get(
      "SELECT * FROM ai_providers WHERE id = ? AND is_active = 1 AND (user_id = ? OR is_system = 1)",
      providerId,
      userId
    );
    const config = await pick(row);
    if (!config) throw new AiReviewError("所选 AI 服务商不可用（缺少 base_url / 模型 / Key）", 409, "AI_PROVIDER_UNAVAILABLE");
    return config;
  }
  const rows = await db.all(
    "SELECT * FROM ai_providers WHERE is_active = 1 AND (is_system = 1 OR user_id = ?) ORDER BY is_system DESC, sort_order, id",
    userId
  );
  for (const row of rows as any[]) {
    const config = await pick(row);
    if (config) return config;
  }
  throw new AiReviewError(
    "尚未配置可用的 AI 服务商。请管理员在「全局设置 → AI 服务商」添加 OpenAI 兼容服务（需支持图片输入的多模态模型）。",
    409,
    "AI_NOT_CONFIGURED"
  );
}

function firstModel(raw: unknown): string {
  if (!raw) return "";
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(value) && value.length > 0) {
      const first = value[0];
      if (typeof first === "string") return first;
      if (first && typeof first === "object" && typeof (first as any).id === "string") return (first as any).id;
    }
    if (typeof value === "string") return value;
  } catch {
    if (typeof raw === "string" && raw.trim() && !raw.trim().startsWith("[")) return raw.trim();
  }
  return "";
}

function blockQuestions(card: AnswerCard, blockId: string) {
  const blocks = (card.bodyBlocks ?? []) as any[];
  const block = blocks.find((item) => String(item?.id) === String(blockId));
  if (!block) return [] as Array<{ questionNumber: string; maxScore: number; scoreType: string }>;

  // 客观题块：题号区间 + 每题分值（个别题可在 questions 里覆盖分数）
  if (block.type === "objective") {
    const start = Number(block.questionStart ?? 0);
    const count = Number(block.questionCount ?? 0);
    const base = Number(block.scorePerQuestion ?? 0) || 0;
    const override = new Map<number, number>();
    for (const item of (block.questions ?? []) as any[]) {
      const num = Number(item?.questionNumber);
      if (Number.isFinite(num) && item?.score !== undefined) override.set(num, Number(item.score) || 0);
    }
    const items: Array<{ questionNumber: string; maxScore: number; scoreType: string }> = [];
    for (let i = 0; i < count; i += 1) {
      const num = start + i;
      items.push({ questionNumber: String(num), maxScore: override.get(num) ?? base, scoreType: "objective" });
    }
    return items;
  }

  // 主观题/填空/作文块：逐小题 number + score
  return ((block.questions ?? []) as any[])
    .map((q) => ({
      questionNumber: String(q?.number ?? ""),
      maxScore: Number(q?.score ?? 0) || 0,
      scoreType: String(block.type ?? "subjective"),
    }))
    .filter((item) => item.questionNumber !== "");
}

interface CropRow {
  id: string;
  exam_id: number;
  block_id: string;
  card_id: string | null;
  question_numbers: string | null;
  image_path: string | null;
  width_px: number | null;
  height_px: number | null;
  block_title: string | null;
  subject: string | null;
  exam_name: string | null;
}

/** 读取切块 + 该块在答题卡上定义的逐小题满分（按切块题号收窄）。 */
export async function loadCropForAi(db: DbAdapter, examId: number, cropId: string) {
  const crop = await db.get(
    `SELECT a.id, a.exam_id, a.block_id, a.question_numbers, a.image_path, a.width_px, a.height_px,
            e.card_id, e.name AS exam_name, e.subject
       FROM answer_block_crops a JOIN exams e ON e.id = a.exam_id
      WHERE a.id = ? AND a.exam_id = ?`,
    cropId,
    examId
  ) as CropRow | undefined;
  if (!crop) throw new AiReviewError("切块不存在或不属于该考试", 404, "CROP_NOT_FOUND");

  let numbers: string[] = [];
  try {
    const parsed = JSON.parse(crop.question_numbers ?? "[]");
    numbers = Array.isArray(parsed) ? parsed.map((n: any) => String(n)) : [];
  } catch { /* 保持空 */ }
  if (numbers.length === 0) throw new AiReviewError("该切块没有题号信息，无法 AI 预评", 409, "CROP_NO_QUESTIONS");

  let questions: Array<{ questionNumber: string; maxScore: number; scoreType: string }> = [];
  if (crop.card_id) {
    try {
      const card = await new CardRepository().findById(crop.card_id);
      if (card) {
        const all = blockQuestions(card, crop.block_id);
        const wanted = new Set(numbers);
        questions = all.filter((item) => wanted.has(item.questionNumber));
      }
    } catch { /* 答题卡读取失败时退回空清单 */ }
  }
  if (questions.length === 0) {
    throw new AiReviewError("未取到该题块的逐小题满分，请检查答题卡题块配置", 409, "CROP_NO_MAX_SCORES");
  }
  return { crop, questions };
}

async function imageDataUrl(crop: CropRow): Promise<string> {
  const raw = String(crop.image_path ?? "");
  if (!raw) throw new AiReviewError("切块缺少图片文件", 409, "CROP_NO_IMAGE");
  // 生产库里 image_path 是绝对路径；历史数据可能是相对 recognition/crops 的路径。
  const file = path.isAbsolute(raw) ? raw : path.join(blockCropsDir, raw.replace(/^recognition\/crops\/?/, ""));
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch {
    throw new AiReviewError("切块图片文件不存在，无法 AI 预评", 409, "CROP_IMAGE_MISSING");
  }
  const ext = path.extname(file).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

/**
 * 调模型：OpenAI 兼容 /chat/completions + image_url。
 * 明确要求模型只回 JSON，解析失败时把原文截断带回，便于教师判断而不是黑屏。
 */
export async function runAiReview(
  db: DbAdapter,
  userId: number,
  params: { examId: number; cropId: string; providerId?: number | null; model?: string | null },
  timeoutMs = 90_000
): Promise<AiReviewResult> {
  const config = await resolveAiReviewConfig(db, userId, params.providerId);
  if (config.providerType.toLowerCase().includes("gemini")) {
    throw new AiReviewError("当前只支持 OpenAI 兼容服务商（如通义、豆包、DeepSeek-VL、GPT-4o），请更换服务商", 409, "AI_PROVIDER_UNSUPPORTED");
  }
  const { crop, questions } = await loadCropForAi(db, params.examId, params.cropId);
  const imageUrl = await imageDataUrl(crop);
  const model = params.model?.trim() || config.model;

  const scoreBoard = questions.map((q) => `第 ${q.questionNumber} 题 满分 ${q.maxScore}`).join("；");
  const prompt = [
    `你是${crop.subject || "学科"}阅卷教师，正在批改一份学生答题卡的切块图片（已裁切，只含指定题号）。`,
    `本块题号与满分：${scoreBoard}。`,
    "请逐题判分，评分必须落在 0 到该题满分之间，且不要超出；看不清或无法判断时给 0 并说明原因。",
    "同时给出不超过 60 字的整体评语（指出主要失分点）。",
    '只输出 JSON，不要 markdown：{"scores":[{"questionNumber":"7","score":3,"reason":"..."}],"comment":"..."}',
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: imageUrl } },
            ],
          },
        ],
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new AiReviewError(`AI 服务返回 ${response.status}：${text.slice(0, 300)}`, 502, "AI_UPSTREAM_ERROR");
    }
    let payload: any = null;
    try { payload = JSON.parse(text); } catch {
      throw new AiReviewError(`AI 返回非 JSON：${text.slice(0, 200)}`, 502, "AI_BAD_RESPONSE");
    }
    const content = String(payload?.choices?.[0]?.message?.content ?? "").trim();
    if (!content) throw new AiReviewError("AI 未返回内容", 502, "AI_EMPTY_RESPONSE");

    const parsed = parseScores(content, questions);
    await recordRun(db, {
      userId,
      feature: "review_suggest",
      provider: config.name,
      model,
      success: true,
      durationMs: Date.now() - startedAt,
      tokensIn: Number(payload?.usage?.prompt_tokens ?? 0) || 0,
      tokensOut: Number(payload?.usage?.completion_tokens ?? 0) || 0,
      errorCode: null,
    });
    return {
      suggestions: parsed.suggestions,
      comment: parsed.comment,
      model,
      providerName: config.name,
      tokensIn: Number(payload?.usage?.prompt_tokens ?? 0) || 0,
      tokensOut: Number(payload?.usage?.completion_tokens ?? 0) || 0,
    };
  } catch (error: any) {
    const code = error instanceof AiReviewError ? error.code : error?.name === "AbortError" ? "AI_TIMEOUT" : "AI_CALL_FAILED";
    await recordRun(db, {
      userId, feature: "review_suggest", provider: config.name, model,
      success: false, durationMs: Date.now() - startedAt, tokensIn: 0, tokensOut: 0, errorCode: code,
    });
    if (error instanceof AiReviewError) throw error;
    if (error?.name === "AbortError") throw new AiReviewError("AI 判分超时，请稍后重试或换更快的模型", 504, "AI_TIMEOUT");
    throw new AiReviewError(`AI 调用失败：${error?.message ?? "未知错误"}`, 502, "AI_CALL_FAILED");
  } finally {
    clearTimeout(timer);
  }
}

/** 从模型文本里抠出 JSON（容忍 ```json 围栏与前后废话），并把分值夹到 [0, 满分]。 */
export function parseScores(
  content: string,
  questions: Array<{ questionNumber: string; maxScore: number }>
): { suggestions: AiReviewSuggestion[]; comment: string } {
  let text = content.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let data: any = null;
  try { data = JSON.parse(text); } catch { data = null; }

  const rawScores: any[] = Array.isArray(data?.scores) ? data.scores : [];
  const byNumber = new Map<string, any>();
  for (const item of rawScores) {
    const key = String(item?.questionNumber ?? item?.question ?? "").trim();
    if (key) byNumber.set(key, item);
  }
  const suggestions: AiReviewSuggestion[] = questions.map((q) => {
    const hit = byNumber.get(q.questionNumber);
    const raw = Number(hit?.score ?? 0);
    const score = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), q.maxScore) : 0;
    return {
      questionNumber: q.questionNumber,
      maxScore: q.maxScore,
      score: Math.round(score * 100) / 100,
      reason: String(hit?.reason ?? "").slice(0, 200),
    };
  });
  const comment = String(data?.comment ?? "").slice(0, 300);
  return { suggestions, comment };
}

async function recordRun(
  db: DbAdapter,
  row: {
    userId: number; feature: string; provider: string; model: string; success: boolean;
    durationMs: number; tokensIn: number; tokensOut: number; errorCode: string | null;
  }
) {
  try {
    await db.run(
      `INSERT INTO ai_analysis_runs (user_id, feature, model, stage, success, latency_ms, tokens_in, tokens_out, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      row.userId, row.feature, row.model, row.provider, row.success ? 1 : 0,
      row.durationMs, row.tokensIn, row.tokensOut, row.errorCode
    );
  } catch { /* 观测失败不影响业务 */ }
}
