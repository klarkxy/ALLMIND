import { useCallback, useEffect, useRef, useState } from 'react'
import { issuesApi } from '@/api/client'
import type { IssueListItem } from '@/api/types'

interface IssuePagesState {
  key: string
  issues: IssueListItem[] | null
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  error: unknown
}

const emptyState = (key: string): IssuePagesState => ({
  key, issues: null, nextCursor: null, loading: true, loadingMore: false, error: null,
})

/** Refresh the loaded page extent atomically, using fresh cursors for this resource. */
export function useIssuePages(projectId: string, status: string) {
  const key = JSON.stringify([projectId, status])
  const [state, setState] = useState(() => emptyState(key))
  const controls = useRef({ refresh: () => {}, loadMore: () => {} })

  useEffect(() => {
    let disposed = false
    let running = false
    let refreshQueued = false
    let moreQueued = false
    let loadedPages = 1
    let issues: IssueListItem[] | null = null
    let nextCursor: string | null = null

    async function load(append: boolean) {
      if (disposed) return
      if (running) {
        if (append) moreQueued = true
        else refreshQueued = true
        return
      }
      if (append && nextCursor === null) return
      running = true
      setState({ key, issues, nextCursor, loading: issues === null, loadingMore: append, error: null })
      try {
        let cursor = append ? nextCursor : null
        const items = new Map((append ? issues ?? [] : []).map((issue) => [issue.id, issue]))
        const pagesToFetch = append ? 1 : loadedPages
        let pagesFetched = 0
        do {
          const page = await issuesApi.list({ projectId: projectId || undefined, status: status || undefined, cursor })
          if (disposed) return
          for (const issue of page.items) items.set(issue.id, issue)
          cursor = page.nextCursor
          pagesFetched += 1
        } while (cursor !== null && pagesFetched < pagesToFetch)
        issues = [...items.values()]
        nextCursor = cursor
        loadedPages = append ? loadedPages + pagesFetched : pagesFetched
        setState({ key, issues, nextCursor, loading: false, loadingMore: false, error: null })
      } catch (error) {
        if (!disposed) setState({ key, issues, nextCursor, loading: false, loadingMore: false, error })
      } finally {
        running = false
        if (!disposed) {
          // Finish a refresh before appending; alternate if events keep arriving.
          if (moreQueued && !append) {
            moreQueued = false
            void load(true)
          } else if (refreshQueued) {
            refreshQueued = false
            void load(false)
          } else if (moreQueued) {
            moreQueued = false
            void load(true)
          }
        }
      }
    }

    controls.current = { refresh: () => void load(false), loadMore: () => void load(true) }
    void load(false)
    return () => { disposed = true }
  }, [key, projectId, status])

  const refresh = useCallback(() => controls.current.refresh(), [])
  const loadMore = useCallback(() => controls.current.loadMore(), [])
  return { ...(state.key === key ? state : emptyState(key)), refresh, loadMore }
}
