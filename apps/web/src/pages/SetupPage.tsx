import { useState, type FormEvent } from 'react'
import { sessionApi } from '@/api/client'
import { setCsrfToken } from '@/api/session'
import { BrandMark, ErrorBox } from '@/components/ui'
import { describeError } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

/**
 * 初次浏览器配对：操作员在运行 Lachesis 服务的本机上取得一次性设置码，
 * 在此完成配对。成功后服务端写入 HttpOnly Cookie，页面保存 CSRF 令牌。
 */
export function SetupPage({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!code.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await sessionApi.pair(code.trim())
      setCsrfToken(result.csrfToken)
      onPaired()
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }

  const { message } = error ? describeError(error) : { message: '' }

  return (
    <div className="setup-wrap">
      <div className="setup-panel">
        <div className="setup-brand">
          <BrandMark size={36} />
          <div>
            <div className="brand-name" style={{ fontSize: 20 }}>Lachesis</div>
            <div className="muted small">工单执行管理 · 初次配对</div>
          </div>
        </div>
        <div className="rounded-xl border border-white/[0.04] bg-card p-5">
          <h1 className="mb-2.5 text-[11px] font-medium tracking-[0.04em] text-tertiary-foreground">配对此浏览器</h1>
          <p className="muted small" style={{ marginTop: 0 }}>
            请复制启动服务时本机终端显示的一次性设置码，并在此处输入。
            每次启动都会生成新码；找不到码时，请重启服务。
          </p>
          <form onSubmit={submit}>
            <div className="mb-3">
              <label className="mb-1.5 block text-[12px] font-medium text-muted-foreground" htmlFor="setup-code">
                一次性设置码
              </label>
              <Input
                id="setup-code"
                className="font-mono text-[13px]"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="off"
                autoFocus
                disabled={busy}
                placeholder="粘贴终端中的 16 位设置码"
              />
            </div>
            {error ? <ErrorBox error={error} /> : null}
            <div className="mt-4 flex justify-end">
              <Button type="submit" disabled={busy || !code.trim()}>
                {busy ? '正在配对…' : '完成配对'}
              </Button>
            </div>
          </form>
        </div>
        {message ? null : (
          <p className="muted small" style={{ textAlign: 'center', marginTop: 14 }}>
            设置码只能使用一次，请勿分享给他人。
          </p>
        )}
      </div>
    </div>
  )
}
