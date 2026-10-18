import { useEffect, useState, type FormEvent } from 'react'
import { issuesApi, newIdempotencyKey, profilesApi } from '@/api/client'
import { useQuery } from '@/api/hooks'
import { getRequesterRef } from '@/api/session'
import type { Issue, Profile, Project } from '@/api/types'
import { Dialog } from '@/components/Dialog'
import { IssueReferencePicker } from '@/components/IssueReferences'
import { PlanFields, lines } from '@/components/PlanFields'
import { useProjectCatalog } from '@/components/ProjectCatalog'
import { ErrorBox, Field } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useProjectTasks } from '@/lib/useProjectTasks'

export function CreateIssueDialog({
  open,
  onClose,
  defaultProjectId,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  defaultProjectId?: string
  onCreated?: (issue: Issue) => void
}) {
  const catalog = useProjectCatalog()
  const profilesQuery = useQuery(() => profilesApi.list(), [])
  const projects: Project[] = catalog.projects.filter((project) => project.archivedAt === null)
  const profiles: Profile[] = profilesQuery.data?.items ?? []

  const [projectId, setProjectId] = useState(defaultProjectId ?? '')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [criteria, setCriteria] = useState('')
  const [mode, setMode] = useState<'require' | 'auto'>('auto')
  const [profileId, setProfileId] = useState('')
  const [dependsOn, setDependsOn] = useState('')
  const [referenceIds, setReferenceIds] = useState<string[]>([])
  const [ownedPaths, setOwnedPaths] = useState('')
  const [readOnlyPaths, setReadOnlyPaths] = useState('')
  const [accessMode, setAccessMode] = useState<'read-only' | 'workspace-write'>('workspace-write')
  const [attendance, setAttendance] = useState<'manual' | 'bounded-unattended'>('manual')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [idemKey, setIdemKey] = useState('')
  const related = useProjectTasks(open ? projectId : '')

  useEffect(() => {
    if (open) {
      setProjectId(defaultProjectId || (projects[0]?.id ?? ''))
      setTitle('')
      setDescription('')
      setCriteria('')
      setMode('auto')
      setProfileId('')
      setDependsOn('')
      setReferenceIds([])
      setOwnedPaths('')
      setReadOnlyPaths('')
      setAccessMode('workspace-write')
      setAttendance('manual')
      setError(null)
      setIdemKey(newIdempotencyKey())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultProjectId, projects])

  useEffect(() => {
    setReferenceIds([])
  }, [projectId])

  const enabledProfiles = profiles.filter((profile) => !profile.disabled)
  const valid = projectId && title.trim() && description.trim() && (mode === 'auto' || profileId)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    try {
      const issue = await issuesApi.create(
        {
          projectId,
          title: title.trim(),
          description: description.trim(),
          acceptanceCriteria: criteria.split('\n').map((line) => line.trim()).filter(Boolean),
          dispatch: mode === 'require' ? { mode: 'require', profileId } : { mode: 'auto', profileId: null },
          dependsOn: lines(dependsOn),
          relatedIssues: referenceIds.map((issueId) => ({ issueId })),
          ownedPaths: lines(ownedPaths),
          readOnlyPaths: lines(readOnlyPaths),
          accessMode,
          attendance,
          requesterRef: getRequesterRef(),
          clientRequestId: idemKey,
        },
        idemKey,
      )
      onCreated?.(issue)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="新建任务"
      busy={busy}
      wide
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form="create-issue-form" disabled={!valid || busy}>
            {busy ? '正在创建…' : '创建任务'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} id="create-issue-form" className="-mr-2 max-h-[62vh] overflow-y-auto pr-2">
        <Field label="所属项目" htmlFor="ci-project">
          <Select value={projectId} onValueChange={(value: string) => { setReferenceIds([]); setProjectId(value) }} required>
            <SelectTrigger id="ci-project" className="w-full">
              <SelectValue placeholder="选择项目" />
            </SelectTrigger>
            <SelectContent>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="标题" htmlFor="ci-title">
          <Input id="ci-title" value={title} onChange={(event) => setTitle(event.target.value)} required maxLength={200} placeholder="一句话说明要完成什么" />
        </Field>
        <Field label="要做什么" htmlFor="ci-desc" hint="写清目标、已知输入和限制。越具体，越容易验收。">
          <Textarea id="ci-desc" value={description} onChange={(event) => setDescription(event.target.value)} required rows={5} />
        </Field>
        <Field label="怎样算做完" htmlFor="ci-criteria" hint="每行一条。留空表示没有单独列出的标准。">
          <Textarea id="ci-criteria" value={criteria} onChange={(event) => setCriteria(event.target.value)} rows={3} placeholder={'能复现原来的问题\n回归测试通过'} />
        </Field>
        <Field label="谁来执行" htmlFor="ci-mode">
          <Select value={mode} onValueChange={(value) => setMode(value as 'require' | 'auto')}>
            <SelectTrigger id="ci-mode" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">自动分配（由调度选择执行配置）</SelectItem>
              <SelectItem value="require">指定执行配置</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {mode === 'require' ? (
          <Field label="执行配置" htmlFor="ci-profile">
            {enabledProfiles.length === 0 ? (
              <div className="notice-box">还没有可用的执行配置。先去创建一个，或改成自动分配。</div>
            ) : (
              <Select value={profileId} onValueChange={setProfileId} required>
                <SelectTrigger id="ci-profile" className="w-full">
                  <SelectValue placeholder="选择执行配置" />
                </SelectTrigger>
                <SelectContent>
                  {enabledProfiles.map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.name}（{profile.providerRef} / {profile.modelId}）
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
        ) : null}
        <IssueReferencePicker
          key={`${open}-${projectId}`}
          projectId={projectId}
          selected={referenceIds}
          onChange={setReferenceIds}
          disabled={busy}
        />
        <PlanFields
          prefix="ci"
          dependsOn={dependsOn}
          ownedPaths={ownedPaths}
          readOnlyPaths={readOnlyPaths}
          accessMode={accessMode}
          attendance={attendance}
          onDependsOn={setDependsOn}
          onOwnedPaths={setOwnedPaths}
          onReadOnlyPaths={setReadOnlyPaths}
          onAccessMode={setAccessMode}
          onAttendance={setAttendance}
          projectTasks={related.tasks.map((task) => ({ id: task.id, title: task.title }))}
          tasksLoading={related.loading}
          tasksFailed={related.failed}
        />
        {error ? <ErrorBox error={error} /> : null}
      </form>
    </Dialog>
  )
}
