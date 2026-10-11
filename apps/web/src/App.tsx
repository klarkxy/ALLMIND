import { lazy, Suspense, useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { LayoutGroup, MotionConfig, motion } from 'motion/react'
import { sessionApi } from '@/api/client'
import { onSessionExpired } from '@/api/session'
import type { DispatchReason } from '@/api/types'
import { CommandPalette } from '@/components/CommandPalette'
import { CreateIssueDialog } from '@/components/CreateIssueDialog'
import { IconRail } from '@/components/IconRail'
import { ProjectCatalogProvider } from '@/components/ProjectCatalog'
import { SchedulerFeed } from '@/components/SchedulerFeed'
import { useToast } from '@/components/Toast'
import { EmptyState, LoadingBlock } from '@/components/ui'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSchedulerSnapshot } from '@/lib/useScheduler'
import { SetupPage } from '@/pages/SetupPage'
import { IssuesPage } from '@/pages/IssuesPage'
import { DispatchPage } from '@/pages/DispatchPage'
import { RunDetailPage } from '@/pages/RunDetailPage'

const IssueDetailPage = lazy(() => import('@/pages/IssueDetailPage').then((module) => ({ default: module.IssueDetailPage })))
import { ProfilesPage } from '@/pages/ProfilesPage'
import { ProfileDetailPage } from '@/pages/ProfileDetailPage'
import { SettingsPage } from '@/pages/SettingsPage'

const FEED_KEY = 'lachesis.feedCollapsed'

/** 看板图标徽标 = 「需要你」的任务数（由全局调度决策推导，不受分页影响）。 */
const ATTENTION_REASONS: ReadonlySet<DispatchReason> = new Set(['needs_input', 'review', 'failed', 'recovery'])

function Shell() {
  const location = useLocation()
  const navigate = useNavigate()
  const toast = useToast()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [feedOpen, setFeedOpen] = useState(() => {
    try {
      return localStorage.getItem(FEED_KEY) !== '1'
    } catch {
      return true
    }
  })

  const snapshot = useSchedulerSnapshot('')
  const needsYou = snapshot.data?.value.decisions.filter((decision) => ATTENTION_REASONS.has(decision.reason)).length ?? 0

  function toggleFeed() {
    setFeedOpen((open) => {
      try {
        localStorage.setItem(FEED_KEY, open ? '1' : '0')
      } catch {
        /* ignore */
      }
      return !open
    })
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 路由过渡：按顶层 section 分组的淡入+上移
  const section = location.pathname.split('/').filter(Boolean)[0] ?? 'issues'

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      <IconRail
        needsYou={needsYou}
        feedOpen={feedOpen}
        onPalette={() => setPaletteOpen(true)}
        onCreate={() => setCreateOpen(true)}
        onToggleFeed={toggleFeed}
      />
      <motion.div
        className="h-full shrink-0 overflow-hidden"
        initial={false}
        animate={{ width: feedOpen ? 380 : 0 }}
        transition={{ type: 'spring', stiffness: 380, damping: 36 }}
      >
        <SchedulerFeed onCollapse={toggleFeed} onCreate={() => setCreateOpen(true)} />
      </motion.div>
      <motion.main
        key={section}
        id="main"
        className="flex min-w-0 flex-1 flex-col overflow-y-auto"
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18, ease: 'easeOut' }}
      >
        <Routes>
          <Route path="/" element={<Navigate to="/issues" replace />} />
          <Route path="/issues" element={<IssuesPage />}>
            <Route
              path=":issueId"
              element={
                <Suspense fallback={null}>
                  <IssueDetailPage />
                </Suspense>
              }
            />
          </Route>
          <Route path="/dispatch" element={<DispatchPage />} />
          <Route path="/runs/:runId" element={<RunDetailPage />} />
          <Route path="/profiles" element={<ProfilesPage />} />
          <Route path="/profiles/:profileId" element={<ProfileDetailPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route
            path="*"
            element={
              <div className="mx-auto max-w-[1100px] px-5 py-5">
                <EmptyState title="页面不存在" hint="从左侧进入任务、执行配置、运行调度或设置。" />
              </div>
            }
          />
        </Routes>
      </motion.main>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} onCreate={() => setCreateOpen(true)} />
      <CreateIssueDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(issue) => {
          setCreateOpen(false)
          toast.notify('任务已创建')
          navigate(`/issues/${encodeURIComponent(issue.id)}?project=${encodeURIComponent(issue.projectId)}`)
        }}
      />
    </div>
  )
}

type SessionState = 'checking' | 'ready' | 'unpaired'

export default function App() {
  const [session, setSession] = useState<SessionState>('checking')

  useEffect(() => {
    let cancelled = false
    sessionApi
      .probe()
      .then((ok) => {
        if (!cancelled) setSession(ok ? 'ready' : 'unpaired')
      })
      .catch(() => {
        if (!cancelled) setSession('unpaired')
      })
    return onSessionExpired(() => {
      if (!cancelled) setSession('unpaired')
    })
  }, [])

  if (session === 'checking') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <LoadingBlock label="正在连接 Lachesis 服务…" />
      </div>
    )
  }

  if (session === 'unpaired') return <SetupPage onPaired={() => setSession('ready')} />

  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={300}>
        <ProjectCatalogProvider>
          <LayoutGroup>
            <Shell />
          </LayoutGroup>
        </ProjectCatalogProvider>
      </TooltipProvider>
    </MotionConfig>
  )
}
