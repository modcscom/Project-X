import type { Request, Response, NextFunction } from "express";
import { getMysqlDb } from "../db";

/**
 * 统一操作日志（v84）。
 *
 * 只记录**写操作**：GET/HEAD/OPTIONS 不进日志，否则一次页面刷新就能灌满整张表。
 * 记录点放在响应 `finish` 之后，因此能带上真实状态码；失败的越权尝试（403）同样留痕，
 * 这正是审计最需要看的部分。
 *
 * 不记录请求体全文：登录接口的 body 里有明文密码，其它接口也可能有敏感信息。
 * 只从白名单字段里摘少量上下文（标题、姓名、原因），并截断长度。
 */

/** 路径 → [名词, 目标类型]。前缀匹配，最长优先。名词不带「管理」后缀，动作由动词拼出。 */
const ACTIONS: Array<[string, string, string]> = [
  ["/api/auth/login", "登录", "会话"],
  ["/api/auth/logout", "退出登录", "会话"],
  ["/api/auth/password", "密码", "账号"],
  ["/api/users", "账号", "账号"],
  ["/api/classes", "班级", "班级"],
  ["/api/teachers", "教师", "教师"],
  ["/api/cards", "答题卡", "答题卡"],
  ["/api/exams", "考试", "考试"],
  ["/api/answer-block-crops", "题块", "题块"],
  ["/api/review-assign", "阅卷分配", "阅卷"],
  ["/api/review-session", "阅卷会话", "阅卷"],
  ["/api/review-arbitration", "仲裁", "阅卷"],
  ["/api/review-pool", "阅卷任务", "阅卷"],
  ["/api/review", "阅卷", "阅卷"],
  ["/api/scanner", "扫描", "扫描"],
  ["/api/score-editing", "人工改分", "成绩"],
  ["/api/scores", "成绩", "成绩"],
  ["/api/export", "数据", "数据"],
  ["/api/admin", "系统设置", "系统"],
  ["/api/system-settings", "系统设置", "系统"],
  ["/api/ai", "AI 配置", "系统"],
  ["/api/feedback", "反馈", "系统"]
];

const VERB: Record<string, string> = { POST: "提交", PUT: "修改", PATCH: "修改", DELETE: "删除" };

/** 高频且无审计价值的端点：扫描端逐页/逐块上传，一次扫描几十条，会淹没真正的操作。 */
const SKIP_PREFIXES = ["/api/scanner/upload/sessions/", "/api/scanner/sync", "/api/db", "/api/app"];

function resolveAction(method: string, path: string): { action: string; targetType: string } {
  let match: [string, string, string] | undefined;
  for (const entry of ACTIONS) {
    if (path === entry[0] || path.startsWith(entry[0] + "/") || path.startsWith(entry[0] + "?")) {
      if (!match || entry[0].length > match[0].length) match = entry;
    }
  }
  const targetType = match?.[2] ?? "其它";
  const noun = match?.[1] ?? path.split("/")[2] ?? "接口";
  if (noun === "登录" || noun === "退出登录") return { action: noun, targetType };
  if (noun === "密码") return { action: "修改密码", targetType };
  return { action: `${VERB[method] ?? method}${noun}`, targetType };
}

/** 目标对象 ID 取路径里第一段纯数字，够用于「改了哪张卡/哪场考试」。 */
function targetIdOf(path: string): string | null {
  const segment = path.split("/").find((part) => /^\d+$/.test(part));
  return segment ?? null;
}

/** 白名单字段：只留能说明「改了什么」的少量文本，绝不落密码/令牌。 */
function detailOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["title", "name", "identifier", "reason", "note", "action", "status", "isTemplate", "issueType"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) parts.push(`${key}=${value.trim().slice(0, 60)}`);
    else if (typeof value === "boolean" || typeof value === "number") parts.push(`${key}=${value}`);
  }
  if (Array.isArray(record.studentIds)) parts.push(`studentIds=${record.studentIds.length}人`);
  if (Array.isArray(record.permissions_extra)) parts.push(`额外权限=${record.permissions_extra.length}项`);
  return parts.length ? parts.slice(0, 6).join("; ").slice(0, 400) : null;
}

