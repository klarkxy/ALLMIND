import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** 任务编号短形式：卡片/详情用 8 位，feed 用小屏 6 位。 */
export function shortIssueId(id: string, len = 8): string {
  return `#${id.slice(0, len)}`
}
