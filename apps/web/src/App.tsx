import { lazy, Suspense, useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { LayoutGroup, MotionConfig, motion } from 'motion/react'
import { ApiError, sessionApi } from '@/api/client'
import type { DispatchReason } from '@/api/types'
import { CommandPalette } from '@/components/CommandPalette'
import { CreateIssueDialog } from '@/components/CreateIssueDialog'
import { IconRail } from '@/components/IconRail'
import { ProjectCatalogProvider } from '@/components/ProjectCatalog'
import { SchedulerFeed } from '@/components/SchedulerFeed'
import { useToast } from '@/components/Toast'
import { EmptyState, LoadingBlock } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSchedulerSnapshot } from '@/lib/useScheduler'
import { IssuesPage } from '@/pages/IssuesPage'
import { DispatchPage } from '@/pages/DispatchPage'
import { RunDetailPage } from '@/pages/RunDetailPage'

const IssueDetailPage = lazy(() => import('@/pages/IssueDetailPage').then((module) => ({ default: module.IssueDetailPage })))
import { ProfilesPage } from '@/pages/ProfilesPage'
import { ProfileDetailPage } from '@/pages/ProfileDetailPage'
import { SettingsPage } from '@/pages/SettingsPage'

const FEED_KEY = 'allmind.feedCollapsed'
const NARROW_LAYOUT = '(max-width: 1023px)'

/** 看板图标徽标 = 「需要你」的任务数（由全局调度决策推导，不受分页影响）。 */
const ATTENTION_REASONS: ReadonlySet<DispatchReason> = new Set(['needs_input', 'review', 'failed', 'recovery'])

function Shell() {
  const location = useLocation()
  const navigate = useNavigate()
  const toast = useToast()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_LAYOUT).matches)
  const [mobileFeedOpen, setMobileFeedOpen] = useState(false)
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
    if (narrow) {
      setMobileFeedOpen((open) => !open)
      return
    }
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
    const media = window.matchMedia(NARROW_LAYOUT)
    const update = () => {
      setNarrow(media.matches)
      setMobileFeedOpen(false)
    }
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => { setMobileFeedOpen(false) }, [location.pathname, location.search])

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
        feedOpen={narrow ? mobileFeedOpen : feedOpen}
        feedPanelId={narrow ? 'scheduler-feed-mobile' : 'scheduler-feed'}
        onPalette={() => setPaletteOpen(true)}
        onCreate={() => setCreateOpen(true)}
        onToggleFeed={toggleFeed}
      />
      {!narrow ? <motion.div
        id="scheduler-feed"
        className="h-full shrink-0 overflow-hidden"
        initial={false}
        animate={{ width: feedOpen ? 380 : 0 }}
        transition={{ type: 'spring', stiffness: 380, damping: 36 }}
      >
        {feedOpen ? <SchedulerFeed onCollapse={toggleFeed} onCreate={() => setCreateOpen(true)} /> : null}
      </motion.div> : null}
      <Dialog open={narrow && mobileFeedOpen} onOpenChange={setMobileFeedOpen}>
        <DialogContent
          id="scheduler-feed-mobile"
          className="h-[90dvh] max-w-[380px] overflow-hidden p-0"
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            document.getElementById('scheduler-feed-toggle')?.focus()
          }}
        >
          <DialogTitle className="sr-only">调度动态</DialogTitle>
          <DialogDescription className="sr-only">查看任务事件与调度决策。</DialogDescription>
          <SchedulerFeed onCollapse={() => setMobileFeedOpen(false)} onCreate={() => { setMobileFeedOpen(false); setCreateOpen(true) }} />
        </DialogContent>
      </Dialog>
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

type SessionState = 'checking' | 'ready' | 'unreachable' | 'denied'

export default function App() {
  const [session, setSession] = useState<SessionState>('checking')
  const [denial, setDenial] = useState<string>('')

  const probe = () => {
    setSession('checking')
    sessionApi
      .probe()
      .then(() => setSession('ready'))
      .catch((error) => {
        if (error instanceof ApiError && error.status === 0) {
          setSession('unreachable')
        } else {
          setDenial(error instanceof ApiError ? error.message : '无法访问本机 ALLMIND 服务。')
          setSession('denied')
        }
      })
  }

  useEffect(probe, [])

  if (session === 'checking') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <LoadingBlock label="正在连接 ALLMIND 服务…" />
      </div>
    )
  }

  if (session === 'unreachable') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <EmptyState
          title="无法连接 ALLMIND 服务"
          hint="请确认服务已在本机启动后重试。"
          action={
            <Button variant="secondary" onClick={probe}>
              重试
            </Button>
          }
        />
      </div>
    )
  }

  if (session === 'denied') {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <EmptyState
          title="本机访问被拒绝"
          hint={`${denial} 请通过本机回环地址（http://127.0.0.1 或 http://localhost）打开本页面。`}
          action={
            <Button variant="secondary" onClick={probe}>
              重试
            </Button>
          }
        />
      </div>
    )
  }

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
