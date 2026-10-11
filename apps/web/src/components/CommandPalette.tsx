import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { CalendarClock, Folder, FolderGit2, KanbanSquare, LayoutGrid, List, Plus, Search, Settings, SlidersHorizontal } from 'lucide-react'
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command'
import { issuesApi } from '@/api/client'
import type { IssueListItem } from '@/api/types'
import { useProjectCatalog } from '@/components/ProjectCatalog'
import { issueStatusMeta } from '@/lib/status'
import { StatusIcon } from './StatusIcon'

export function CommandPalette({
  open,
  onOpenChange,
  onCreate,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onCreate: () => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const catalog = useProjectCatalog()
  const [issues, setIssues] = useState<IssueListItem[]>([])

  const params = new URLSearchParams(location.search)
  const projectId = params.get('project') ?? ''
  const onBoard = location.pathname === '/issues'
  const view = params.get('view') === 'list' ? 'list' : 'board'

  useEffect(() => {
    if (!open) return
    let stale = false
    issuesApi
      .list({ projectId: projectId || undefined })
      .then((page) => { if (!stale) setIssues(page.items) })
      .catch(() => { if (!stale) setIssues([]) })
    return () => { stale = true }
  }, [open, projectId])

  function run(fn: () => void) {
    return () => {
      onOpenChange(false)
      fn()
    }
  }

  function goIssues(project: string) {
    const query = new URLSearchParams()
    if (project) query.set('project', project)
    navigate(`/issues${query.size ? `?${query}` : ''}`)
  }

  function toggleView() {
    const query = new URLSearchParams(location.search)
    if (view === 'board') query.set('view', 'list')
    else query.delete('view')
    navigate({ pathname: '/issues', search: query.toString() })
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="命令面板" description="搜索任务或执行命令">
      <Command>
        <CommandInput placeholder="输入命令或搜索任务…" />
        <CommandList>
          <CommandEmpty>没有匹配的结果</CommandEmpty>
          <CommandGroup heading="操作">
            <CommandItem onSelect={run(onCreate)}>
              <Plus />
              新建任务
              <CommandShortcut>N</CommandShortcut>
            </CommandItem>
            <CommandItem onSelect={run(toggleView)}>
              {view === 'board' ? <List /> : <LayoutGrid />}
              切换到{view === 'board' ? '列表' : '看板'}视图
            </CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="前往">
            <CommandItem onSelect={run(() => navigate(`/issues${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`))}>
              <KanbanSquare />
              任务看板
            </CommandItem>
            <CommandItem onSelect={run(() => navigate('/dispatch'))}>
              <CalendarClock />
              运行调度
            </CommandItem>
            <CommandItem onSelect={run(() => navigate('/profiles'))}>
              <SlidersHorizontal />
              执行配置
            </CommandItem>
            <CommandItem onSelect={run(() => navigate('/settings'))}>
              <Settings />
              设置
            </CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading="项目">
            <CommandItem onSelect={run(() => goIssues(''))}>
              <Folder />
              全部项目
            </CommandItem>
            {catalog.projects.map((project) => (
              <CommandItem key={project.id} value={`项目 ${project.name}`} onSelect={run(() => goIssues(project.id))}>
                {project.kind === 'git' ? <FolderGit2 /> : <Folder />}
                {project.name}
              </CommandItem>
            ))}
          </CommandGroup>
          {issues.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading="跳转到任务">
                {issues.map((issue) => (
                  <CommandItem
                    key={issue.id}
                    value={`${issue.title} ${issue.id}`}
                    onSelect={run(() => {
                      const query = new URLSearchParams()
                      if (projectId) query.set('project', projectId)
                      navigate(`/issues/${encodeURIComponent(issue.id)}${query.size ? `?${query}` : ''}`)
                    })}
                  >
                    <StatusIcon status={issue.status} />
                    <span className="truncate">{issue.title}</span>
                    <CommandShortcut>{issueStatusMeta(issue.status).label}</CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
        <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-[10px] text-tertiary-foreground">
          <span className="flex items-center gap-1">
            <Search className="size-2.5" /> 输入以筛选
          </span>
          <span>↑↓ 选择 · ↵ 执行 · esc 关闭</span>
        </div>
      </Command>
    </CommandDialog>
  )
}
