import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  Activity,
  AlertTriangle,
  BadgeCheck,
  Ban,
  CheckCircle2,
  CircleHelp,
  Info,
  Link2,
  Link2Off,
  PanelLeftClose,
  Play,
  Plus,
  RotateCcw,
  Undo2,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { storageApi } from '@/api/client'
import { useEventStream } from '@/api/hooks'
import type { DispatchDecision, DispatchReason, IssueEvent, StorageStatus } from '@/api/types'
import { summarizeEvent } from '@/lib/events'
import { formatClock } from '@/lib/time'
import { useSchedulerSnapshot } from '@/lib/useScheduler'
import { cn, shortIssueId } from '@/lib/utils'
import { AnimatedNumber } from './AnimatedNumber'

function shortId(id: string): string {
  return shortIssueId(id, 6)
}

const TYPE_ICON: Record<string, { icon: LucideIcon; cls: string }> = {
  'issue.created': { icon: Plus, cls: 'text-muted-foreground' },
  'issue.claimed': { icon: Zap, cls: 'text-[#8f8cf7]' },
  'issue.started': { icon: Play, cls: 'text-[#3b82f6]' },
  'run.started': { icon: Play, cls: 'text-[#3b82f6]' },
  'run.completed': { icon: CheckCircle2, cls: 'text-status-accepted' },
  'issue.awaiting_review': { icon: BadgeCheck, cls: 'text-status-review' },
  'run.failed': { icon: AlertTriangle, cls: 'text-status-failed' },
  'issue.failed': { icon: AlertTriangle, cls: 'text-status-failed' },
  'question.asked': { icon: CircleHelp, cls: 'text-status-needs-input' },
  'issue.accepted': { icon: BadgeCheck, cls: 'text-status-accepted' },
  'issue.reworked': { icon: Undo2, cls: 'text-[#f59e0b]' },
  'issue.retried': { icon: RotateCcw, cls: 'text-[#3b82f6]' },
  'issue.cancelled': { icon: Ban, cls: 'text-muted-foreground' },
  'run.cancelled': { icon: Ban, cls: 'text-muted-foreground' },
  'issue.blocked': { icon: Link2, cls: 'text-[#f59e0b]' },
  'issue.unblocked': { icon: Link2Off, cls: 'text-status-accepted' },
  'issue.recovery_required': { icon: AlertTriangle, cls: 'text-status-failed' },
}

function iconFor(type: string): { icon: LucideIcon; cls: string } {
  const direct = TYPE_ICON[type]
  if (direct) return direct
  if (type.startsWith('application.')) return { icon: BadgeCheck, cls: 'text-status-review' }
  if (type.startsWith('project.')) return { icon: Info, cls: 'text-muted-foreground' }
  if (type.startsWith('question.')) return { icon: CircleHelp, cls: 'text-status-needs-input' }
  return { icon: Activity, cls: 'text-muted-foreground' }
}

function IssueChip({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      title={id}
      onClick={(event) => {
        event.stopPropagation()
        onOpen(id)
      }}
      className="mx-0.5 inline-block rounded bg-white/[0.07] px-1 align-baseline font-mono text-[10px] leading-[15px] text-secondary-foreground transition-colors hover:bg-white/[0.12] hover:text-foreground"
    >
      {shortId(id)}
    </button>
  )
}

function EventRow({ event, onOpen }: { event: IssueEvent; onOpen: (id: string) => void }) {
  const meta = iconFor(event.type)
  const Icon = meta.icon
  return (
    <div className="flex items-baseline gap-2 py-[5px]">
      <span className="w-[52px] shrink-0 font-mono text-[10.5px] tabular-nums text-tertiary-foreground" title={event.createdAt}>
        {formatClock(event.createdAt)}
      </span>
      <Icon className={cn('size-3.5 shrink-0 self-center', meta.cls)} />
      <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-secondary-foreground">
        {event.issueId ? <IssueChip id={event.issueId} onOpen={onOpen} /> : null}
        {summarizeEvent(event.type, event.data)}
      </span>
      <span className="shrink-0 font-mono text-[9.5px] text-tertiary-foreground/80">{event.type}</span>
    </div>
  )
}

