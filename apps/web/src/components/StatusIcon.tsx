import { motion } from 'motion/react'
import type { IssueStatus } from '@/api/types'
import { cn } from '@/lib/utils'

const colors: Record<string, string> = {
  queued: 'text-status-queued',
  blocked: 'text-[#f59e0b]',
  starting: 'text-[#3b82f6]',
  running: 'text-[#3b82f6]',
  needs_input: 'text-status-needs-input',
  awaiting_review: 'text-status-review',
  accepted: 'text-status-accepted',
  failed: 'text-status-failed',
  cancelled: 'text-status-queued',
  recovery_required: 'text-status-failed',
}

export function StatusIcon({ status, className }: { status: IssueStatus | string; className?: string }) {
  const c = cn('size-3.5 shrink-0', colors[status] ?? 'text-status-queued', className)
  switch (status) {
    case 'blocked':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.4 2" />
          <path d="M5.4 5.4 H6.2 V8.6 H5.4 Z M7.8 5.4 H8.6 V8.6 H7.8 Z" fill="currentColor" />
        </svg>
      )
    case 'cancelled':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5 5 L9 9 M9 5 L5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      )
    case 'queued':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.4 2" />
        </svg>
      )
    case 'starting':
    case 'running':
      return (
        <span className={cn('relative inline-flex', c)}>
          <svg viewBox="0 0 14 14" className="absolute inset-0" fill="none" aria-hidden>
            <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5" />
          </svg>
          <motion.svg
            viewBox="0 0 14 14"
            className="absolute inset-0"
            fill="none"
            aria-hidden
            animate={{ rotate: 360 }}
            transition={{ duration: 1.6, ease: 'linear', repeat: Infinity }}
            style={{ originX: '50%', originY: '50%' }}
          >
            <path
              d="M7 1.5 A5.5 5.5 0 0 1 12.5 7"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </motion.svg>
          <svg viewBox="0 0 14 14" fill="none" aria-hidden>
            <path d="M7 7 L7 1.5 A5.5 5.5 0 0 1 12.5 7 Z" fill="currentColor" fillOpacity="0.45" />
          </svg>
        </span>
      )
    case 'needs_input':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="7" cy="7" r="1.6" fill="currentColor" />
        </svg>
      )
    case 'awaiting_review':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M1.5 7 A5.5 5.5 0 0 0 12.5 7 Z" fill="currentColor" fillOpacity="0.6" />
        </svg>
      )
    case 'accepted':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path
            d="M4.2 7.2 L6.1 9.1 L9.8 5.1"
            stroke="#0b0c0e"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'failed':
    case 'recovery_required':
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path
            d="M4.6 4.6 L9.4 9.4 M9.4 4.6 L4.6 9.4"
            stroke="#0b0c0e"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 14 14" className={c} fill="none" aria-hidden>
          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.4 2" />
        </svg>
      )
  }
}
