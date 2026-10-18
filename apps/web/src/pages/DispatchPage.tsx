import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { isConflict, profilesApi, projectsApi, schedulerApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import type { DispatchReason, ProjectDispatchState, SchedulerSettings, SchedulerSnapshot } from '@/api/types'
import { PageHeader } from '@/components/PageHeader'
import { Section } from '@/components/Section'
import { useToast } from '@/components/Toast'
import { ErrorBox, Field, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

type LimitsDraft = Pick<SchedulerSettings, 'globalMaxActive' | 'profileLimits' | 'providerLimits'>

const reasonNames: Record<DispatchReason, string> = {
  ready: '可以开始', dependency: '还在等依赖写入项目', paused: '项目已暂停接单', archived: '项目已归档', environment: '环境检查未通过',
  global_capacity: '同时执行已达上限', storage_capacity: '存储空间不足', profile_capacity: '这份执行配置已达上限', provider_capacity: '供应商已达上限',
  profile_unavailable: '执行配置不可用', scope_busy: '文件范围正被占用', running: '执行中',
  needs_input: '等待回答', review: '等待验收', awaiting_applied: '等待标记已应用', complete: '已完成',
  failed: '执行失败', cancelled: '已取消', recovery: '等待恢复',
}

const diagnosticReasons = new Set<DispatchReason>(['dependency', 'environment', 'profile_unavailable', 'scope_busy', 'failed', 'recovery'])

function useDispatchSnapshot(projectId: string) {
  const [data, setData] = useState<{ filter: string; value: SchedulerSnapshot } | null>(null)
  const dataRef = useRef(data)
  dataRef.current = data
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let disposed = false
    let pending = false
    async function load() {
      if (pending) return
      pending = true
      try {
        const value = await schedulerApi.snapshot(projectId || undefined)
        if (!disposed) {
          setData({ filter: projectId, value })
          setError(null)
        }
      } catch (err) {
        if (!disposed) setError(err)
      } finally {
        pending = false
        if (!disposed) setLoading(false)
      }
    }
    setLoading(dataRef.current?.filter !== projectId)
    void load()
    const timer = window.setInterval(() => void load(), 5000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [projectId, tick])

  const refetch = useCallback(() => setTick((current) => current + 1), [])
  return { data, loading, error, refetch }
}

function capacityInput(value: number | undefined, onChange: (value: number | undefined) => void, label: string) {
  return (
    <Input
      className="h-7 w-[110px] font-mono text-[12px]"
      type="number"
      min="1"
      step="1"
      aria-label={label}
      value={value ?? ''}
      placeholder="不限"
      onChange={(event) => {
        const raw = event.target.value
        onChange(raw === '' ? undefined : Number(raw))
      }}
    />
  )
}

export function DispatchPage() {
  const toast = useToast()
  const [projectId, setProjectId] = useState('')
  const snapshot = useDispatchSnapshot(projectId)
  const currentSnapshot = snapshot.data?.filter === projectId ? snapshot.data.value : null
  const projects = useQuery(() => projectsApi.list(), [])
  const profiles = useQuery(() => profilesApi.list(), [])
  const [draft, setDraft] = useState<LimitsDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [projectBusy, setProjectBusy] = useState<string | null>(null)
  const [readinessMessage, setReadinessMessage] = useState<Record<string, string>>({})

  useEffect(() => {
    if (currentSnapshot && draft === null) {
      const { globalMaxActive, profileLimits, providerLimits } = currentSnapshot.settings
      setDraft({ globalMaxActive, profileLimits: { ...profileLimits }, providerLimits: { ...providerLimits } })
    }
  }, [currentSnapshot, draft])

  function updateLimit(group: 'profileLimits' | 'providerLimits', key: string, value: number | undefined) {
    setDraft((current) => {
      if (!current) return current
      const limits = { ...current[group] }
      if (value === undefined) delete limits[key]
      else limits[key] = value
      return { ...current, [group]: limits }
    })
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft || !currentSnapshot || saving) return
    setSaving(true)
    setError(null)
    try {
      await schedulerApi.update({ ...draft, expectedVersion: currentSnapshot.settings.version })
      toast.notify('容量设置已保存')
      snapshot.refetch()
    } catch (err) {
      setError(err)
      if (isConflict(err)) snapshot.refetch()
    } finally {
      setSaving(false)
    }
  }

  async function changeProject(state: ProjectDispatchState, action: 'pause' | 'readiness') {
    if (projectBusy) return
    setProjectBusy(state.projectId)
    setError(null)
    try {
      if (action === 'pause') {
        await projectsApi.setPaused(state.projectId, !state.paused, state.version)
        toast.notify(state.paused ? '项目已恢复调度' : '项目已暂停接单')
      } else {
        const result = await projectsApi.checkReadiness(state.projectId, state.version)
        setReadinessMessage((current) => ({ ...current, [state.projectId]: result.readiness.ready
          ? '环境检查通过' : `${result.readiness.code ?? 'environment'}：${result.readiness.diagnostic ?? '检查未通过'}` }))
      }
      snapshot.refetch()
    } catch (err) {
      setError(err)
      if (isConflict(err)) snapshot.refetch()
    } finally {
      setProjectBusy(null)
    }
  }

  const profileRows = profiles.data?.items ?? []
  const knownProfiles = new Set(profileRows.map((profile) => profile.id))
  const extraProfiles = Object.keys(draft?.profileLimits ?? {}).filter((id) => !knownProfiles.has(id))
  const providerRows = [...new Set([...profileRows.map((profile) => profile.providerRef), ...Object.keys(draft?.providerLimits ?? {})])].sort()
  const projectNames = new Map((projects.data?.items ?? []).map((project) => [project.id, project.name]))
  const profileNames = new Map(profileRows.map((profile) => [profile.id, profile.name]))

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-5">
      <PageHeader
        title="运行调度"
        description="看同时能跑几张任务、项目是否还在接单，以及任务为什么还在等。"
        actions={<Button variant="secondary" size="sm" onClick={snapshot.refetch}>刷新状态</Button>}
      />
      {(!currentSnapshot || snapshot.loading) && !snapshot.error ? <LoadingBlock label="正在加载调度状态…" /> : null}
      {snapshot.error ? <ErrorBox error={snapshot.error} onRetry={snapshot.refetch} /> : null}
      {error ? <ErrorBox error={error} /> : null}
      {currentSnapshot && !snapshot.loading && draft ? (
        <>
          <Section title="容量" aria-label="容量设置" actions={<span className="text-[11px] tabular-nums text-tertiary-foreground">{currentSnapshot.activeRunCount} / {currentSnapshot.settings.globalMaxActive} 活跃</span>}>
            <form onSubmit={(event) => void save(event)}>
              <Field label="全局同时执行上限" htmlFor="dispatch-global">
                <Input
                  id="dispatch-global"
                  className="h-8 w-[110px] font-mono text-[12px]"
                  type="number"
                  min="1"
                  step="1"
                  required
                  value={draft.globalMaxActive}
                  onChange={(event) => setDraft((current) => current && { ...current, globalMaxActive: Number(event.target.value) })}
                />
              </Field>
              <h3 className="mb-1.5 mt-4 text-[12px] font-medium text-muted-foreground">每份执行配置的上限</h3>
              <div className="flex flex-col gap-2">
                {[...profileRows.map((profile) => ({ id: profile.id, label: profile.name })), ...extraProfiles.map((id) => ({ id, label: id }))].map(({ id, label }) => (
                  <label key={id} className="flex items-center justify-between gap-3">
                    <span className="text-[12.5px]">
                      {label}
                      <span className="muted small"> · 活跃 {currentSnapshot?.profileActiveCounts[id] ?? 0}</span>
                    </span>
                    {capacityInput(draft.profileLimits[id], (value) => updateLimit('profileLimits', id, value), `${label} 同时执行上限`)}
                  </label>
                ))}
              </div>
              <h3 className="mb-1.5 mt-4 text-[12px] font-medium text-muted-foreground">供应商上限</h3>
              <div className="flex flex-col gap-2">
                {providerRows.map((provider) => (
                  <label key={provider} className="flex items-center justify-between gap-3">
                    <span className="text-[12.5px]">
                      {provider}
                      <span className="muted small"> · 活跃 {currentSnapshot?.providerActiveCounts[provider] ?? 0}</span>
                    </span>
                    {capacityInput(draft.providerLimits[provider], (value) => updateLimit('providerLimits', provider, value), `${provider} 同时执行上限`)}
                  </label>
                ))}
              </div>
              <p className="muted small mt-2">留空表示仅受全局上限约束。</p>
              <div className="mt-4">
                <Button
                  type="submit"
                  disabled={saving || !Number.isInteger(draft.globalMaxActive) || draft.globalMaxActive < 1 ||
                    [...Object.values(draft.profileLimits), ...Object.values(draft.providerLimits)].some((value) => !Number.isInteger(value) || value < 1)}
                >
                  {saving ? '正在保存…' : '保存容量设置'}
                </Button>
              </div>
            </form>
          </Section>
          <Section title="项目" aria-label="项目调度">
            {projects.error ? <ErrorBox error={projects.error} onRetry={projects.refetch} /> : null}
            {currentSnapshot.projects.length === 0 ? (
              <p className="muted small">还没有项目。</p>
            ) : (
              <ul className="list-plain">
                {currentSnapshot.projects.map((state) => (
                  <li key={state.projectId}>
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <strong>{projectNames.get(state.projectId) ?? state.projectId}</strong>
                        <div className="muted small">
                          {state.paused ? '已暂停接单' : '接单中'} · 活跃执行 {state.activeRunCount}
                          {state.paused ? ` · ${state.drainComplete ? '已排空' : '排空中'}` : ''}
                        </div>
                        {state.environmentBlock ? (
                          <div className="error-box small mt-1.5" role="status">{state.environmentBlock.code}：{state.environmentBlock.diagnostic}</div>
                        ) : null}
                        {readinessMessage[state.projectId] ? <div className="muted small" role="status">{readinessMessage[state.projectId]}</div> : null}
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <Button size="sm" variant="secondary" disabled={projectBusy !== null} onClick={() => void changeProject(state, 'pause')}>
                          {state.paused ? '恢复接单' : '暂停并排空'}
                        </Button>
                        <Button size="sm" variant="secondary" disabled={projectBusy !== null} onClick={() => void changeProject(state, 'readiness')}>
                          重查环境
                        </Button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="任务为什么在等" aria-label="任务为什么在等">
            <Field label="筛选项目" htmlFor="dispatch-project-filter">
              <Select value={projectId || '__all__'} onValueChange={(value) => setProjectId(value === '__all__' ? '' : value)}>
                <SelectTrigger id="dispatch-project-filter" className="w-full max-w-[320px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">全部项目</SelectItem>
                  {(projects.data?.items ?? []).map((project) => (
                    <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {currentSnapshot.decisions.length === 0 ? (
              <p className="muted small">当前没有等待调度的任务。</p>
            ) : (
              <ul className="list-plain">
                {currentSnapshot.decisions.map((decision) => (
                  <li key={decision.issueId}>
                    <div className="flex items-baseline justify-between gap-3">
                      <Link to={`/issues/${encodeURIComponent(decision.issueId)}`}>{decision.issueTitle || '未命名任务'}</Link>
                      <strong className="text-[12px] font-medium">{reasonNames[decision.reason] ?? decision.reason}</strong>
                    </div>
                    {diagnosticReasons.has(decision.reason) && decision.detail ? (
                      <details className="fold"><summary>查看详细原因</summary><div className="muted small">{decision.detail}</div></details>
                    ) : null}
                    {decision.profileId ? <div className="muted small">执行配置：{profileNames.get(decision.profileId) ?? '列表中没有这份配置'}</div> : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      ) : null}
    </div>
  )
}
