/**
 * AI 预评路由（v90）
 *   POST /api/review-ai/suggest  { examId, cropId, providerId?, model? }
 *   GET  /api/review-ai/status   是否已配置可用服务商（阅卷端点按钮前探测）
 *
 * 权限：阅卷者（REVIEW_READ）。只出建议、不落分，采纳与否由教师在评分栏决定。
 */
import { Router } from "express";
import { authMiddleware, requirePermission } from "../middleware/auth";
import { PERMISSIONS } from "../auth/permissions";
import { getMysqlDb } from "../db";
import { AiReviewError, resolveAiReviewConfig, runAiReview } from "../services/AiReviewService";

const router = Router();
router.use(authMiddleware);

router.get("/status", requirePermission(PERMISSIONS.REVIEW_READ), async (req, res) => {
  try {
    const config = await resolveAiReviewConfig(getMysqlDb(), req.user!.id, null);
    res.json({ ok: true, data: { available: true, provider: config.name, model: config.model } });
  } catch (error: any) {
    const code = error instanceof AiReviewError ? error.code : "AI_NOT_CONFIGURED";
    res.json({ ok: true, data: { available: false, reason: error?.message ?? "AI 服务未配置", code } });
  }
});

router.post("/suggest", requirePermission(PERMISSIONS.REVIEW_READ), async (req, res) => {
  const examId = Number(req.body?.examId);
  const cropId = typeof req.body?.cropId === "string" ? req.body.cropId.trim() : "";
  if (!Number.isFinite(examId) || examId <= 0 || !cropId) {
    return res.status(400).json({ ok: false, error: "缺少 examId 或 cropId" });
  }
  const providerId = req.body?.providerId ? Number(req.body.providerId) : null;
  const model = typeof req.body?.model === "string" ? req.body.model : null;
  try {
    const result = await runAiReview(getMysqlDb(), req.user!.id, { examId, cropId, providerId, model });
    res.json({ ok: true, data: result });
  } catch (error: any) {
    const status = error instanceof AiReviewError ? error.status : 500;
    res.status(status).json({
      ok: false,
      error: error?.message ?? "AI 预评失败",
      code: error instanceof AiReviewError ? error.code : "AI_REVIEW_FAILED",
    });
  }
});

export default router;
