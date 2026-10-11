import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * 内容分块：卡片表面 + 小标题（可带计数与右侧操作）。
 * title 传 null 时只渲染表面容器。
 */
export function Section({
  title,
  count,
  actions,
  children,
  className,
  'aria-label': ariaLabel,
}: {
  title?: ReactNode
  count?: number | null
  actions?: ReactNode
  children: ReactNode
  className?: string
  'aria-label'?: string
}) {
  return (
    <section aria-label={ariaLabel} className={cn('mb-3.5 rounded-xl border border-white/[0.04] bg-card p-4', className)}>
      {title !== undefined && title !== null ? (
        <div className="mb-2.5 flex items-center gap-2">
          <h2 className="text-[11px] font-medium tracking-[0.04em] text-tertiary-foreground">{title}</h2>
          {count !== undefined && count !== null ? (
            <span className="flex h-4 min-w-4 items-center justify-center rounded-lg bg-white/[0.07] px-1.5 text-[10.5px] tabular-nums text-muted-foreground">
              {count}
            </span>
          ) : null}
          {actions ? <span className="ml-auto flex items-center gap-2">{actions}</span> : null}
        </div>
      ) : null}
      {children}
    </section>
  )
}
