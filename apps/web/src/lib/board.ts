import type { IssueStatus } from '@/api/types'

export const BOARD_COLUMNS = [
  {
    id: 'start',
    label: '待开始',
    dot: '#6e7177',
    empty: '暂无待开始的任务',
    hint: '排队，或还在等依赖写入项目',
    statuses: ['queued', 'blocked'] as const,
  },
  {
    id: 'run',
    label: '进行中',
    dot: '#3b82f6',
    empty: '暂无正在运行的任务',
    hint: '正在启动或执行',
    statuses: ['starting', 'running'] as const,
  },
  {
    id: 'attention',
    label: '需要你',
    dot: '#f59e0b',
    empty: '没有需要你处理的事项',
    hint: '要回答、待验收、已失败或待恢复',
    statuses: ['needs_input', 'awaiting_review', 'failed', 'recovery_required'] as const,
  },
  {
    id: 'done',
    label: '已完成',
    dot: '#22c55e',
    empty: '暂无已完成的任务',
    hint: '已验收。写入项目是另一步',
    statuses: ['accepted', 'cancelled'] as const,
  },
] as const

export type BoardColumnId = (typeof BOARD_COLUMNS)[number]['id']

const COLUMN_BY_STATUS = new Map<string, BoardColumnId>(
  BOARD_COLUMNS.flatMap((column) => column.statuses.map((status) => [status, column.id] as const)),
)

export function columnForStatus(status: IssueStatus | string): BoardColumnId {
  return COLUMN_BY_STATUS.get(status) ?? 'attention'
}
