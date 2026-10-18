import {
  Activity,
  CalendarClock,
  KanbanSquare,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

function RailButton({
  label,
  icon: Icon,
  active,
  badge,
  id,
  expanded,
  controls,
  onClick,
}: {
  label: string
  icon: LucideIcon
  active?: boolean
  badge?: number
  id?: string
  expanded?: boolean
  controls?: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          id={id}
          aria-expanded={expanded}
          aria-controls={controls}
          className={cn(
            'relative flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground',
            active && 'bg-white/[0.08] text-foreground',
          )}
        >
          <Icon className="size-4" />
          {badge !== undefined && badge > 0 && (
            <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-brand px-1 text-[8.5px] font-semibold leading-none text-white">
              {badge > 99 ? '99+' : badge}
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="text-[11px]" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function IconRail({
  needsYou,
  feedOpen,
  feedPanelId,
  onPalette,
  onCreate,
  onToggleFeed,
}: {
  needsYou: number
  feedOpen: boolean
  feedPanelId: string
  onPalette: () => void
  onCreate: () => void
  onToggleFeed: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const path = location.pathname
  const search = location.search

  const onIssues = path === '/issues' || path.startsWith('/issues/')
  const go = (to: string) => () => navigate(to)
  const goIssues = () => navigate(`/issues${search}`)

  return (
    <nav className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-border bg-background py-3" aria-label="主导航">
      <RailButton label="搜索 / 命令（⌘K）" icon={Search} onClick={onPalette} />
      <RailButton label="新建任务" icon={Plus} onClick={onCreate} />
      <div className="my-1.5 h-px w-5 bg-border" />
      <RailButton label="任务看板" icon={KanbanSquare} active={onIssues} badge={needsYou} onClick={goIssues} />
      <RailButton label="调度动态" icon={Activity} id="scheduler-feed-toggle" expanded={feedOpen} controls={feedPanelId} active={feedOpen} onClick={onToggleFeed} />
      <RailButton label="运行调度" icon={CalendarClock} active={path === '/dispatch'} onClick={go('/dispatch')} />
      <RailButton label="执行配置" icon={SlidersHorizontal} active={path.startsWith('/profiles')} onClick={go('/profiles')} />
      <RailButton label="设置" icon={Settings} active={path === '/settings'} onClick={go('/settings')} />
      <div className="mt-auto">
        <span
          className="flex size-7 items-center justify-center rounded-full bg-[#3d3d9e] text-[10px] font-semibold text-white"
          title="本地操作员"
        >
          我
        </span>
      </div>
    </nav>
  )
}
