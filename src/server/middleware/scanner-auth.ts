/**
 * 扫描端双鉴权：X-Api-Key（Electron 扫描客户端）或 JWT + GRADE_WRITE。
 * 与 scanner-upload 路由一致，供主 /api/scanner 路由在强制鉴权模式下使用。
 */
import type { Request, Response, NextFunction } from "express";
import { apiKeyAuth } from "./api-key";
import { authMiddleware } from "./auth";
import { PERMISSIONS, userHasPermission } from "../auth/permissions";

/** 扫描上传员或扫描原卷管理员均可鉴权；后续考试/页级范围校验仍会执行。 */
function scanReadOrUpload(req: Request, res: Response, next: NextFunction): void {
  if (userHasPermission(req.user, PERMISSIONS.SCAN_UPLOAD) || userHasPermission(req.user, PERMISSIONS.SCAN_MANAGE)) {
    next(); return;
  }
  res.status(403).json({ message: "权限不足：需要扫描上传或扫描原卷管理权限" });
}

/** API Key 优先；无 Key 时走 JWT + 扫描上传/原卷管理权限 */
export async function dualAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const apiKey = req.headers["x-api-key"] as string | undefined;
  if (apiKey) {
    const keyMw = apiKeyAuth({ scope: "scanner" });
    await keyMw(req, res, next);
    return;
  }
  await authMiddleware(req, res, (err?: unknown) => {
    if (err) {
      next(err as Error);
      return;
    }
    if (res.headersSent) return;
    scanReadOrUpload(req, res, next);
  });
}

/**
 * 扫描路由网关：未强制鉴权时放行；强制时 API Key 或 JWT+写权限。
 */
export function makeScannerAuth(enforceAuth: boolean) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!enforceAuth) {
      next();
      return;
    }
    const apiKey = req.headers["x-api-key"] as string | undefined;
    if (apiKey) {
      const keyMw = apiKeyAuth({ scope: "scanner" });
      await keyMw(req, res, next);
      return;
    }
    await authMiddleware(req, res, (err?: unknown) => {
      if (err) {
        next(err as Error);
        return;
      }
      if (res.headersSent) return;
      scanReadOrUpload(req, res, next);
    });
  };
}

