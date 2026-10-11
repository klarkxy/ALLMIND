import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 页面标题区：标题 + 说明 + 右侧操作。 */
export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('mb-4 flex items-start justify-between gap-4', className)}>
      <div className="min-w-0">
        <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-foreground">{title}</h1>
        {description ? <p className="mt-1 text-[12.5px] text-tertiary-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  )
}