/** 登录请求完成时还没有 req.user：用请求体里的账号标识作为操作人，避免整段登录记录都是「未登录」。 */
function loginNameFrom(detail: string | null): string | null {
  const matched = detail?.match(/identifier=([^;]+)/);
  return matched ? matched[1].trim().slice(0, 60) : null;
}

function clientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = (raw ?? "").split(",")[0].trim();
  return (first || req.socket.remoteAddress || "").slice(0, 60);
}

let writesSincePrune = 0;

/** 保留最近 90 天，按 1/100 概率顺带清理一次，避免日志表无限增长（两种数据库都支持的写法）。 */
async function maybePrune(): Promise<void> {
  if (++writesSincePrune % 100 !== 0) return;
  try {
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
    await getMysqlDb().run("DELETE FROM operation_logs WHERE created_at < ?", cutoff);
  } catch { /* 清理失败不影响业务请求 */ }
}

export function operationLog(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") { next(); return; }
  // 中间件挂在 /api 上，req.path 相对挂载点（得到 /auth/login）；
  // 拼回 baseUrl 才是审计里可检索的完整接口路径。
  const fullPath = `${req.baseUrl || ""}${req.path}`;
  if (SKIP_PREFIXES.some((prefix) => fullPath.startsWith(prefix))) { next(); return; }

  const path = fullPath.slice(0, 255);
  const { action, targetType } = resolveAction(method, path);
  const detail = detailOf(req.body);
  const ip = clientIp(req);
  const startedAt = Date.now();

  res.on("finish", () => {
    const user = req.user as { id?: number; name?: string; role_name?: string } | undefined;
    const isLogin = path === "/api/auth/login";
    const actorName = user?.name ?? (isLogin ? loginNameFrom(detail) ?? "未登录" : "未登录");
    void (async () => {
      try {
        await getMysqlDb().run(
          `INSERT INTO operation_logs (actor_id, actor_name, actor_role, method, path, action, target_type, target_id, status, ip, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          user?.id ?? null, actorName, user?.role_name ?? (isLogin ? "anonymous" : null),
          method, path, action, targetType, targetIdOf(path), res.statusCode, ip,
          detail ? `${detail}${Date.now() - startedAt > 2000 ? `（${Date.now() - startedAt}ms）` : ""}` : detail,
        );
        await maybePrune();
      } catch (error) {
        console.error("[oplog] 写入失败:", error instanceof Error ? error.message : error);
      }
    })();
  });
  next();
}

export interface OperationLogFilters {
  actor?: string;
  from?: string;
  to?: string;
  keyword?: string;
  targetType?: string;
  limit?: number;
  offset?: number;
}

export async function listOperationLogs(filters: OperationLogFilters) {
  const db = getMysqlDb();
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.actor?.trim()) {
    const actor = filters.actor.trim();
    if (/^\d+$/.test(actor)) { where.push("actor_id = ?"); params.push(Number(actor)); }
    else { where.push("actor_name LIKE ?"); params.push(`%${actor}%`); }
  }
  if (filters.targetType?.trim()) { where.push("target_type = ?"); params.push(filters.targetType.trim()); }
  if (filters.keyword?.trim()) {
    where.push("(path LIKE ? OR action LIKE ? OR detail LIKE ?)");
    const like = `%${filters.keyword.trim()}%`;
    params.push(like, like, like);
  }
  if (filters.from?.trim()) { where.push("created_at >= ?"); params.push(filters.from.trim()); }
  if (filters.to?.trim()) { where.push("created_at <= ?"); params.push(`${filters.to.trim()} 23:59:59`); }
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);
  const total = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM operation_logs${clause}`, ...params);
  const rows = await db.all(
    `SELECT id, actor_id, actor_name, actor_role, method, path, action, target_type, target_id, status, ip, detail, created_at
     FROM operation_logs${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...params, limit, offset,
  );
  const types = await db.all<{ target_type: string }>(
    "SELECT DISTINCT target_type FROM operation_logs WHERE target_type IS NOT NULL ORDER BY target_type",
  );
  return { rows, total: total?.c ?? 0, limit, offset, targetTypes: types.map((row) => row.target_type) };
}
