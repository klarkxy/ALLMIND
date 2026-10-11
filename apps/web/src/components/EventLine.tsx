import { JsonDetails } from '@/components/ui'
import { summarizeEvent } from '@/lib/events'
import { formatClock, formatDateTime } from '@/lib/time'

export function EventLine({
  event,
}: {
  event: { sequence: number; type: string; data: unknown; createdAt: string }
}) {
  return (
    <div className="flex gap-2.5 py-1.5">
      <span className="w-14 shrink-0 pt-px font-mono text-[11px] text-tertiary-foreground" title={formatDateTime(event.createdAt)}>
        {formatClock(event.createdAt)}
      </span>
      <div className="min-w-0">
        <div className="text-[12.5px] leading-relaxed text-secondary-foreground">{summarizeEvent(event.type, event.data)}</div>
        <JsonDetails data={{ type: event.type, data: event.data }} summary="原始记录" />
      </div>
    </div>
  )
}