const REASON_META: Record<DispatchReason, { label: string; cls: string }> = {
  ready: { label: '可派发', cls: 'bg-status-accepted/15 text-status-accepted' },
  dependency: { label: '等待依赖', cls: 'bg-[#f59e0b]/15 text-[#f59e0b]' },
  paused: { label: '项目暂停', cls: 'bg-white/10 text-muted-foreground' },
  archived: { label: '项目已归档', cls: 'bg-white/10 text-muted-foreground' },
  environment: { label: '环境未通过', cls: 'bg-status-failed/15 text-status-failed' },
  global_capacity: { label: '并发已满', cls: 'bg-[#f59e0b]/15 text-[#f59e0b]' },
  storage_capacity: { label: '存储不足', cls: 'bg-status-failed/15 text-status-failed' },
  profile_capacity: { label: '配置并发已满', cls: 'bg-[#f59e0b]/15 text-[#f59e0b]' },
  provider_capacity: { label: '供应商已满', cls: 'bg-[#f59e0b]/15 text-[#f59e0b]' },
  profile_unavailable: { label: '配置不可用', cls: 'bg-status-failed/15 text-status-failed' },
  scope_busy: { label: '路径冲突', cls: 'bg-[#f59e0b]/15 text-[#f59e0b]' },
  running: { label: '运行中', cls: 'bg-[#3b82f6]/15 text-[#3b82f6]' },
  needs_input: { label: '等待回答', cls: 'bg-status-needs-input/15 text-status-needs-input' },
  review: { label: '待验收', cls: 'bg-[#8f8cf7]/15 text-[#8f8cf7]' },
  awaiting_applied: { label: '等待应用标记', cls: 'bg-status-review/15 text-status-review' },
  complete: { label: '已完成', cls: 'bg-status-accepted/15 text-status-accepted' },
  failed: { label: '失败', cls: 'bg-status-failed/15 text-status-failed' },
  cancelled: { label: '已取消', cls: 'bg-white/10 text-muted-foreground' },
  recovery: { label: '等待恢复', cls: 'bg-status-failed/15 text-status-failed' },
}

function DecisionRow({ decision, onOpen }: { decision: DispatchDecision; onOpen: (id: string) => void }) {
  const meta = REASON_META[decision.reason] ?? { label: decision.reason, cls: 'bg-white/10 text-muted-foreground' }
  return (
    <motion.div
      layout
      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
      onClick={() => onOpen(decision.issueId)}
      className="flex cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-2 transition-colors hover:bg-white/[0.04]"
    >
      <span
        className={cn(
          'mt-px w-[62px] shrink-0 whitespace-nowrap rounded px-1.5 py-px text-center text-[10px] font-medium leading-[16px]',
          meta.cls,
        )}
      >
        {meta.label}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          <span className="shrink-0 font-mono text-[10.5px] text-tertiary-foreground">{shortId(decision.issueId)}</span>
          <span className="truncate text-[12.5px] text-secondary-foreground">{decision.issueTitle || '未命名任务'}</span>
        </div>
        {decision.detail ? <p className="mt-0.5 truncate text-[11px] text-tertiary-foreground" title={decision.detail}>{decision.detail}</p> : null}
      </div>
    </motion.div>
  )
}

type Tab = 'events' | 'decisions'

