import { getMysqlDb } from "../db";

/**
 * 三级账号权限模型
 * ----------------------------------------------------------------
 * 权限以 "域:动作" 命名（如 card:write），统一在此集中定义，
 * 供中间件 requirePermission() 与角色初始化共同引用，避免散落的字符串字面量。
 *
 * 通配符规则：
 *   - "*"          ：超级权限（管理员），匹配任何权限
 *   - "card:*"     ：域级通配，匹配该域下所有动作
 */

export const PERMISSIONS = {
  // 答题卡
  CARD_READ: "card:read",
  CARD_WRITE: "card:write",
  // 考试
  EXAM_READ: "exam:read",
  EXAM_WRITE: "exam:write",
  // 成绩（只读）
  GRADE_READ: "grade:read",
  // 成绩人工改写（补录、改分、删分、仲裁落分）—— 与阅卷打分严格分离
  GRADE_WRITE: "grade:write",
  SCORE_EDIT: "score:edit",
  // 扫描端上传（v81）：负责扫描录入的账号需要，不涉及改卡
  SCAN_UPLOAD: "scan:upload",
  // 扫描原卷与异常卷管理（v83）：管理员或单独授权，普通阅卷教师默认不可见
  SCAN_MANAGE: "scan:manage",
  // 网上阅卷（v81）
  REVIEW_READ: "review:read",
  REVIEW_GRADE: "review:grade",
  REVIEW_ASSIGN: "review:assign",
  REVIEW_RECHECK: "review:recheck",
  // 学生查看自己的成绩
  SCORE_READ: "score:read",
  // 用户管理（仅管理员）
  USER_MANAGE: "user:manage",
  // 班级 / 年级管理（仅管理员）
  CLASS_MANAGE: "class:manage",
  // 系统维护（数据清理、归档等，仅管理员）
  SYSTEM_MANAGE: "system:manage"
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ROLE_IDS = {
  ADMIN: 1,
  TEACHER: 2,
  STUDENT: 3
} as const;

export const ROLE_NAMES = {
  ADMIN: "admin",
  TEACHER: "teacher",
  STUDENT: "student"
} as const;

/** 教师细分角色 */
export const TEACHER_ROLES = {
  SUBJECT_TEACHER: "subject_teacher",
  HEAD_TEACHER: "head_teacher",
  GRADE_LEADER: "grade_leader"
} as const;

export type TeacherRole = (typeof TEACHER_ROLES)[keyof typeof TEACHER_ROLES];

export const TEACHER_ROLE_LABELS: Record<string, string> = {
  [TEACHER_ROLES.SUBJECT_TEACHER]: "学科老师",
  [TEACHER_ROLES.HEAD_TEACHER]: "班主任",
  [TEACHER_ROLES.GRADE_LEADER]: "学年主任"
};

/**
 * 角色 → 默认权限映射（v81 权限重构）。
 *
 * 设计原则（对齐成熟网上阅卷系统）：
 * - 阅卷教师只做阅卷：可以读答题卡/考试/成绩，可以领卷打分、回评；
 *   但**不能**改答题卡（card:write）、不能改考试（exam:write）、不能人工改分（score:edit）。
 * - 答题卡设计、考试管理、成绩人工修改属于「管理岗」，由管理员或单独授权的人承担，
 *   授权走 users.permissions_extra（管理员在账号管理里给个别教师加权限）。
 */
export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[]> = {
  admin: ["*"],
  teacher: [
    PERMISSIONS.CARD_READ,
    PERMISSIONS.EXAM_READ,
    PERMISSIONS.GRADE_READ,
    PERMISSIONS.SCAN_UPLOAD,
    PERMISSIONS.REVIEW_READ,
    PERMISSIONS.REVIEW_GRADE,
    PERMISSIONS.REVIEW_RECHECK
  ],
  student: [PERMISSIONS.SCORE_READ]
};

/** 解析 accounts 上的按人追加权限（JSON 数组字符串）；坏数据一律当空。 */
export function parsePermissionsExtra(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** 角色权限缓存（进程内，启动时从 DB 加载，之后纯内存读取） */
let permissionCache: Map<number, Set<string>> | null = null;

/**
 * 启动时初始化权限缓存（异步，从 DB 加载）。
 * 必须在服务器开始接受请求前调用。
 */
export async function initPermissionCache(): Promise<void> {
  const db = getMysqlDb();
  const rows = await db.all("SELECT id, name, permissions FROM roles") as Array<{
    id: number;
    name: string;
    permissions: string | null;
  }>;

  const map = new Map<number, Set<string>>();
  for (const row of rows) {
    let perms: string[] = [];
    if (row.permissions) {
      try {
        const parsed = JSON.parse(row.permissions);
        if (Array.isArray(parsed)) perms = parsed.map(String);
      } catch {
        perms = [];
      }
    }
    if (perms.length === 0 && DEFAULT_ROLE_PERMISSIONS[row.name]) {
      perms = DEFAULT_ROLE_PERMISSIONS[row.name];
    }
    map.set(row.id, new Set(perms));
  }
  permissionCache = map;
  console.log("[Perms] Cache loaded:", rows.length, "roles");
}

/**
 * 加载角色权限缓存（同步，进程内内存读取）。
 * 调用前须确保 initPermissionCache() 已执行。
 */
export function loadRolePermissions(forceReload = false): Map<number, Set<string>> {
  if (!permissionCache || forceReload) {
    // Fallback: use defaults if cache not yet loaded
    const map = new Map<number, Set<string>>();
    map.set(1, new Set(["*"]));
    map.set(2, new Set(DEFAULT_ROLE_PERMISSIONS.teacher));
    map.set(3, new Set(DEFAULT_ROLE_PERMISSIONS.student));
    return map;
  }
  return permissionCache;
}

/** 角色变更后调用，清空缓存。 */
export function invalidatePermissionCache(): void {
  permissionCache = null;
}

/** 判断一组持有权限是否满足某个所需权限（支持 "*" 与 "域:*" 通配）。 */
export function permissionSetGrants(held: Set<string>, required: string): boolean {
  if (held.has("*")) return true;
  if (held.has(required)) return true;
  const domain = required.split(":")[0];
  if (held.has(`${domain}:*`)) return true;
  return false;
}

/** 根据角色 ID 判断是否拥有某权限。 */
export function roleHasPermission(roleId: number, required: Permission | string): boolean {
  const cache = loadRolePermissions();
  const held = cache.get(roleId);
  if (!held) return false;
  return permissionSetGrants(held, required);
}

/** 返回某角色的全部权限（用于 /api/auth/me 回传前端做 UI 控制）。 */
export function permissionsForRole(roleId: number): string[] {
  const cache = loadRolePermissions();
  return Array.from(cache.get(roleId) ?? []);
}

/**
 * 账号的实际权限 = 角色默认权限 ∪ 按人追加权限（users.permissions_extra）。
 * 管理员（"*"）不受追加项影响，仍然是全权。
 */
export function permissionsForUser(user: { role_id: number; permissions_extra?: unknown }): string[] {
  const base = permissionsForRole(Number(user.role_id));
  const extra = parsePermissionsExtra(user.permissions_extra);
  if (extra.length === 0) return base;
  return Array.from(new Set([...base, ...extra]));
}

/** 按账号（角色 + 按人追加）判断权限，写入门禁统一走这里。 */
export function userHasPermission(
  user: { role_id: number; permissions_extra?: unknown } | null | undefined,
  required: Permission | string
): boolean {
  if (!user) return false;
  return permissionSetGrants(new Set(permissionsForUser(user)), required);
}

