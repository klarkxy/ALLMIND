import { useState, type ReactNode } from 'react'
import { ApiError } from '@/api/client'
import { cn } from '@/lib/utils'

export function LoadingBlock({ label = '正在加载…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2.5 py-10 text-[12.5px] text-tertiary-foreground" role="status">
      <span className="size-3.5 animate-spin rounded-full border-2 border-white/[0.12] border-t-[#7b8ce0]" aria-hidden="true" />
      {label}
    </div>
  )
}

export function EmptyState({
  title,
  hint,
  action,
}: {
  title: string
  hint?: string
  action?: ReactNode
}) {
  return (
    <div className="px-6 py-12 text-center">
      <div className="text-[14px] font-semibold text-secondary-foreground">{title}</div>
      {hint ? <div className="mx-auto mb-3.5 mt-1.5 max-w-[420px] text-[12.5px] leading-relaxed text-tertiary-foreground">{hint}</div> : null}
      {action}
    </div>
  )
}

export function describeError(error: unknown): { message: string; code: string | null } {
  if (error instanceof ApiError) return { message: error.message, code: error.code }
  if (error instanceof Error) return { message: error.message, code: null }
  return { message: '发生未知错误。', code: null }
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { message, code } = describeError(error)
  return (
    <div className="mb-2.5 wrap-anywhere rounded-lg border border-[#eb5757]/25 bg-[#eb5757]/10 px-3 py-2 text-[12.5px] leading-relaxed text-[#f0a3a3]" role="alert">
      {message}
      {code ? <span className="ml-2 font-mono text-[10.5px] opacity-70">{code}</span> : null}
      {onRetry ? (
        <button type="button" className="ml-2.5 rounded-md border border-white/[0.1] px-2 py-0.5 text-[11px] text-secondary-foreground transition-colors hover:bg-white/[0.07]" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  )
}

export function StatusPill({ label, color, strong = false }: { label: string; color: string; strong?: boolean }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px]', strong ? 'bg-white/[0.1] text-secondary-foreground' : 'bg-white/[0.06] text-muted-foreground')}>
      <span className="dot" style={{ background: color }} aria-hidden="true" />
      {label}
    </span>
  )
}

export function Dot({ color }: { color: string }) {
  return <span className="dot" style={{ background: color }} aria-hidden="true" />
}

export function IdTag({ value, title }: { value: string; title?: string }) {
  const short = value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
  return (
    <span className="rounded-[5px] bg-white/[0.05] px-1.5 py-px font-mono text-[11px] text-muted-foreground" title={title ?? value}>
      {short}
    </span>
  )
}

/** 折叠展示服务端原始数据（事件负载、未枚举字段）。 */
export function JsonDetails({ data, summary = '查看原始数据' }: { data: unknown; summary?: string }) {
  const [open, setOpen] = useState(false)
  let text: string
  try {
    text = JSON.stringify(data, null, 2) ?? 'null'
  } catch {
    text = String(data)
  }
  return (
    <div>
      <button type="button" className="rounded-md px-1.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? '收起' : summary}
      </button>
      {open ? (
        <pre className="mt-1.5 max-h-[260px] overflow-auto rounded-lg bg-tray p-2.5 font-mono text-[11px] text-muted-foreground">{text}</pre>
      ) : null}
    </div>
  )
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  error?: string
  children: ReactNode
}) {
  return (
    <div className="mb-3">
      <label className="mb-1.5 block text-[12px] font-medium text-muted-foreground" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && !error ? <div className="mt-1 text-[11px] leading-normal text-tertiary-foreground">{hint}</div> : null}
      {error ? (
        <div className="mt-1 text-[12px] text-[#eb5757]" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}

/** 品牌标记：纺锤上被丈量的线。 */
export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#243140" />
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.25" fill="none" stroke="#8EB4D4" />
      <path
        d="M9 22.5c4.5-1 8-3.2 10-6.5 1.4-2.3 2.4-4.8 4-6.5"
        fill="none"
        stroke="#E7F2FA"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="9" cy="22.5" r="2.6" fill="#E7F2FA" />
      <path
        d="M13.2 20.9l1.6 1.4M17.2 17.6l1.6 1.4M20.6 13.4l1.6 1.4"
        stroke="#8EB4D4"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}
