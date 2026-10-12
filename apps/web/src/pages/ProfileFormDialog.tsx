import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { DEFAULT_HARNESS_ID, HARNESSES, getHarness, type ExecutionBoundaryMode } from '@lachesis/contracts'
import { isConflict, profilesApi, type ProfileCapabilities } from '@/api/client'
import type { Profile } from '@/api/types'
import { Avatar } from '@/components/Avatar'
import { AVATAR_PRESETS, DEFAULT_AVATAR_ID, findPreset } from '@/components/avatars'
import { Dialog } from '@/components/Dialog'
import { useToast } from '@/components/Toast'
import { ErrorBox, Field } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

/**
 * Profile 表单（新建 / 编辑 / 复制）。
 * 保存模型路由和明确的执行边界；
 * 名称与头像为展示元数据，不携带 persona、技能或岗位设定。
 */
function savedConfig(profile?: Profile): Record<string, unknown> {
  if (!profile) return {}
  try {
    const value: unknown = JSON.parse(profile.configJson)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

export function ProfileFormDialog({
  open,
  onClose,
  mode,
  profile,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  /** create=新建；edit=编辑（带 expectedRevision）；copy=以现有配置为底稿新建 */
  mode: 'create' | 'edit' | 'copy'
  profile?: Profile
  onSaved: (profile: Profile) => void
}) {
  const toast = useToast()
  const [name, setName] = useState('')
  const [avatarPresetId, setAvatarPresetId] = useState(DEFAULT_AVATAR_ID)
  const [providerRef, setProviderRef] = useState('')
  const [modelId, setModelId] = useState('')
  const [effort, setEffort] = useState('')
  const [harnessId, setHarnessId] = useState(DEFAULT_HARNESS_ID)
  const [executable, setExecutable] = useState('')
  const [boundaryMode, setBoundaryMode] = useState<ExecutionBoundaryMode>('native-tools')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [capabilities, setCapabilities] = useState<ProfileCapabilities | null>(null)
  const [capabilityError, setCapabilityError] = useState<unknown>(null)
  const [checking, setChecking] = useState(false)
  const probeSerial = useRef(0)
  const id = useId()
  const formId = `${id}-form`

  useEffect(() => {
    probeSerial.current += 1
    if (open) {
      const config = savedConfig(profile)
      const selectedHarness = mode === 'create' ? DEFAULT_HARNESS_ID : profile?.harnessId ?? DEFAULT_HARNESS_ID
      setHarnessId(selectedHarness)
      setExecutable(Array.isArray(config.command) && typeof config.command[0] === 'string' ? config.command[0] : '')
      setName(mode === 'edit' ? (profile?.name ?? '') : mode === 'copy' ? `${profile?.name ?? ''} 副本` : '')
      setAvatarPresetId(findPreset(profile?.avatarPresetId).id)
      setProviderRef(profile?.providerRef ?? '')
      setModelId(profile?.modelId ?? '')
      setEffort(profile?.reasoningEffort ?? '')
      setBoundaryMode(selectedHarness !== DEFAULT_HARNESS_ID ? 'trusted-host'
        : mode === 'create' || config.boundaryMode === 'native-tools' ? 'native-tools' : 'whole-range')
      setError(null)
      setCapabilities(null)
      setCapabilityError(null)
      setChecking(false)
    }
  }, [open, mode, profile])

  const harness = getHarness(harnessId)
  const isDsh = harnessId === DEFAULT_HARNESS_ID
  const defaultLabel = isDsh ? '供应商默认' : 'CLI 默认'
  const knownEffort = effort === '' || capabilities?.reasoningOptions.some((option) => option.value === effort) === true
  const valid = Boolean(name.trim() && harness && knownEffort && (!isDsh || (providerRef.trim() && modelId.trim())))
  const title = mode === 'edit' ? '编辑执行配置' : mode === 'copy' ? '复制执行配置' : '新建执行配置'

  function clearProbe() {
    probeSerial.current += 1
    setEffort('')
    setCapabilities(null)
    setCapabilityError(null)
    setChecking(false)
  }

  function changeHarness(value: string) {
    setHarnessId(value)
    setProviderRef('')
    setModelId('')
    setExecutable('')
    setBoundaryMode(value === DEFAULT_HARNESS_ID ? 'native-tools' : 'trusted-host')
    clearProbe()
    setError(null)
  }

  function changeRoute(field: 'provider' | 'model', value: string) {
    if (field === 'provider') setProviderRef(value)
    else setModelId(value)
    clearProbe()
  }

  function buildConfig(): Record<string, unknown> {
    const saved = savedConfig(profile)
    const config: Record<string, unknown> = profile?.harnessId === harnessId ? { ...saved } : {
      ...(saved.maxAttendance === undefined ? {} : { maxAttendance: saved.maxAttendance }),
      ...(saved.maxAccessMode === undefined ? {} : { maxAccessMode: saved.maxAccessMode }),
    }
    config.boundaryMode = isDsh ? boundaryMode : 'trusted-host'
    config.providerRef = isDsh ? providerRef.trim() : harness?.agent
    config.modelId = modelId.trim()
    config.reasoningEffort = effort.trim() || null
    if (!isDsh) {
      if (!modelId.trim()) delete config.modelId
      if (!effort.trim()) delete config.reasoningEffort
      const savedExecutable = Array.isArray(saved.command) && typeof saved.command[0] === 'string' ? saved.command[0] : ''
      if (profile?.harnessId !== harnessId || executable.trim() !== savedExecutable) {
        if (executable.trim() && harness) config.command = [executable.trim(), ...harness.command.slice(1)]
        else delete config.command
      }
    }
    return config
  }

  async function checkCapabilities() {
    const provider = isDsh ? providerRef.trim() : harness?.agent ?? ''
    const model = modelId.trim()
    if (!harness || !provider || (isDsh && !model) || checking) return
    const serial = ++probeSerial.current
    setChecking(true)
    setCapabilityError(null)
    try {
      const probeConfig = buildConfig()
      delete probeConfig.reasoningEffort
      const result = await profilesApi.capabilities(provider, model, boundaryMode, harnessId, JSON.stringify(probeConfig))
      if (serial === probeSerial.current) setCapabilities(result)
    } catch (err) {
      if (serial === probeSerial.current) setCapabilityError(err)
    } finally {
      if (serial === probeSerial.current) setChecking(false)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    const body = {
      name: name.trim(),
      avatarPresetId,
      harnessId,
      providerRef: isDsh ? providerRef.trim() : harness!.agent,
      modelId: modelId.trim(),
      reasoningEffort: effort.trim() === '' ? null : effort.trim(),
      configJson: JSON.stringify(buildConfig()),
    }
    try {
      const saved =
        mode === 'edit' && profile
          ? await profilesApi.update(profile.id, body, profile.revision)
          : await profilesApi.create(body)
      toast.notify(mode === 'edit' ? '执行配置已保存' : '执行配置已创建')
      onSaved(saved)
    } catch (err) {
      if (isConflict(err)) {
        setError(new Error('这份执行配置已被别处修改。请关闭对话框，刷新后再试。'))
      } else {
        setError(err)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      busy={busy}
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} disabled={!valid || busy}>
            {busy ? '正在保存…' : mode === 'edit' ? '保存修改' : '创建执行配置'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} id={formId} className="max-h-[62vh] overflow-y-auto">
        <Field label="名称" htmlFor={`${id}-name`}>
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={60}
            placeholder="例如 白露"
          />
        </Field>
        <Field label="头像" hint="头像只用来辨认。同一份执行配置的每次执行都用这张头像，不代表能力不同。">
          <div className="grid grid-cols-3 gap-2 min-[360px]:grid-cols-4 sm:grid-cols-5" role="group" aria-label="选择头像预设">
            {AVATAR_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                aria-label={preset.name}
                aria-pressed={avatarPresetId === preset.id}
                disabled={busy}
                onClick={() => setAvatarPresetId(preset.id)}
                className={cn(
                  'flex min-w-0 flex-col items-center gap-1 rounded-xl border px-2 py-2 text-[11px] transition-colors',
                  avatarPresetId === preset.id
                    ? 'border-primary/60 bg-primary/10 text-foreground'
                    : 'border-white/[0.06] bg-white/[0.03] text-tertiary-foreground hover:bg-white/[0.06]',
                )}
              >
                <Avatar presetId={preset.id} size={48} label={preset.name} />
                {preset.name}
              </button>
            ))}
          </div>
        </Field>
        <Field label="执行器" htmlFor={`${id}-harness`}>
          <Select value={harnessId} onValueChange={changeHarness} disabled={busy}>
            <SelectTrigger id={`${id}-harness`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {!harness ? <SelectItem value={harnessId} disabled>不支持：{harnessId}</SelectItem> : null}
              {HARNESSES.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
            </SelectContent>
          </Select>
          {!harness ? <p className="muted small" role="status">此历史执行器当前不受支持。选择受支持的执行器后才能保存。</p> : null}
        </Field>
        {isDsh ? <Field
          label="供应商引用"
          htmlFor={`${id}-provider`}
          hint="dsh ACP 中已配置的供应商标识；不在此填写凭据。"
        >
          <Input
            id={`${id}-provider`}
            className="font-mono text-[12px]"
            value={providerRef}
            onChange={(e) => changeRoute('provider', e.target.value)}
            required
            disabled={busy}
            placeholder="例如 deepseek-official"
          />
        </Field> : null}
        <Field label={isDsh ? '模型' : '模型（可选）'} htmlFor={`${id}-model`}
          hint={isDsh ? undefined : '填写此 CLI 原生模型标识；留空使用已安装 CLI 的默认模型。'}>
          <Input
            id={`${id}-model`}
            className="font-mono text-[12px]"
            value={modelId}
            onChange={(e) => changeRoute('model', e.target.value)}
            required={isDsh}
            disabled={busy || !harness}
            placeholder={isDsh ? '例如 deepseek-v4-flash' : '留空使用 CLI 默认'}
          />
        </Field>
        {!isDsh && harness ? <Field label="可执行文件覆盖（可选）" htmlFor={`${id}-executable`}
          hint="只填写可执行文件名称或路径，不填写 shell 命令、参数或凭据。留空使用执行器的内置命令。">
          <Input id={`${id}-executable`} className="font-mono text-[12px]" value={executable}
            disabled={busy} placeholder={harness.command[0]}
            onChange={(e) => { setExecutable(e.target.value); clearProbe() }} />
        </Field> : null}
        <Field label="执行边界" htmlFor={`${id}-boundary`}
          hint={!isDsh
            ? '复用已安装 CLI 的本机登录。Lachesis 隔离工作目录并管理进程生命周期；CLI 保留本机权限。'
            : boundaryMode === 'native-tools'
            ? '本机运行时受信任，文件与终端工具使用原生沙箱；配置和临时文件保持私有。Windows 暂不支持只读或完整隔离。'
            : '限制整个执行进程；当前 Windows 原生终端工具与此模式不兼容。'}>
          {isDsh ? <Select
            value={boundaryMode}
            disabled={busy}
            onValueChange={(value) => {
              if (value === 'native-tools' || value === 'whole-range') {
                setBoundaryMode(value)
                clearProbe()
              }
            }}
          >
            <SelectTrigger id={`${id}-boundary`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="native-tools">原生工具隔离</SelectItem>
              <SelectItem value="whole-range">整进程隔离</SelectItem>
            </SelectContent>
          </Select> : <p id={`${id}-boundary`} className="text-sm">受信主机 CLI</p>}
        </Field>
        {harness && ['agy', 'codex'].includes(harness.protocol) ? <p className="muted small">{harness.name} 仅支持有界无人值守执行，创建任务时请选择对应值守方式。</p> : null}
        <Field
          label="思考强度"
          htmlFor={`${id}-effort`}
          hint={`默认使用${isDsh ? '供应商' : 'CLI'}设置。检查能力后，可选择实际支持的强度；检查不会发送任务提示词。`}
        >
          <div className="flex items-center gap-2">
            <Select
              value={effort || '__default__'}
              onValueChange={(value) => setEffort(value === '__default__' ? '' : value)}
              disabled={!capabilities || capabilities.reasoningOptions.length === 0 || checking || busy}
            >
              <SelectTrigger id={`${id}-effort`} className="w-full flex-1 font-mono text-[12px]">
                <SelectValue placeholder={defaultLabel} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default__">{defaultLabel}</SelectItem>
                {effort && !capabilities?.reasoningOptions.some((option) => option.value === effort) ? (
                  <SelectItem value={effort} disabled>原设置：{effort}（待核对）</SelectItem>
                ) : null}
                {capabilities?.reasoningOptions.filter((option) => option.value !== '').map((option) => (
                  <SelectItem key={option.value} value={option.value}>{option.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" variant="secondary" className="shrink-0" onClick={checkCapabilities}
              disabled={!harness || (isDsh && (!providerRef.trim() || !modelId.trim())) || checking || busy}>
              {checking ? '检查中…' : '检查可用强度'}
            </Button>
          </div>
          <p className="muted small" role="status" style={{ margin: '6px 0 0' }}>
            {capabilities && capabilities.reasoningOptions.length === 0
              ? `此模型未提供可调整的强度，将使用${defaultLabel}。`
              : capabilities ? '已读取此模型支持的强度。' : null}
            {capabilities && !isDsh && capabilities.modelId ? ` 检查模型：${capabilities.modelId}。` : null}
            {effort && !knownEffort ? ` 当前强度尚未确认可用，请检查或改用${defaultLabel}。` : null}
          </p>
          {effort && !knownEffort ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setEffort('')}>
              改用{defaultLabel}
            </Button>
          ) : null}
        </Field>
        {capabilityError ? <ErrorBox error={capabilityError} /> : null}
        {error ? <ErrorBox error={error} /> : null}
      </form>
    </Dialog>
  )
}
