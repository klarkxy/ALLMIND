import { useState } from 'react'
import { DEFAULT_HARNESS_ID, getHarness } from '@lachesis/contracts'
import { Link } from 'react-router-dom'
import { profilesApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import { Avatar } from '@/components/Avatar'
import { PageHeader } from '@/components/PageHeader'
import { EmptyState, ErrorBox, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { ProfileFormDialog } from '@/pages/ProfileFormDialog'
import { timeAgo } from '@/lib/time'

export function ProfilesPage() {
  const query = useQuery(() => profilesApi.list(), [])
  const [createOpen, setCreateOpen] = useState(false)

  const profiles = query.data?.items ?? []
  const enabled = profiles.filter((p) => !p.disabled)

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-5">
      <PageHeader
        title="执行配置"
        description="谁来做任务：执行器、模型和思考强度。同一份配置可以同时跑多个执行，头像保持不变。"
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            新建执行配置
          </Button>
        }
      />

      {query.error ? <ErrorBox error={query.error} onRetry={query.refetch} /> : null}
      {query.loading ? (
        <LoadingBlock label="正在加载执行配置…" />
      ) : profiles.length === 0 ? (
        <EmptyState
          title="还没有执行配置"
          hint="执行配置决定任务用哪个模型。创建一份之后，就可以在任务里指定它。"
          action={
            <Button onClick={() => setCreateOpen(true)}>
              新建执行配置
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {profiles.map((profile) => (
            <Link
              key={profile.id}
              className="rounded-xl border border-white/[0.04] bg-card p-4 transition-colors hover:bg-[#222226]"
              to={`/profiles/${encodeURIComponent(profile.id)}`}
            >
              <div className="flex items-center gap-2.5">
                <Avatar presetId={profile.avatarPresetId} size={36} label={profile.name} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-semibold text-foreground">{profile.name}</div>
                  <div className="mt-0.5 truncate text-[11px] text-tertiary-foreground">
                    {getHarness(profile.harnessId)?.name ?? `不支持：${profile.harnessId}`} / {profile.harnessId === DEFAULT_HARNESS_ID ? `${profile.providerRef} / ${profile.modelId}` : profile.modelId || 'CLI 默认'}
                  </div>
                </div>
                {profile.disabled ? <span className="pill">已停用</span> : <span className="pill pill-strong">可用</span>}
              </div>
              <div className="mt-2.5 flex items-center gap-3 text-[11.5px] text-tertiary-foreground">
                <span>{profile.reasoningEffort ? `思考强度 ${profile.reasoningEffort}` : '思考强度默认'}</span>
                <span className="mono muted">修订 r{profile.revision}</span>
                <span className="ml-auto">{timeAgo(profile.createdAt)}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
      {profiles.length > 0 && enabled.length === 0 ? (
        <div className="notice-box mt-3">
          执行配置都停用了，新任务不能指定它们。启用一份或新建一份后再使用。
        </div>
      ) : null}

      <ProfileFormDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        mode="create"
        onSaved={() => {
          setCreateOpen(false)
          query.refetch()
        }}
      />
    </div>
  )
}
