import { ApiError } from "../api";

/** 调接口；后端返回 409「需要确认」时弹窗说明原因，确认后带 confirm=true 重试。取消返回 undefined。 */
export async function withConfirm<T>(call: (confirm: boolean) => Promise<T>): Promise<T | undefined> {
  try {
    return await call(false);
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.message.startsWith("需要确认")) {
      if (confirm(`⚠️ ${e.message}\n\n请确认电机和负载处于安全状态、急停可用。确定执行？`)) return await call(true);
      return undefined;
    }
    throw e;
  }
}
