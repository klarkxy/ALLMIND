import { useMemo, useState, type FormEvent } from 'react'
import { healthApi, projectsApi, sessionApi, tokensApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import { getCsrfToken, getRequesterRef, setRequesterRef } from '@/api/session'
import type { AccessTokenInfo, CreatedToken } from '@/api/types'
import { PageHeader } from '@/components/PageHeader'
import { Section } from '@/components/Section'
import { useToast } from '@/components/Toast'
import { ErrorBox, Field, IdTag, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/lib/time'
import { StorageSettingsPanel } from './StorageSettingsPanel'

/** 令牌可授予的权限（与服务端逐条校验的权限名一致，按用途分组）。 */
const TOKEN_PERMISSION_GROUPS: { label: string; permissions: string[] }[] = [
  { label: '调度与项目控制', permissions: ['scheduler.read', 'project.control'] },
  { label: '项目与执行配置', permissions: ['project.read', 'profile.read'] },
  {
    label: '任务',
    permissions: ['issue.create', 'issue.read', 'issue.comment', 'issue.cancel', 'issue.retry', 'issue.accept', 'issue.rework', 'issue.evaluate'],
  },
  { label: '执行', permissions: ['run.read', 'run.message', 'question.answer'] },
  { label: '准备候选与写入', permissions: ['application.prepare', 'application.read', 'application.apply'] },
  { label: '事件与交付', permissions: ['events.read', 'delivery.read'] },
]

const PERMISSION_LABELS: Record<string, string> = {
  'scheduler.read': '查看调度', 'project.control': '暂停或恢复项目',
  'project.read': '查看项目', 'profile.read': '查看执行配置',
  'issue.create': '创建任务', 'issue.read': '查看任务', 'issue.comment': '追加补充',
  'issue.cancel': '取消任务', 'issue.retry': '重试任务', 'issue.accept': '验收交付',
  'issue.rework': '发回返工', 'issue.evaluate': '评价任务',
  'run.read': '查看执行记录', 'run.message': '发送执行消息', 'question.answer': '回答执行问题',
  'application.prepare': '准备写入候选', 'application.read': '查看候选', 'application.apply': '确认写入项目',
  'events.read': '查看事件', 'delivery.read': '查看交付与文件',
}

/** 小粒度的多选开关按钮（项目范围/权限范围）。 */
function ToggleChip({ pressed, onToggle, title, children }: { pressed: boolean; onToggle: () => void; title?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
      onClick={onToggle}
      className={cn(
        'rounded-full border px-2.5 py-1 text-[12px] transition-colors',
        pressed
          ? 'border-primary/60 bg-primary/15 text-[#a5a4fb]'
          : 'border-white/[0.08] bg-white/[0.03] text-muted-foreground hover:bg-white/[0.07] hover:text-foreground',
      )}
    >
      {children}
    </button>
  )
}

export function SettingsPage() {
  const toast = useToast()
  const health = useQuery(() => healthApi.get(), [])
  const [requester, setRequester] = useState(getRequesterRef())
  const hasCsrf = getCsrfToken() !== null

  function saveRequester(e: FormEvent) {
    e.preventDefault()
    const value = requester.trim()
    if (!value) return
    setRequesterRef(value)
    toast.notify('委托来源标识已保存')
  }

  return (
    <div className="mx-auto max-w-[760px] px-5 py-5">
      <PageHeader title="设置" description="浏览器会话、委托来源与服务信息。" />

      <Section title="浏览器会话" aria-label="浏览器会话">
        <dl className="kv">
          <dt>配对状态</dt>
          <dd>{hasCsrf ? '已连接，可以操作' : '可以查看数据，需要重新配对才能操作'}</dd>
        </dl>
        {!hasCsrf ? (
          <div className="notice-box mt-2">
            请重新配对此浏览器，恢复创建、保存等操作。
          </div>
        ) : null}
      </Section>

      <PairingPanel />

      <TokensPanel />

      <StorageSettingsPanel />

      <Section title="委托来源" aria-label="委托来源">
        <form onSubmit={saveRequester}>
          <Field
            label="来源标识"
            htmlFor="requester-ref"
            hint="创建任务时记下的来源，用来区分是人在操作，还是外部主代理。"
          >
            <Input
              id="requester-ref"
              className="font-mono text-[12px]"
              value={requester}
              onChange={(e) => setRequester(e.target.value)}
              required
            />
          </Field>
          <div className="mt-4">
            <Button type="submit" variant="secondary" disabled={!requester.trim()}>
              保存
            </Button>
          </div>
        </form>
      </Section>

      <Section title="服务信息" aria-label="服务信息">
        {health.loading ? (
          <LoadingBlock label="正在查询服务…" />
        ) : health.error ? (
          <ErrorBox error={health.error} onRetry={health.refetch} />
        ) : (
          <dl className="kv">
            <dt>就绪状态</dt>
            <dd>{health.data?.status === 'ok' ? '可用' : (health.data?.status ?? '未知')}</dd>
            <dt>运行时版本</dt>
            <dd className="mono">{health.data?.runtimeVersion ?? '服务未上报'}</dd>
          </dl>
        )}
      </Section>
    </div>
  )
}

// ---------- 添加另一台浏览器 ----------

function PairingPanel() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [code, setCode] = useState<string | null>(null)

  async function generate() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await sessionApi.issuePairingCode()
      setCode(result.code)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title="添加另一台浏览器" aria-label="添加另一台浏览器">
      <p className="muted small" style={{ marginTop: 0 }}>
        生成一次性配对码，在另一台浏览器打开本服务的相同地址，于配对页输入该码完成配对。
        配对码只能使用一次；生成新码会使之前未使用的配对码失效。
      </p>
      {error ? <ErrorBox error={error} /> : null}
      {code ? (
        <div className="ok-box" role="status" style={{ marginBottom: 10 }}>
          <div style={{ marginBottom: 6 }}>请在另一台浏览器的配对页输入此码：</div>
          <div className="mono" style={{ fontSize: 18, letterSpacing: 2, userSelect: 'all' }}>
            {code}
          </div>
        </div>
      ) : null}
      <div className="mt-4">
        <Button variant="secondary" onClick={() => void generate()} disabled={busy}>
          {busy ? '正在生成…' : code ? '重新生成配对码' : '生成配对码'}
        </Button>
      </div>
    </Section>
  )
}