export function SchedulerFeed({ onCollapse, onCreate }: { onCollapse: () => void; onCreate: () => void }) {
  const [params] = useSearchParams()
  const projectId = params.get('project') ?? ''
  const navigate = useNavigate()
  const [tab, setTab] = useState<Tab>('events')
  const scrollRef = useRef<HTMLDivElement>(null)

  const stream = useEventStream(projectId || undefined, true)
  const snapshot = useSchedulerSnapshot(projectId)
  const [storage, setStorage] = useState<StorageStatus | null>(null)

  // 存储状态：跟随快照节奏刷新
  useEffect(() => {
    let disposed = false
    const load = () => storageApi.status().then((value) => { if (!disposed) setStorage(value) }).catch(() => {})
    void load()
    const timer = window.setInterval(load, 5000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [])

  // 新事件到达时去抖刷新调度快照
  const lastSequence = stream.events.at(-1)?.sequence ?? null
  const snapshotRefetch = snapshot.refetch
  useEffect(() => {
    if (lastSequence === null) return
    const timer = window.setTimeout(snapshotRefetch, 300)
    return () => window.clearTimeout(timer)
  }, [lastSequence, snapshotRefetch])

  useEffect(() => {
    const el = scrollRef.current
    if (el && tab === 'events') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [stream.events.length, tab])

  function openIssue(id: string) {
    const query = new URLSearchParams()
    if (projectId) query.set('project', projectId)
    navigate(`/issues/${encodeURIComponent(id)}${query.size ? `?${query}` : ''}`)
  }

  const current = snapshot.data?.filter === projectId ? snapshot.data.value : null
  const pausedCount = current?.projects.filter((project) => project.paused || project.environmentBlock).length ?? 0
  const decisions = useMemo(() => current?.decisions ?? [], [current])
  const events = useMemo(() => stream.events.slice(-120), [stream.events])

  const tabs: { id: Tab; label: string }[] = [
    { id: 'events', label: '事件' },
    { id: 'decisions', label: '调度决策' },
  ]

  return (
    <div className="flex h-full min-h-0 w-full flex-col border-r border-border bg-surface">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="text-[13px] font-semibold text-foreground">调度动态</span>
        <div className="ml-1 flex items-center gap-0.5 rounded-lg bg-white/[0.05] p-0.5" role="tablist" aria-label="调度面板">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={cn(
                'relative rounded-md px-2 py-1 text-[11.5px] transition-colors',
                tab === item.id ? 'text-foreground' : 'text-tertiary-foreground hover:text-muted-foreground',
              )}
            >
              {tab === item.id && (
                <motion.span
                  layoutId="feed-tab"
                  className="absolute inset-0 rounded-md bg-white/[0.09]"
                  transition={{ type: 'spring', stiffness: 500, damping: 38 }}
                />
              )}
              <span className="relative">{item.label}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onCollapse}
          aria-label="折叠调度动态面板"
          className="ml-auto rounded-md p-1.5 text-tertiary-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground"
        >
          <PanelLeftClose className="size-4" />
        </button>
      </div>

      <div className="flex h-8 shrink-0 items-center gap-3 border-b border-border px-4 text-[11px] text-tertiary-foreground">
        <span className="flex items-center gap-1">
          并发
          <span className="tabular-nums text-muted-foreground">
            {current ? <><AnimatedNumber value={current.activeRunCount} />/{current.settings.globalMaxActive}</> : '—'}
          </span>
        </span>
        <span className="flex items-center gap-1" title={storage?.diagnostic ?? undefined}>
          存储
          <span className={cn('text-muted-foreground', storage && !storage.canDispatch && 'text-status-failed')}>
            {storage === null ? '…' : storage.canDispatch ? '可派发' : (storage.diagnostic ?? '等待存储条件')}
          </span>
        </span>
        {pausedCount > 0 ? (
          <span className="text-[#f59e0b]">{pausedCount} 个项目暂停</span>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          <span className="relative flex size-1.5">
            {stream.connected && (
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-status-accepted opacity-60" />
            )}
            <span className={cn('relative inline-flex size-1.5 rounded-full', stream.connected ? 'bg-status-accepted' : 'bg-tertiary-foreground')} />
          </span>
          {stream.connected ? '实时' : '断开'}
        </span>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {tab === 'events' ? (
          events.length === 0 ? (
            <p className="py-6 text-center text-[12px] text-tertiary-foreground">
              {stream.error ? '事件加载失败，实时连接会不断重试。' : '还没有事件。任务被领取、执行和交付时会记在这里。'}
            </p>
          ) : (
            <AnimatePresence initial={false}>
              {events.map((event) => (
                <motion.div
                  key={event.sequence}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                >
                  <EventRow event={event} onOpen={openIssue} />
                </motion.div>
              ))}
            </AnimatePresence>
          )
        ) : (
          <div className="flex flex-col gap-0.5 py-1">
            {decisions.length === 0 ? (
              <p className="py-6 text-center text-[12px] text-tertiary-foreground">当前没有等待调度的任务。</p>
            ) : (
              decisions.map((decision) => <DecisionRow key={decision.issueId} decision={decision} onOpen={openIssue} />)
            )}
          </div>
        )}
      </div>

      <div className="shrink-0 p-3">
        <button
          type="button"
          onClick={onCreate}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-white/[0.07] bg-card py-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-[#222226] hover:text-foreground"
        >
          <Plus className="size-3.5" />
          新建任务
        </button>
      </div>
    </div>
  )
}
