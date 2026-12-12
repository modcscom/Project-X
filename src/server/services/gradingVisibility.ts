import type { DbAdapter } from "../db";

/**
 * 阅卷匿名开关（v88）
 *
 * 网阅默认匿名：阅卷教师只看到「匿名试卷」，不显示学生姓名与考号，
 * 避免印象分；只有管理员在「全局设置 → 阅卷显示学生信息」显式打开后才放开。
 * 开关在服务端生效，前端拿不到姓名，改动 devtools 也看不出来。
 */
export const GRADING_REVEAL_STUDENT_KEY = "grading_reveal_student";

export async function isGradingRevealStudentEnabled(db: DbAdapter): Promise<boolean> {
  try {
    const row = await db.get(
      "SELECT value FROM system_settings WHERE `key` = ?",
      GRADING_REVEAL_STUDENT_KEY
    ) as { value?: string | null } | undefined;
    return String(row?.value ?? "0") === "1";
  } catch {
    // 读不到设置时按「匿名」处理：宁可少显示，不要误泄露
    return false;
  }
}
