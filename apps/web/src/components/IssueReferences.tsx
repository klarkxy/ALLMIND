import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, issuesApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import type { Issue, IssueEvent } from '@/api/types'
import { Section } from '@/components/Section'
import { ErrorBox, Field, StatusPill } from '@/components/ui'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { issueStatusMeta } from '@/lib/status'
import { shortIssueId } from '@/lib/utils'

interface ReferenceSearchPage {
  items: Array<{ issueId: string; title: string; status: Issue['status'] }>
  nextCursor: string | null
}

export function IssueReferencePicker({ projectId, selected, onChange, disabled }: {
  projectId: string
  selected: string[]
  onChange: (ids: string[]) => void
  disabled: boolean
}) {
  const [query, setQuery] = useState('')
  const [cursors, setCursors] = useState<string[]>([])
  const [selectedTitles, setSelectedTitles] = useState<Record<string, string>>({})
  const search = query.trim()
  const cursor = cursors.at(-1) ?? null
  const results = useQuery(async () => {
    if (!projectId) return { items: [], nextCursor: null } as ReferenceSearchPage
    return api<ReferenceSearchPage>('/agent/search_issues', {
      method: 'POST',
      body: { projectId, query: search, ...(cursor ? { cursor } : {}), limit: 50 },
    })
  }, [projectId, search, cursor])
  const visible = results.data?.items ?? []

  function toggle(task: ReferenceSearchPage['items'][number], checked: boolean | 'indeterminate') {
    if (checked === true) {
      if (selected.length >= 20 || selected.includes(task.issueId)) return
      setSelectedTitles((current) => ({ ...current, [task.issueId]: task.title }))
      onChange([...selected, task.issueId])
    } else {
      onChange(selected.filter((id) => id !== task.issueId))
    }
  }

  return (
    <Field label="参考任务（可选，最多 20 个）" hint="保留来源任务当时的交付，供执行者参考，不等待来源任务完成。">
      <div className="rounded-lg border border-input bg-white/[0.03]" role="group" aria-label="选择参考任务">
        <div className="border-b border-white/[0.05] p-1.5">
          <Input
            className="h-6 border-transparent bg-transparent px-1.5 text-[12px] focus-visible:ring-0"
            placeholder="搜索本项目任务…"
            aria-label="筛选参考任务"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setCursors([]) }}
            disabled={disabled}
          />
        </div>
        <div className="max-h-[160px] overflow-y-auto">
          {results.loading ? <p className="px-2.5 py-2 text-[12px] text-tertiary-foreground">正在读取本项目的任务…</p> : null}
          {results.error ? <ErrorBox error={results.error} onRetry={results.refetch} /> : null}
          {!results.loading && !results.error && visible.length === 0 ? <p className="px-2.5 py-2 text-[12px] text-tertiary-foreground">{search ? '没有匹配的任务。' : '本项目还没有任务可参考。'}</p> : null}
          {visible.map((task) => (
            <label key={task.issueId} className="flex cursor-pointer items-center gap-2 border-b border-white/[0.04] px-2.5 py-1.5 text-[12.5px] last:border-b-0 hover:bg-white/[0.04]">
              <Checkbox
                checked={selected.includes(task.issueId)}
                disabled={disabled || (selected.length >= 20 && !selected.includes(task.issueId))}
                onCheckedChange={(checked: boolean | 'indeterminate') => toggle(task, checked)}
              />
              <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
              <span className="shrink-0 text-[11px] text-tertiary-foreground">{issueStatusMeta(task.status).label}</span>
            </label>
          ))}
        </div>
        {cursors.length > 0 || results.data?.nextCursor ? (
          <div className="flex items-center justify-between border-t border-white/[0.05] px-2.5 py-1.5">
            <Button type="button" variant="ghost" size="sm" aria-label="上一页参考任务" disabled={disabled || results.loading || cursors.length === 0} onClick={() => setCursors((current) => current.slice(0, -1))}>上一页</Button>
            <span className="text-[11px] text-tertiary-foreground">第 {cursors.length + 1} 页</span>
            <Button type="button" variant="ghost" size="sm" aria-label="下一页参考任务" disabled={disabled || results.loading || !results.data?.nextCursor} onClick={() => { const next = results.data?.nextCursor; if (next) setCursors((current) => [...current, next]) }}>下一页</Button>
          </div>
        ) : null}
      </div>
      {selected.length > 0 ? (
        <>
          <p className="muted small">已选 {selected.length} / 20 个参考任务。</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="已选参考任务">
            {selected.map((id) => (
              <Button key={id} type="button" variant="secondary" size="sm" className="h-auto max-w-full py-1 text-[11px]" disabled={disabled} aria-label={`移除参考：${selectedTitles[id] ?? shortIssueId(id)}`} onClick={() => onChange(selected.filter((item) => item !== id))}>
                <span className="truncate">{selectedTitles[id] ?? shortIssueId(id)}</span><span aria-hidden="true"> ×</span>
              </Button>
            ))}
          </div>
        </>
      ) : null}
    </Field>
  )
}

