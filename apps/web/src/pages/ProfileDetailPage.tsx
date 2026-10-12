import { useState } from 'react'
import { DEFAULT_HARNESS_ID, getHarness } from '@lachesis/contracts'
import { Link, useParams } from 'react-router-dom'
import { isConflict, profilesApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import type { Profile } from '@/api/types'
import { Avatar } from '@/components/Avatar'
import { PageHeader } from '@/components/PageHeader'
import { Section } from '@/components/Section'
import { useToast } from '@/components/Toast'
import { EmptyState, ErrorBox, IdTag, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { ProfileFormDialog } from '@/pages/ProfileFormDialog'
import { formatDateTime } from '@/lib/time'

export function ProfileDetailPage() {
  const { profileId = '' } = useParams()
  const toast = useToast()
  // 契约未提供 GET /profiles/:id，单条 Profile 由列表取得（见交付报告 API 缺口）
  const listQuery = useQuery(() => profilesApi.list(), [])
  const historyQuery = useQuery(() => profilesApi.history(profileId), [profileId])

  const [dialog, setDialog] = useState<'edit' | 'copy' | null>(null)
  const [busy, setBusy] = useState(false)

  const profile = listQuery.data?.items.find((p) => p.id === profileId) ?? null

  async function toggleDisabled() {
    if (!profile || busy) return
    setBusy(true)
    try {
      await profilesApi.update(profile.id, { disabled: !profile.disabled }, profile.revision)
      toast.notify(profile.disabled ? '执行配置已启用' : '执行配置已停用')
      listQuery.refetch()
    } catch (err) {
      if (isConflict(err)) {
        toast.notifyError('这份执行配置已被别处修改，已刷新。')
        listQuery.refetch()
      } else {
        toast.notifyError(err instanceof Error ? err.message : '操作失败')
      }
    } finally {
      setBusy(false)
    }
  }

  if (listQuery.loading) {
    return (
      <div className="mx-auto max-w-[1100px] px-5 py-5">
        <LoadingBlock label="正在加载执行配置…" />
      </div>
    )
  }
  if (listQuery.error) {
    return (
      <div className="mx-auto max-w-[1100px] px-5 py-5">
        <ErrorBox error={listQuery.error} onRetry={listQuery.refetch} />
      </div>
    )
  }
  if (!profile) {
    return (
      <div className="mx-auto max-w-[1100px] px-5 py-5">
        <EmptyState
          title="找不到这份执行配置"
          hint="它可能已被删除，或当前会话无权查看。"
          action={
            <Button asChild variant="secondary">
              <Link to="/profiles">返回执行配置</Link>
            </Button>
          }
        />
      </div>
    )
  }

  const history = historyQuery.data ?? []
  const harness = getHarness(profile.harnessId)
  const isDsh = profile.harnessId === DEFAULT_HARNESS_ID
  let config: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(profile.configJson)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>
  } catch { /* Historical malformed configuration remains visible through its metadata. */ }
  const command = Array.isArray(config.command) && config.command.every((part) => typeof part === 'string')
    ? config.command as string[] : null

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-5">
      <PageHeader
        title={
          <span className="flex items-center gap-3.5">
            <Avatar presetId={profile.avatarPresetId} size={40} label={profile.name} />
            <span className="min-w-0">
              <span className="block truncate">{profile.name}</span>
              <span className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] font-normal text-tertiary-foreground">
                <IdTag value={profile.id} />
                <span className="mono">修订 r{profile.revision}</span>
                <span>创建于 {formatDateTime(profile.createdAt)}</span>
                {profile.disabled ? <span className="pill">已停用</span> : null}
              </span>
            </span>
          </span>
        }
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => setDialog('edit')}>
              编辑
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setDialog('copy')}>
              复制
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void toggleDisabled()} disabled={busy}>
              {profile.disabled ? '启用' : '停用'}
            </Button>
          </>
        }
      />

      <div className="grid gap-3.5 lg:grid-cols-2">
        <div>
          <Section title="行为配置" aria-label="行为配置">
            <dl className="kv">
              <dt>执行器</dt>
              <dd>{harness?.name ?? `不支持：${profile.harnessId}`}</dd>
              {isDsh ? <>
                <dt>供应商引用</dt>
                <dd className="mono">{profile.providerRef}</dd>
              </> : null}
              <dt>模型</dt>
              <dd className="mono">{profile.modelId || (isDsh ? '未记录' : 'CLI 默认')}</dd>
              <dt>思考强度</dt>
              <dd className="mono">{profile.reasoningEffort ?? (isDsh ? '供应商默认' : 'CLI 默认')}</dd>
              <dt>执行边界</dt>
              <dd>{harness && !isDsh ? '受信任的本机（trusted-host）'
                : config.boundaryMode === 'native-tools' ? '原生工具隔离（本机运行时受信任）'
                : config.boundaryMode === 'whole-range' ? '整进程隔离' : '配置未记录'}</dd>
              {!isDsh && command ? <>
                <dt>自定义命令</dt>
                <dd className="mono break-all">{command.map((part) => JSON.stringify(part)).join(' ')}</dd>
              </> : null}
            </dl>
            <p className="muted small mb-0">
              修改配置会产生新的修订，此后领取的实例使用新配置；已领取的实例保留各自冻结的配置。
            </p>
            {harness && !isDsh ? (
              <p className="muted small">复用已安装 CLI 的本机登录。工作目录独立、进程由 Lachesis 管理；CLI 保留本机权限。</p>
            ) : null}
            {harness && ['agy', 'codex'].includes(harness.protocol) ? <p className="muted small">{harness.name} 仅支持有界无人值守执行。</p> : null}
          </Section>

          <Section title="履历" count={history.length} aria-label="评价履历">
            {historyQuery.loading ? (
              <LoadingBlock label="正在加载履历…" />
            ) : historyQuery.error ? (
              <ErrorBox error={historyQuery.error} onRetry={historyQuery.refetch} />
            ) : history.length === 0 ? (
              <p className="muted small">
                还没有评价。任务被评价后，这里按每一版配置显示平均分和已评任务数。没打分的任务不会计入。
              </p>
            ) : (
              <>
                <ul className="list-plain">
                  {[...history].reverse().map((entry) => (
                    <li key={entry.revision}>
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="mono">修订 r{entry.revision}</span>
                        {entry.revision === profile.revision ? <span className="pill pill-strong">当前配置</span> : null}
                        <span className="ml-auto">
                          {entry.evaluatedCount > 0 && entry.averageScore !== null ? (
                            <>
                              <strong>{entry.averageScore.toFixed(1)}</strong>
                              <span className="muted small"> / 5 · {entry.evaluatedCount} 张已评任务</span>
                            </>
                          ) : (
                            <span className="muted small">尚无有效评价</span>
                          )}
                        </span>
                      </div>
                      {entry.issueIds.length > 0 ? (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-tertiary-foreground">
                          来自这些任务：
                          {entry.issueIds.map((issueId) => (
                            <Link key={issueId} to={`/issues/${encodeURIComponent(issueId)}`}>
                              <IdTag value={issueId} />
                            </Link>
                          ))}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="muted small mb-0">
                  平均分是已评任务的简单平均，每张任务只计最新的有效评价，并能回到那张任务。
                </p>
              </>
            )}
          </Section>
        </div>

        <div>
          <Section title="和任务的关系" aria-label="使用说明">
            <p className="muted small">
              同一份执行配置可以同时跑多个执行，头像和当时冻结的配置都一样，彼此不会混。
              从任务页进入某一次执行；上面的履历也能回到对应任务。
            </p>
            <p className="muted small mb-0">
              停用后，新任务不能再选它。已经在跑的执行不受影响。
            </p>
          </Section>
        </div>
      </div>

      <ProfileFormDialog
        open={dialog === 'edit'}
        onClose={() => setDialog(null)}
        mode="edit"
        profile={profile}
        onSaved={() => {
          setDialog(null)
          listQuery.refetch()
          historyQuery.refetch()
        }}
      />
      <ProfileFormDialog
        open={dialog === 'copy'}
        onClose={() => setDialog(null)}
        mode="copy"
        profile={profile}
        onSaved={() => {
          setDialog(null)
          toast.notify('已创建副本')
        }}
      />
    </div>
  )
}