// ---------- HTTP 访问令牌 ----------

function toggleIn(set: Set<string>, value: string): Set<string> {
  const next = new Set(set)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function TokensPanel() {
  const toast = useToast()
  const tokens = useQuery(() => tokensApi.list(), [])
  const projects = useQuery(() => projectsApi.list(), [])
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set())
  const [selectedPermissions, setSelectedPermissions] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<unknown>(null)
  const [created, setCreated] = useState<CreatedToken | null>(null)
  const [copied, setCopied] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState<unknown>(null)

  const projectNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects.data?.items ?? []) map.set(project.id, project.name)
    return map
  }, [projects.data])

  async function create(e: FormEvent) {
    e.preventDefault()
    if (creating || selectedProjects.size === 0 || selectedPermissions.size === 0) return
    setCreating(true)
    setCreateError(null)
    setCreated(null)
    setCopied(false)
    try {
      const token = await tokensApi.create({
        projectIds: [...selectedProjects],
        permissions: [...selectedPermissions],
      })
      setCreated(token)
      setSelectedProjects(new Set())
      setSelectedPermissions(new Set())
      tokens.refetch()
    } catch (err) {
      setCreateError(err)
    } finally {
      setCreating(false)
    }
  }

  async function copySecret() {
    if (!created) return
    try {
      await navigator.clipboard.writeText(created.token)
      setCopied(true)
    } catch {
      toast.notifyError('自动复制失败，请手动选中密钥复制。')
    }
  }

  async function revoke(token: AccessTokenInfo) {
    if (revokingId) return
    if (!window.confirm(`确认吊销令牌 ${token.id}？使用该令牌的客户端会立即失去访问权限。`)) return
    setRevokingId(token.id)
    setRevokeError(null)
    try {
      await tokensApi.revoke(token.id)
      toast.notify('令牌已吊销')
      tokens.refetch()
    } catch (err) {
      setRevokeError(err)
    } finally {
      setRevokingId(null)
    }
  }

  return (
    <Section title="访问令牌" count={tokens.data?.items.length ?? 0} aria-label="HTTP 访问令牌">
      <p className="muted small" style={{ marginTop: 0 }}>
        让外部客户端通过本机 HTTP `/api/v1` 访问指定项目。请求使用
        `Authorization: Bearer`，并受所选项目和操作权限约束。
        仅本机浏览器会话可以管理令牌；密钥只在创建时显示一次，服务端不保存明文。
      </p>

      {tokens.loading ? (
        <LoadingBlock label="正在加载令牌…" />
      ) : tokens.error ? (
        <ErrorBox error={tokens.error} onRetry={tokens.refetch} />
      ) : tokens.data && tokens.data.items.length > 0 ? (
        <ul className="list-plain" style={{ marginBottom: 12 }}>
          {tokens.data.items.map((token) => (
            <li key={token.id}>
              <div className="flex flex-wrap items-center gap-2">
                <IdTag value={token.id} />
                <span className="muted small">创建于 {formatDateTime(new Date(token.createdAt).toISOString())}</span>
                <span className="ml-auto">
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => void revoke(token)}
                    disabled={revokingId === token.id}
                  >
                    {revokingId === token.id ? '正在吊销…' : '吊销'}
                  </Button>
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-tertiary-foreground">
                项目：
                {token.projectIds.map((id) => (
                  <span key={id} className="pill">
                    {projectNames.get(id) ?? id}
                  </span>
                ))}
              </div>
              <div className="mt-1 text-[11.5px] text-tertiary-foreground">
                {token.permissions.map((permission) => PERMISSION_LABELS[permission] ?? permission).join(' · ')}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">还没有令牌。在下方为外部客户端创建项目范围的访问令牌。</p>
      )}
      {revokeError ? <ErrorBox error={revokeError} /> : null}

      <hr className="divider" />
      <h3 className="mb-1.5 text-[12px] font-medium text-muted-foreground">
        创建令牌
      </h3>
      {created ? (
        <div className="ok-box" role="status" style={{ marginBottom: 10 }}>
          <div style={{ marginBottom: 6 }}>令牌已创建。密钥仅此一次显示，请立即复制并妥善保存：</div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              readOnly
              className="min-w-[220px] flex-1 font-mono text-[12px]"
              value={created.token}
              aria-label="新令牌密钥"
              onFocus={(e) => e.target.select()}
            />
            <Button size="sm" variant="secondary" onClick={() => void copySecret()}>
              {copied ? '已复制' : '复制'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
              我已保存
            </Button>
          </div>
        </div>
      ) : null}
      <form onSubmit={create}>
        <Field label="项目范围" hint="令牌只能访问选中的项目。">
          {projects.data && projects.data.items.length === 0 ? (
            <p className="muted small">还没有项目。请先在任务页创建项目。</p>
          ) : (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="选择项目范围">
              {(projects.data?.items ?? []).map((project) => (
                <ToggleChip
                  key={project.id}
                  pressed={selectedProjects.has(project.id)}
                  onToggle={() => setSelectedProjects((prev) => toggleIn(prev, project.id))}
                >
                  {project.name}
                </ToggleChip>
              ))}
            </div>
          )}
        </Field>
        <Field label="权限范围" hint="仅授予客户端实际需要的最小权限。">
          <div className="grid gap-1.5">
            {TOKEN_PERMISSION_GROUPS.map((group) => (
              <div key={group.label}>
                <div className="muted small" style={{ marginBottom: 3 }}>
                  {group.label}
                </div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label={`权限：${group.label}`}>
                  {group.permissions.map((permission) => (
                    <ToggleChip
                      key={permission}
                      title={permission}
                      pressed={selectedPermissions.has(permission)}
                      onToggle={() => setSelectedPermissions((prev) => toggleIn(prev, permission))}
                    >
                      {PERMISSION_LABELS[permission] ?? permission}
                    </ToggleChip>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Field>
        {createError ? <ErrorBox error={createError} /> : null}
        <div className="mt-4 flex justify-end">
          <Button
            type="submit"
            disabled={creating || selectedProjects.size === 0 || selectedPermissions.size === 0}
          >
            {creating ? '正在创建…' : '创建令牌'}
          </Button>
        </div>
      </form>
    </Section>
  )
}