export function IssueReferences({ issue, tasks, events }: { issue: Issue; tasks: Issue[]; events: IssueEvent[] }) {
  if (!issue.relatedIssues?.length) return null
  const titles = new Map(tasks.map((task) => [task.id, task.title]))
  const sequences = new Map<string, number>()
  for (const event of events) {
    if (event.issueId !== null) sequences.set(event.issueId, event.sequence)
  }
  return (
    <Section title="参考任务" count={issue.relatedIssues.length} aria-label="参考任务">
      <p className="muted small">保留创建时引用的交付。</p>
      <ul className="list-plain">
        {issue.relatedIssues.map((reference) => (
          <ReferenceRow
            key={`${reference.issueId}:${reference.deliveryId ?? 'issue-only'}`}
            reference={reference}
            projectId={issue.projectId}
            title={titles.get(reference.issueId)}
            sequence={sequences.get(reference.issueId)}
          />
        ))}
      </ul>
    </Section>
  )
}

function ReferenceRow({ reference, projectId, title, sequence }: {
  reference: NonNullable<Issue['relatedIssues']>[number]
  projectId: string
  title: string | undefined
  sequence: number | undefined
}) {
  const sourceQuery = useQuery(() => issuesApi.detail(reference.issueId), [reference.issueId, sequence])
  const source = sourceQuery.data?.issue
  const sameProject = source?.projectId === projectId
  const delivery = sameProject ? sourceQuery.data?.deliveries.find((item) => item.id === reference.deliveryId) : undefined
  const pinnedAccepted = sameProject && reference.deliveryId !== null && source?.acceptedDeliveryId === reference.deliveryId
  const meta = sameProject && source ? issueStatusMeta(source.status) : null
  const base = `/issues/${encodeURIComponent(reference.issueId)}`

  return (
    <li className="border-b border-white/[0.05] py-2.5 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
        <Link to={`${base}?tab=brief`}>{sameProject ? source?.title : title ?? shortIssueId(reference.issueId)}</Link>
        {meta ? <StatusPill label={`来源任务：${meta.label}`} color={meta.color} /> : null}
      </div>
      <div className="mt-1.5 text-[12px] text-muted-foreground">
        {reference.deliveryId === null ? (
          <span>仅引用任务，未固定交付。</span>
        ) : (
          <>
            <Link className="break-all" to={`${base}?tab=review&delivery=${encodeURIComponent(reference.deliveryId)}`} title={reference.deliveryId}>
              固定交付 · {reference.deliveryId}
            </Link>
            {sourceQuery.loading ? <span> · 正在读取状态…</span> : null}
            {sameProject && delivery ? (
              <span> · {pinnedAccepted ? '该份当前已验收' : '该份不是当前已验收交付'} · {pinnedAccepted ? (source?.applied ? '已记录应用' : source?.accessMode === 'read-only' ? '只读报告，无需应用' : '未记录应用') : '应用状态未确认'}</span>
            ) : null}
            {sameProject && !delivery && !sourceQuery.loading ? <span> · 未读取到这份交付，无法确认其状态。</span> : null}
          </>
        )}
        {source && !sameProject ? <p className="muted small">来源项目不匹配，无法确认引用状态。</p> : null}
        {sameProject && reference.deliveryId === null ? <p className="muted small">来源任务当前：{source?.acceptedDeliveryId ? '已有已验收交付' : '尚无已验收交付'}；{source?.applied ? '已记录应用' : '未记录应用'}。此引用仍仅指向任务。</p> : null}
      </div>
      {sourceQuery.error ? <ErrorBox error={sourceQuery.error} onRetry={sourceQuery.refetch} /> : null}
    </li>
  )
}
