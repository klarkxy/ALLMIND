import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { issuesApi, profilesApi, runsApi } from '@/api/client'
import { useEventStream, useNow, useQuery } from '@/api/hooks'
import type { IssueEvent } from '@/api/types'
import { Avatar } from '@/components/Avatar'
import { EventLine } from '@/components/EventLine'
import { QuestionCard } from '@/components/QuestionCard'
import { Section } from '@/components/Section'
import {
  EmptyState,
  ErrorBox,
  Field,
  IdTag,
  JsonDetails,
  LoadingBlock,
  StatusPill,
} from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { issueStatusMeta, runStatusMeta } from '@/lib/status'
import { formatDateTime, formatDuration } from '@/lib/time'

const ACTIVE_RUN = new Set(['starting', 'running', 'needs_input', 'cancelling'])

export function RunDetailPage() {
  const { runId = '' } = useParams()
  const runQuery = useQuery(() => runsApi.detail(runId), [runId])
  const run = runQuery.data?.run ?? null

  const issueQuery = useQuery(
    () => (run ? issuesApi.detail(run.issueId) : Promise.reject(new Error('no run'))),
    [run?.issueId],
  )
  const profilesQuery = useQuery(() => profilesApi.list(), [])

  const issue = issueQuery.data?.issue ?? null
  const stream = useEventStream(issue?.projectId, issue !== null)
  const runEvents = useMemo(() => stream.events.filter((e) => e.runId === runId), [stream.events, runId])
  const latestRunEventSequence = runEvents.at(-1)?.sequence ?? null
  useEffect(() => {
    if (latestRunEventSequence === null) return
    const timer = setTimeout(() => {
      runQuery.refetch()
      issueQuery.refetch()
    }, 250)
    return () => clearTimeout(timer)
  }, [latestRunEventSequence, runId])
  const questions = useMemo(
    () => (issueQuery.data?.questions ?? []).filter((q) => q.runId === runId),
    [issueQuery.data, runId],
  )

  const active = run !== null && ACTIVE_RUN.has(run.status)
  const now = useNow(active)

  if (runQuery.loading) {
    return (
      <div className="mx-auto max-w-[1100px] px-5 py-5">
        <LoadingBlock label="正在加载实例…" />
      </div>
    )
  }
  if (!runQuery.data || !run) {
    return (
      <div className="mx-auto max-w-[1100px] px-5 py-5">
        <ErrorBox error={runQuery.error ?? new Error('实例不存在')} onRetry={runQuery.refetch} />
      </div>
    )
  }

  const meta = runStatusMeta(run.status)
  const profile = profilesQuery.data?.items.find((p) => p.id === run.profileId) ?? null
  const duration = formatDuration(run.startedAt, run.endedAt, now)
  const facts = Object.entries(runQuery.data.facts)

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-5">
      {runQuery.error ? <ErrorBox error={runQuery.error} onRetry={runQuery.refetch} /> : null}
      <div className="mb-4 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="mb-1 flex items-center gap-1.5 text-[11.5px] text-tertiary-foreground">
            {issue ? <Link to={`/issues/${encodeURIComponent(issue.id)}`}>任务</Link> : <span>任务</span>}
            <span aria-hidden="true">/</span>
            <span>这次执行</span>
            <IdTag value={run.id} />
          </div>
          <h1 className="flex items-center gap-2.5 text-[20px] font-semibold tracking-[-0.01em] text-foreground">
            {profile ? (
              <>
                <Avatar presetId={profile.avatarPresetId} size={34} label={profile.name} />
                {profile.name}
                <span className="text-[14px] font-normal text-muted-foreground">
                  · 第 {run.attempt} 次执行
                </span>
              </>
            ) : (
              `第 ${run.attempt} 次执行`
            )}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-[12px] text-tertiary-foreground">
            <StatusPill label={meta.label} color={meta.color} strong />
            {issue ? (
              <Link to={`/issues/${encodeURIComponent(issue.id)}`}>{issue.title}</Link>
            ) : (
              <IdTag value={run.issueId} title="任务编号" />
            )}
            {duration ? <span>已运行 {duration}</span> : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {issue ? (
            <Button asChild variant="secondary" size="sm">
              <Link to={`/issues/${encodeURIComponent(issue.id)}`}>返回任务</Link>
            </Button>
          ) : null}
        </div>
      </div>

      {questions.length > 0 ? (
        <section aria-label="待答复提问" className="mb-4">
          <div className="notice-box mb-2">
            此实例正在等待输入。
          </div>
          {questions.map((q) => (
            <QuestionCard key={q.id} question={q} onAnswered={() => issueQuery.refetch()} />
          ))}
        </section>
      ) : null}

      <div className="grid gap-3.5 lg:grid-cols-2">
        <div>
          <Section title="执行事实" aria-label="执行事实">
            <dl className="kv">
              <dt>状态</dt>
              <dd>{meta.label}</dd>
              <dt>配置快照</dt>
              <dd>
                {profile ? (
                  <Link to={`/profiles/${encodeURIComponent(profile.id)}`}>{profile.name}</Link>
                ) : (
                  <IdTag value={run.profileId} />
                )}{' '}
                <span className="mono muted">修订 r{run.profileRevision}</span>
              </dd>
              <dt>供应商 / 模型</dt>
              <dd className="mono">
                {run.providerRef} / {run.modelId}
              </dd>
              <dt>思考强度</dt>
              <dd className="mono">{run.reasoningEffort ?? '供应商默认'}</dd>
              <dt>开始时间</dt>
              <dd>{run.startedAt ? formatDateTime(run.startedAt) : '尚未开始'}</dd>
              <dt>结束时间</dt>
              <dd>{run.endedAt ? formatDateTime(run.endedAt) : active ? '进行中' : '未记录'}</dd>
            </dl>
            <details className="fold">
              <summary>编号、基线和工作目录</summary>
              <dl className="kv">
                <dt>执行编号</dt>
                <dd><IdTag value={run.id} /></dd>
                {run.sessionId ? (<><dt>会话</dt><dd className="mono">{run.sessionId}</dd></>) : null}
                {run.baseRef ? (<><dt>基线</dt><dd className="mono">{run.baseRef}</dd></>) : null}
                <dt>工作目录</dt>
                <dd className="mono wrap-anywhere">{run.workspacePath}</dd>
              </dl>
            </details>
            {run.executionSnapshot ? (
              <>
                <hr className="divider" />
                <h3 className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                  执行配置快照
                </h3>
                <dl className="kv">
                  <dt>执行器</dt>
                  <dd className="mono">{run.executionSnapshot.harnessId}</dd>
                  <dt>访问模式</dt>
                  <dd>
                    {run.executionSnapshot.accessMode === 'read-only' ? (
                      <span className="pill">只读项目</span>
                    ) : (
                      '读写项目'
                    )}
                  </dd>
                  <dt>值守</dt>
                  <dd>{run.executionSnapshot.attendance === 'manual' ? '人工值守' : '有界无人值守'}</dd>
                  <dt>隔离要求</dt>
                  <dd>{run.executionSnapshot.isolationRequirement === 'trusted-host' ? '受信主机' : '完整隔离（已移除）'}</dd>
                  <dt>执行边界</dt>
                  <dd>{run.executionSnapshot.boundaryMode === 'native-tools' ? '原生工具隔离（本机运行时受信任）'
                    : run.executionSnapshot.boundaryMode === 'whole-range' ? '外层隔离（已移除）'
                    : run.executionSnapshot.boundaryMode === 'trusted-host' ? '受信主机 CLI（权限由执行器控制）' : '历史未记录'}</dd>
                  <dt>配置</dt>
                  <dd><JsonDetails data={run.executionSnapshot.config} summary="查看配置" /></dd>
                </dl>
              </>
            ) : null}
            {run.inputBinding ? (
              <>
                <hr className="divider" />
                <details className="fold">
                  <summary>输入是怎样绑定的</summary>
                <dl className="kv">
                  <dt>基线引用</dt>
                  <dd className="mono">{run.inputBinding.baseRef ?? '无'}</dd>
                  <dt>物化摘要</dt>
                  <dd className="mono wrap-anywhere">{run.inputBinding.materializedDigest}</dd>
                  <dt>捕获保证</dt>
                  <dd className="mono">{run.inputBinding.captureGuarantee}</dd>
                  <dt>绑定时间</dt>
                  <dd>{formatDateTime(run.inputBinding.boundAt)}</dd>
                </dl>
                </details>
              </>
            ) : null}
            {facts.length > 0 ? (
              <>
                <hr className="divider" />
                <h3 className="mb-1.5 text-[12px] font-medium text-muted-foreground">
                  服务观测到的其他事实
                </h3>
                <JsonDetails data={runQuery.data.facts} summary="查看观测事实" />
              </>
            ) : null}
            <p className="muted small mb-0">
              仅展示服务实际观测到的状态与时间；没有真实进度模型时不显示完成百分比或预计剩余时间。
            </p>
          </Section>

          <MessagePanel runId={run.id} active={active} />
        </div>

        <div>
          <RunEventsPanel
            runId={run.id}
            live={runEvents}
            connected={stream.connected}
            failed={stream.error}
            onReconnect={stream.reset}
          />

          {issue ? (
            <Section title="所属任务" aria-label="所属任务">
              <dl className="kv">
                <dt>标题</dt>
                <dd>
                  <Link to={`/issues/${encodeURIComponent(issue.id)}`}>{issue.title}</Link>
                </dd>
                <dt>状态</dt>
                <dd>{issueStatusMeta(issue.status).label}</dd>
              </dl>
              <p className="muted small mb-0">
                取消执行请回到任务页操作。取消任务会向这次执行发送取消信号。
              </p>
            </Section>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * 实例事件：持久事件页（GET /runs/:id/events，单调 sequence 游标）为基线，
 * SSE 增量去重合并；同一事件 ID 语义保证两者可安全拼接。
 */
function RunEventsPanel({
  runId,
  live,
  connected,
  failed,
  onReconnect,
}: {
  runId: string
  live: IssueEvent[]
  connected: boolean
  failed: boolean
  onReconnect: () => void
}) {
  const firstPage = useQuery(() => runsApi.events(runId), [runId])
  const [extra, setExtra] = useState<IssueEvent[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<unknown>(null)

  useEffect(() => {
    setExtra([])
    setMoreError(null)
  }, [runId])

  useEffect(() => {
    if (firstPage.data) setCursor(firstPage.data.nextCursor)
  }, [firstPage.data])

  async function loadMore() {
    if (!cursor || loadingMore) return
    setLoadingMore(true)
    setMoreError(null)
    try {
      const page = await runsApi.events(runId, cursor)
      setExtra((prev) => [...prev, ...page.items])
      setCursor(page.nextCursor)
    } catch (err) {
      setMoreError(err)
    } finally {
      setLoadingMore(false)
    }
  }

  const events = useMemo(() => {
    const bySequence = new Map<number, IssueEvent>()
    for (const event of firstPage.data?.items ?? []) bySequence.set(event.sequence, event)
    for (const event of extra) bySequence.set(event.sequence, event)
    for (const event of live) bySequence.set(event.sequence, event)
    return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence)
  }, [firstPage.data, extra, live])

  return (
    <Section
      title="事件"
      count={events.length}
      aria-label="实例事件"
      actions={
        <StatusPill label={connected ? '实时连接中' : '未连接'} color={connected ? 'var(--st-ok)' : 'var(--st-off)'} strong={connected} />
      }
    >
      {failed && !connected ? (
        <div className="notice-box mb-2 flex items-center gap-2">
          <span className="flex-1">实时事件连接中断，正在自动重连；历史事件已从持久记录补齐。</span>
          <Button variant="ghost" size="sm" onClick={onReconnect}>
            立即重连
          </Button>
        </div>
      ) : null}
      {firstPage.loading ? (
        <LoadingBlock label="正在加载事件…" />
      ) : firstPage.error ? (
        <ErrorBox error={firstPage.error} onRetry={firstPage.refetch} />
      ) : events.length === 0 ? (
        <EmptyState title="还没有此实例的事件记录" />
      ) : (
        <div>
          {[...events].reverse().map((event) => (
            <EventLine key={event.sequence} event={event} />
          ))}
        </div>
      )}
      {moreError ? <ErrorBox error={moreError} /> : null}
      {cursor ? (
        <div className="mt-4">
          <Button variant="ghost" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? '正在加载…' : '加载更多持久事件'}
          </Button>
        </div>
      ) : null}
    </Section>
  )
}

function MessagePanel({ runId, active }: { runId: string; active: boolean }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [report, setReport] = useState<string | null>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!text.trim() || busy) return
    setBusy(true)
    setError(null)
    setReport(null)
    try {
      const result = await runsApi.sendMessage(runId, text.trim())
      setText('')
      setReport(
        result.delivered
          ? '消息已存储并送达实例。'
          : '消息已存储；实例当前不在接收状态，将在其可读时读取。',
      )
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title="发送消息" aria-label="向实例发送消息">
      {active ? (
        <form onSubmit={submit}>
          <Field label="补充指令或上下文" htmlFor="run-message">
            <Textarea
              id="run-message"
              disabled={busy}
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          {error ? <ErrorBox error={error} /> : null}
          {report ? (
            <div className="ok-box" role="status">
              {report}
            </div>
          ) : null}
          <div className="mt-4 flex justify-end">
            <Button type="submit" disabled={!text.trim() || busy}>
              {busy ? '正在发送…' : '发送'}
            </Button>
          </div>
        </form>
      ) : (
        <EmptyState title="这次执行已经结束" hint="消息只能在执行期间发送。记录和交付留在任务页。" />
      )}
    </Section>
  )
}
