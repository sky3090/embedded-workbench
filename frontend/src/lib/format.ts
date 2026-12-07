import type { Priority, ProjectStatus, ReqKind, ReqStatus } from "../api";

export const REQ_STATUS: Record<ReqStatus, { label: string; dot: string; chip: string; hint: string }> = {
  pending: { label: "待处理", dot: "bg-stone-400", chip: "bg-stone-100 text-stone-600", hint: "等待派给实现 agent" },
  implementing: { label: "实现中", dot: "bg-sky-500", chip: "bg-sky-50 text-sky-700", hint: "agent 正在改代码并编译" },
  review: { label: "待审核", dot: "bg-amber-500", chip: "bg-amber-50 text-amber-700", hint: "等你看 diff，批准后上板" },
  testing: { label: "测试中", dot: "bg-violet-500", chip: "bg-violet-50 text-violet-700", hint: "agent 正在上板测试" },
  ready: { label: "待发布", dot: "bg-teal-500", chip: "bg-teal-50 text-teal-700", hint: "等你看测试报告后发布" },
  released: { label: "已发布", dot: "bg-emerald-500", chip: "bg-emerald-50 text-emerald-700", hint: "已合并并发布" },
  failed: { label: "失败", dot: "bg-red-500", chip: "bg-red-50 text-red-700", hint: "agent 搞不定，需要你处理" },
  closed: { label: "已关闭", dot: "bg-stone-300", chip: "bg-stone-100 text-stone-400", hint: "不做了" },
};

/** 看板列顺序（已关闭不单独成列） */
export const BOARD_COLUMNS: ReqStatus[] = ["pending", "implementing", "review", "testing", "ready", "released", "failed"];

export const REQ_KIND: Record<ReqKind, { label: string; chip: string }> = {
  feature: { label: "需求", chip: "bg-sky-50 text-sky-700" },
  bug: { label: "缺陷", chip: "bg-red-50 text-red-700" },
};

export const PRIORITY_CHIP: Record<Priority, string> = {
  P0: "bg-red-600 text-white",
  P1: "bg-accent text-white",
  P2: "bg-stone-200 text-stone-700",
  P3: "bg-stone-100 text-stone-500",
};

export const PROJECT_STATUS: Record<ProjectStatus, { label: string; dot: string }> = {
  active: { label: "进行中", dot: "bg-emerald-400" },
  paused: { label: "暂停", dot: "bg-amber-400" },
  archived: { label: "已归档", dot: "bg-stone-400" },
};

export function greeting(d = new Date()): string {
  const h = d.getHours();
  if (h < 5) return "夜深了";
  if (h < 11) return "上午好";
  if (h < 13) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

export function relTime(iso: string): string {
  const t = new Date(iso).getTime();
  const diff = (Date.now() - t) / 1000;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

export function fmtSize(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
