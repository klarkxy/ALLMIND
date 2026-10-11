import { useCallback, useEffect, useRef, useState } from 'react'
import { schedulerApi } from '@/api/client'
import type { SchedulerSnapshot } from '@/api/types'

/**
 * 调度快照轮询：每 5s 刷新一次；refetch() 立即重取。
 * 切换 projectId 时旧数据丢弃（filter 不匹配视为 loading）。
 */
export function useSchedulerSnapshot(projectId: string) {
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
