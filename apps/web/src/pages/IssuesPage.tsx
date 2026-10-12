import { cloneElement, useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { Link, useLocation, useNavigate, useOutlet, useSearchParams } from 'react-router-dom'
import { AnimatePresence, motion } from 'motion/react'
import { Folder, FolderGit2, LayoutGrid, List, Plus, Search, Settings2, SlidersHorizontal, X } from 'lucide-react'
import { isConflict, issuesApi, profilesApi, projectsApi } from '@/api/client'
import { useEventStream } from '@/api/hooks'
import type { CreateProjectInput, IssueListItem, Profile, Project, WorkspaceKind } from '@/api/types'
import { Avatar } from '@/components/Avatar'
import { AnimatedNumber } from '@/components/AnimatedNumber'
import { CreateIssueDialog } from '@/components/CreateIssueDialog'
import { Dialog } from '@/components/Dialog'
import { useProjectCatalog } from '@/components/ProjectCatalog'
import { StatusIcon } from '@/components/StatusIcon'
import { useToast } from '@/components/Toast'
import { EmptyState, ErrorBox, Field, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { BOARD_COLUMNS, columnForStatus } from '@/lib/board'
import { issueBoardMeta } from '@/lib/status'
import { timeAgo } from '@/lib/time'
import { cn, shortIssueId } from '@/lib/utils'

const STATUS_OPTIONS = [
  { value: 'queued', label: '排队等待' },
  { value: 'blocked', label: '等待依赖' },
  { value: 'starting', label: '正在启动' },
  { value: 'running', label: '执行中' },
  { value: 'needs_input', label: '需要回答' },
  { value: 'awaiting_review', label: '待验收' },
  { value: 'accepted', label: '已验收' },
  { value: 'failed', label: '执行失败' },
  { value: 'recovery_required', label: '需要恢复' },
] as const

const cardSpring = { type: 'spring', stiffness: 420, damping: 34, mass: 0.9 } as const

/** 「需要你」列里每种状态的小色条与卡片主按钮。 */
const ATTENTION_CHIP: Record<string, { label: string; cls: string; action: string; to: string }> = {
  awaiting_review: { label: '待审查', cls: 'bg-brand/15 text-[#8f8cf7]', action: '审查', to: 'tab=review' },
  needs_input: { label: '待回答', cls: 'bg-status-needs-input/15 text-status-needs-input', action: '回答', to: 'tab=run' },
  failed: { label: '失败', cls: 'bg-status-failed/15 text-status-failed', action: '重试', to: 'dialog=retry' },
  recovery_required: { label: '需恢复', cls: 'bg-status-failed/15 text-status-failed', action: '恢复', to: 'tab=run' },
}

export function IssuesPage() {
  const [params] = useSearchParams()
  const location = useLocation()
  const outlet = useOutlet()
  const project = params.get('project') ?? ''
  const status = params.get('status') ?? ''
  return (
    <>
      <IssuesWorkspace key={JSON.stringify([project, status])} />
      <AnimatePresence>{outlet ? cloneElement(outlet as ReactElement, { key: location.pathname }) : null}</AnimatePresence>
    </>
  )
}

function openIssueIdFrom(pathname: string): string | null {
  if (!pathname.startsWith('/issues/')) return null
  const rest = pathname.slice('/issues/'.length)
  const segment = rest.split('/')[0]
  return segment ? decodeURIComponent(segment) : null
}

function IssuesWorkspace() {
  const toast = useToast()
  const catalog = useProjectCatalog()
  const location = useLocation()
  const openIssueId = openIssueIdFrom(location.pathname)
  const [params, setParams] = useSearchParams()
  const projectId = params.get('project') ?? ''
  const view = params.get('view') === 'list' ? 'list' : 'board'
  const search = params.get('q') ?? ''
  const statusParam = params.get('status') ?? ''
  const statusFilter = useMemo(() => new Set(statusParam.split(',').filter(Boolean)), [statusParam])
  const showCancelled = params.get('cancelled') === '1'

  const [issues, setIssues] = useState<IssueListItem[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const requestId = useRef(0)
  const navigate = useNavigate()

  useEffect(() => {
    profilesApi.list().then((page) => setProfiles(page.items)).catch(() => {})
  }, [])

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }

  function setProject(id: string) {
    const next = new URLSearchParams(params)
    if (id) next.set('project', id)
    else next.delete('project')
    setParams(next, { replace: true })
  }

  function toggleStatus(value: string) {
    const next = new Set(statusFilter)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    setParam('status', [...next].join(','))
  }

  function removeStatus(value: string) {
    const next = new Set(statusFilter)
    next.delete(value)
    setParam('status', [...next].join(','))
  }

  // 单选时交给服务端过滤；多选/不选时拉全部再在本地过滤（保留 ?status= 语义）。
  const status = statusFilter.size === 1 ? [...statusFilter][0] : ''

  async function load(cursor?: string | null) {
    const append = cursor != null
    const token = append ? requestId.current : ++requestId.current
    if (append) setLoadingMore(true)
    else {
      setLoading(true)
      setError(null)
    }
    try {
      const page = await issuesApi.list({
        projectId: projectId || undefined,
        status: status || undefined,
        cursor: cursor ?? null,
      })
      if (token !== requestId.current) return
      setIssues((prev) => (append && prev ? [...prev, ...page.items] : page.items))
      setNextCursor(page.nextCursor)
    } catch (err) {
      if (token !== requestId.current) return
      setError(err)
    } finally {
      if (token === requestId.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, status])

  // 实时事件：新事件去抖刷新任务列表，让卡片在列之间平滑移动
  const stream = useEventStream(projectId || undefined, true)
  const lastSequence = stream.events.at(-1)?.sequence ?? null
  useEffect(() => {
    if (lastSequence === null) return
    const timer = setTimeout(() => void load(), 250)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSequence])

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      const target = event.target as HTMLElement | null
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      if (typing) return
      if (event.key === '/') {
        event.preventDefault()
        searchRef.current?.focus()
      } else if (event.key === 'n' && catalog.projects.length > 0) {
        event.preventDefault()
        setCreateOpen(true)
      } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && listRef.current) {
        const links = Array.from(listRef.current.querySelectorAll<HTMLElement>('[data-task-card]'))
        if (links.length === 0) return
        const index = links.findIndex((el) => el === document.activeElement)
        event.preventDefault()
        const nextIndex =
          event.key === 'ArrowDown'
            ? index < 0
              ? 0
              : Math.min(index + 1, links.length - 1)
            : index < 0
              ? links.length - 1
              : Math.max(index - 1, 0)
        links[nextIndex]?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [catalog.projects.length])

  const profilesById = useMemo(() => {
    const map = new Map<string, Profile>()
    for (const profile of profiles) map.set(profile.id, profile)
    return map
  }, [profiles])

  const projectsById = useMemo(() => {
    const map = new Map<string, Project>()
    for (const project of catalog.projects) map.set(project.id, project)
    return map
  }, [catalog.projects])

  const statusCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const issue of issues ?? []) counts.set(issue.status, (counts.get(issue.status) ?? 0) + 1)
    return counts
  }, [issues])

  const visible = useMemo(() => {
    if (!issues) return null
    const query = search.trim().toLowerCase()
    let base = showCancelled ? issues : issues.filter((issue) => issue.status !== 'cancelled')
    if (statusFilter.size > 0) base = base.filter((issue) => statusFilter.has(issue.status))
    if (!query) return base
    return base.filter((issue) => issue.title.toLowerCase().includes(query) || issue.id.toLowerCase().includes(query))
  }, [issues, search, showCancelled, statusFilter])

  const grouped = useMemo(() => {
    const buckets = new Map<string, IssueListItem[]>()
    for (const column of BOARD_COLUMNS) buckets.set(column.id, [])
    for (const issue of visible ?? []) {
      const bucket = buckets.get(columnForStatus(issue.status))
      bucket?.push(issue)
    }
    for (const items of buckets.values()) items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    return buckets
  }, [visible])

  const projects = catalog.projects
  const noProjects = !catalog.loading && projects.length === 0
  const showProjectTag = !projectId && projects.length > 1

  function taskLink(issue: { id: string }, extra?: string) {
    const next = new URLSearchParams()
    if (projectId) next.set('project', projectId)
    if (view === 'list') next.set('view', 'list')
    if (extra) for (const pair of extra.split('&')) {
      const [key, value] = pair.split('=')
      if (key) next.set(key, value ?? '')
    }
    const text = next.toString()
    return `/issues/${encodeURIComponent(issue.id)}${text ? `?${text}` : ''}`
  }

  const activeStatusFilters = [...statusFilter]

  return (
    <div className="board-screen">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="text-[13px] font-semibold text-foreground">看板</span>
        {issues ? (
          <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-white/[0.08] px-1 text-[10px] font-medium text-muted-foreground">
            <AnimatedNumber value={visible?.length ?? 0} />
          </span>
        ) : null}
        <Select value={projectId || '__all__'} onValueChange={(value) => setProject(value === '__all__' ? '' : value)}>
          <SelectTrigger size="sm" className="border-transparent text-[12px] text-muted-foreground hover:bg-white/[0.05]" aria-label="选择项目范围">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__all__">
              <span className="flex items-center gap-1.5"><Folder className="size-3.5" />全部项目</span>
            </SelectItem>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                <span className="flex items-center gap-1.5">
                  {project.kind === 'git' ? <FolderGit2 className="size-3.5" /> : <Folder className="size-3.5" />}
                  {project.name}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="ghost" size="sm" className="h-7 text-[12px] text-tertiary-foreground" onClick={() => setProjectsOpen(true)} title="管理项目">
          <Settings2 size={13} strokeWidth={1.75} aria-hidden="true" />
          管理项目
        </Button>
        <span className="spacer" />
        <span className="relative">
          <Search size={14} strokeWidth={1.75} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-tertiary-foreground" />
          <Input
            ref={searchRef}
            className="h-7 w-52 rounded-lg pl-8 text-[12px]"
            type="search"
            placeholder="搜索标题或编号（/）"
            value={search}
            onChange={(event) => setParam('q', event.target.value)}
            aria-label="搜索任务"
          />
        </span>
        <span className="flex items-center gap-0.5 rounded-lg bg-white/[0.05] p-0.5" role="group" aria-label="查看方式">
          {([['board', LayoutGrid, '看板'], ['list', List, '列表']] as const).map(([id, Icon, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={view === id}
              aria-label={label}
              title={label}
              onClick={() => setParam('view', id === 'list' ? 'list' : '')}
              className={cn(
                'relative rounded-md p-1.5 transition-colors',
                view === id ? 'text-foreground' : 'text-tertiary-foreground hover:text-muted-foreground',
              )}
            >
              {view === id && (
                <motion.span layoutId="board-view" className="absolute inset-0 rounded-md bg-white/[0.09]" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />
              )}
              <Icon className="relative size-3.5" />
            </button>
          ))}
        </span>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" className="h-7 gap-1.5 text-[12px]" aria-label="筛选">
              <SlidersHorizontal size={12} strokeWidth={1.75} aria-hidden="true" />
              筛选
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-60 p-2" align="end">
            <div className="mb-1 px-1.5 py-1 text-[11px] font-medium tracking-[0.04em] text-tertiary-foreground">按状态筛选</div>
            <div role="group" aria-label="按状态筛选">
              {STATUS_OPTIONS.map((item) => (
                <label key={item.value} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-[12.5px] transition-colors hover:bg-white/[0.05]">
                  <Checkbox checked={statusFilter.has(item.value)} onCheckedChange={() => toggleStatus(item.value)} aria-label={item.label} />
                  <span className="flex-1">{item.label}</span>
                  <span className="text-[11px] tabular-nums text-tertiary-foreground">{statusCounts.get(item.value) ?? 0}</span>
                </label>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-white/[0.06] px-1.5 pt-2">
              <span className="text-[12.5px] text-secondary-foreground">显示已取消</span>
              <Switch checked={showCancelled} onCheckedChange={(checked) => setParam('cancelled', checked ? '1' : '')} aria-label="显示已取消" />
            </div>
          </PopoverContent>
        </Popover>
        {activeStatusFilters.map((value) => {
          const option = STATUS_OPTIONS.find((item) => item.value === value)
          return (
            <span key={value} className="flex h-6 items-center gap-1 rounded-full bg-white/[0.08] pl-2.5 pr-1 text-[11.5px] text-secondary-foreground">
              {option?.label ?? value}
              <button type="button" className="rounded-full p-0.5 text-tertiary-foreground transition-colors hover:text-foreground" aria-label={`移除筛选 ${option?.label ?? value}`} onClick={() => removeStatus(value)}>
                <X size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            </span>
          )
        })}
        <Button size="sm" className="h-7 text-[12px]" onClick={() => setCreateOpen(true)} disabled={noProjects} title={noProjects ? '请先创建项目' : '新建任务（n）'}>
          <Plus size={14} strokeWidth={2} aria-hidden="true" />
          新建任务
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" ref={listRef}>
        {catalog.error ? <div className="px-4 pt-3"><ErrorBox error={catalog.error} onRetry={catalog.refetch} /></div> : null}
        {noProjects ? (
          <EmptyState
            title="还没有项目"
            hint="任务属于一个项目。Git 仓库和普通目录都可以。先创建项目，再新建任务。"
            action={
              <Button onClick={() => setProjectsOpen(true)}>
                创建项目
              </Button>
            }
          />
        ) : (
          <>
            {error ? <div className="px-4 pt-3"><ErrorBox error={error} onRetry={() => void load()} /></div> : null}
            {loading ? (
              <LoadingBlock label="正在加载任务…" />
            ) : visible && visible.length > 0 ? (
              view === 'board' ? (
                <div className="flex h-full gap-3 overflow-x-auto px-4 pb-4 pt-3">
                  {BOARD_COLUMNS.map((column) => {
                    const items = grouped.get(column.id) ?? []
                    return (
                      <section
                        key={column.id}
                        aria-label={column.label}
                        className="flex min-w-[210px] flex-1 flex-col overflow-hidden rounded-xl bg-tray p-3"
                      >
                        <div className="mb-2 flex items-center gap-2 px-0.5 py-0.5">
                          <span className="size-2 rounded-full" style={{ background: column.dot }} />
                          <span className="text-[13px] font-medium text-secondary-foreground">{column.label}</span>
                          <span className="text-[12px] text-tertiary-foreground">
                            <AnimatedNumber value={items.length} />
                          </span>
                        </div>
                        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
                          {items.map((issue) => (
                            <TaskCard
                              key={issue.id}
                              issue={issue}
                              profile={issue.dispatch.profileId ? profilesById.get(issue.dispatch.profileId) : undefined}
                              project={projectsById.get(issue.projectId)}
                              showProject={showProjectTag}
                              to={taskLink(issue)}
                              actionTo={(() => { const chip = ATTENTION_CHIP[issue.status]; return chip ? taskLink(issue, chip.to) : null })()}
                              dimmed={openIssueId === issue.id}
                            />
                          ))}
                          {items.length === 0 && (
                            <div className="flex flex-1 items-center justify-center px-3 py-6 text-center text-[12.5px] text-tertiary-foreground">
                              {column.empty}
                            </div>
                          )}
                        </div>
                      </section>
                    )
                  })}
                </div>
              ) : (
                <div className="flex max-w-[1100px] flex-col gap-5 px-4 py-4">
                  {BOARD_COLUMNS.map((column) => {
                    const items = grouped.get(column.id) ?? []
                    if (items.length === 0) return null
                    return (
                      <section key={column.id} className="rounded-xl bg-tray p-2" aria-label={column.label}>
                        <div className="mb-1 flex items-center gap-2 px-2 py-1">
                          <span className="size-2 rounded-full" style={{ background: column.dot }} />
                          <span className="text-[13px] font-medium text-foreground">{column.label}</span>
                          <span className="text-[11px] text-tertiary-foreground">
                            <AnimatedNumber value={items.length} />
                          </span>
                        </div>
                        <div className="flex flex-col">
                          {items.map((issue) => (
                            <ListRow key={issue.id} issue={issue} profile={issue.dispatch.profileId ? profilesById.get(issue.dispatch.profileId) : undefined} project={projectsById.get(issue.projectId)} to={taskLink(issue)} />
                          ))}
                        </div>
                      </section>
                    )
                  })}
                </div>
              )
            ) : (
              <EmptyState
                title={search || statusParam ? '没有符合条件的任务' : '还没有任务'}
                hint={search || statusParam ? '换一个条件，或清空搜索。' : '新建一张任务，写清要完成的事和怎样算做完。'}
                action={
                  search || statusParam ? (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        const next = new URLSearchParams(params)
                        next.delete('q')
                        next.delete('status')
                        setParams(next, { replace: true })
                      }}
                    >
                      清空筛选
                    </Button>
                  ) : (
                    <Button onClick={() => setCreateOpen(true)}>
                      新建任务
                    </Button>
                  )
                }
              />
            )}
            {nextCursor && !loading ? (
              <div className="flex justify-center px-4 pb-4">
                <Button variant="secondary" onClick={() => void load(nextCursor)} disabled={loadingMore}>
                  {loadingMore ? '正在加载…' : '加载更多任务'}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>

      <CreateIssueDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        defaultProjectId={projectId}
        onCreated={(issue) => {
          setCreateOpen(false)
          toast.notify('任务已创建')
          navigate(taskLink(issue))
        }}
      />
      <ProjectsDialog
        open={projectsOpen}
        onClose={() => setProjectsOpen(false)}
        projects={projects}
        onChanged={() => catalog.refetch()}
      />
    </div>
  )
}

function ListRow({ issue, profile, project, to }: { issue: IssueListItem; profile: Profile | undefined; project: Project | undefined; to: string }) {
  const meta = issueBoardMeta(issue)
  const cancelled = issue.status === 'cancelled'
  return (
    <Link to={to} data-task-card className={cn('relative flex h-10 items-center gap-3 rounded-lg px-2.5 text-left transition-colors hover:bg-white/[0.05]', cancelled && 'opacity-45')}>
      <span className="flex items-center gap-2.5">
        <StatusIcon status={issue.status} />
        <span className="w-20 shrink-0 font-mono text-[11px] text-tertiary-foreground" title={issue.id}>{shortIssueId(issue.id)}</span>
      </span>
      <span className="truncate text-[13px] font-medium text-foreground">{issue.title}</span>
      <span className="ml-auto flex shrink-0 items-center gap-3">
        <span className="hidden w-20 text-right text-[11px] text-tertiary-foreground md:inline">{meta.label}</span>
        {project ? <span className="hidden w-24 truncate text-right text-[11px] text-tertiary-foreground md:inline">{project.name}</span> : null}
        <span className="w-16 text-right text-[11px] tabular-nums text-tertiary-foreground">{timeAgo(issue.updatedAt)}</span>
        {profile ? <Avatar presetId={profile.avatarPresetId} size={20} label={profile.name} /> : null}
      </span>
    </Link>
  )
}

function TaskCard({
  issue,
  profile,
  project,
  showProject,
  to,
  actionTo,
  dimmed,
}: {
  issue: IssueListItem
  profile: Profile | undefined
  project: Project | undefined
  showProject: boolean
  to: string
  actionTo: string | null
  dimmed: boolean
}) {
  const navigate = useNavigate()
  const running = issue.status === 'running' || issue.status === 'starting'
  const chip = ATTENTION_CHIP[issue.status]
  const cancelled = issue.status === 'cancelled'
  const meta = issueBoardMeta(issue)

  return (
    <motion.div
      layout
      layoutId={`issue-${issue.id}`}
      data-task-card
      role="link"
      tabIndex={0}
      aria-label={issue.title}
      transition={cardSpring}
      onClick={() => navigate(to)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          navigate(to)
        }
      }}
      className={cn(
        'group relative cursor-pointer select-none rounded-[10px] bg-card p-3 outline-none',
        'transition-colors duration-150 hover:bg-[#222226] focus-visible:ring-2 focus-visible:ring-ring',
        running && 'card-running',
        cancelled && 'opacity-45',
        dimmed && 'opacity-30',
      )}
    >
      <div className="mb-1.5 flex items-center gap-1.5">
        {showProject && project ? (
          <>
            <span className={cn('flex size-3 shrink-0 items-center justify-center rounded-[4px]', project.kind === 'git' ? 'bg-[#7b8ce0]/20 text-[#7b8ce0]' : 'bg-white/10 text-muted-foreground')}>
              {project.kind === 'git' ? <FolderGit2 className="size-2" /> : <Folder className="size-2" />}
            </span>
            <span className="truncate text-[12px] text-muted-foreground">{project.name}</span>
          </>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          {chip ? (
            <span className={cn('whitespace-nowrap rounded px-1.5 py-px text-[10px] font-medium leading-[16px]', chip.cls)}>
              {chip.label}
            </span>
          ) : null}
          {issue.status === 'blocked' ? (
            <span className="rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-medium leading-[16px] text-muted-foreground">
              被依赖阻塞
            </span>
          ) : null}
          {cancelled ? (
            <span className="rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-medium leading-[16px] text-tertiary-foreground">已取消</span>
          ) : null}
          <span className="font-mono text-[10.5px] tabular-nums text-tertiary-foreground" title={issue.id}>{shortIssueId(issue.id)}</span>
        </span>
      </div>
      <p className="mb-2.5 line-clamp-2 text-[14px] font-semibold leading-snug text-[#f4f4f5]">{issue.title}</p>
      <div className="flex items-center gap-1.5">
        <span className="relative inline-flex">
          {profile ? (
            <Avatar presetId={profile.avatarPresetId} size={20} label={profile.name} />
          ) : (
            <span className="flex size-5 items-center justify-center rounded-full bg-white/[0.08] text-[9px] text-muted-foreground" title="自动分配">自</span>
          )}
          {running ? (
            <span className="status-dot-running absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-[#3b82f6] ring-2 ring-card" />
          ) : null}
        </span>
        <span className="text-[12px] text-tertiary-foreground">{timeAgo(issue.updatedAt)}</span>
        <span className="ml-auto flex items-center gap-1.5">
          {!chip && !cancelled ? <span className="text-[10.5px] text-tertiary-foreground">{meta.label}</span> : null}
          {chip && actionTo ? (
            <button
              type="button"
              className="rounded-md bg-brand px-2 py-1 text-[11px] font-medium leading-none text-white shadow-[0_1px_4px_rgb(79_70_229/40%)] transition-colors hover:bg-[#5b52f0]"
              onClick={(event) => {
                event.stopPropagation()
                navigate(actionTo)
              }}
            >
              {chip.action}
            </button>
          ) : null}
        </span>
      </div>
    </motion.div>
  )
}

function ProjectsDialog({
  open,
  onClose,
  projects,
  onChanged,
}: {
  open: boolean
  onClose: () => void
  projects: Project[]
  onChanged: () => void
}) {
  const toast = useToast()
  const [name, setName] = useState('')
  const [kind, setKind] = useState<WorkspaceKind>('git')
  const [rootPath, setRootPath] = useState('')
  const [targetBranch, setTargetBranch] = useState('')
  const [verifyCmd, setVerifyCmd] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || !rootPath.trim() || busy) return
    setBusy(true)
    setError(null)
    const input: CreateProjectInput = { name: name.trim(), kind, rootPath: rootPath.trim() }
    if (kind === 'git' && targetBranch.trim()) input.targetBranch = targetBranch.trim()
    if (verifyCmd.trim()) input.verificationCommand = verifyCmd.trim()
    try {
      await projectsApi.create(input)
      toast.notify('项目已创建')
      setName('')
      setRootPath('')
      setTargetBranch('')
      setVerifyCmd('')
      onChanged()
    } catch (err) {
      setError(err)
      if (isConflict(err)) onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title="项目" busy={busy} wide>
      {projects.length === 0 ? (
        <p className="muted small">还没有项目。在下面创建第一个。</p>
      ) : (
        <ul className="list-plain" aria-label="项目列表">
          {projects.map((project) => (
            <li key={project.id}>
              <div className="flex justify-between gap-2.5">
                <strong>{project.name}</strong>
                <span className="muted">{project.kind === 'git' ? 'Git 仓库' : '普通目录'}</span>
              </div>
              <div className="muted mono wrap-anywhere">
                {project.rootPath}
              </div>
            </li>
          ))}
        </ul>
      )}
      <hr className="divider" />
      <h2 className="mb-2.5 text-[11px] font-medium tracking-[0.04em] text-tertiary-foreground">新建项目</h2>
      <form onSubmit={submit} id="create-project-form">
        <Field label="名称" htmlFor="cp-name">
          <Input id="cp-name" value={name} onChange={(event) => setName(event.target.value)} required />
        </Field>
        <Field label="项目类型" htmlFor="cp-kind">
          <Select value={kind} onValueChange={(value) => setKind(value as WorkspaceKind)}>
            <SelectTrigger id="cp-kind" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="git">Git 仓库</SelectItem>
              <SelectItem value="files">普通目录</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="本机路径" htmlFor="cp-root" hint="这是服务所在电脑上的路径，只供服务使用。">
          <Input id="cp-root" className="font-mono text-[12px]" value={rootPath} onChange={(event) => setRootPath(event.target.value)} required placeholder="例如 C:\\work\\my-repo" />
        </Field>
        {kind === 'git' ? (
          <Field label="目标分支（可选）" htmlFor="cp-branch">
            <Input id="cp-branch" className="font-mono text-[12px]" value={targetBranch} onChange={(event) => setTargetBranch(event.target.value)} placeholder="main" />
          </Field>
        ) : null}
        <Field label="验证命令（可选）" htmlFor="cp-verify" hint="仅记录为项目元数据，Lachesis 不会执行它。">
          <Input id="cp-verify" className="font-mono text-[12px]" value={verifyCmd} onChange={(event) => setVerifyCmd(event.target.value)} placeholder="npm test" />
        </Field>
        {error ? <ErrorBox error={error} /> : null}
      </form>
      <div className="mt-4 flex justify-end">
        <Button type="submit" form="create-project-form" disabled={busy || !name.trim() || !rootPath.trim()}>
          {busy ? '正在创建…' : '创建项目'}
        </Button>
      </div>
    </Dialog>
  )
}
