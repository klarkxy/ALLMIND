import type { Issue } from '@/api/types'

export interface StageCopy {
  tone: 'neutral' | 'attention' | 'danger' | 'ok'
  stage: string
  next: string
}

function reportNote(accessMode: Issue['accessMode']): string {
  return accessMode === 'read-only' ? '这是只读报告任务，验收后可以不写入项目。' : ''
}

export function describeStage(input: {
  status: Issue['status']
  accessMode?: Issue['accessMode']
  applied?: Issue['applied']
  pendingQuestions: number
  failureDiagnostic: string | null
}): StageCopy {
  const { status, accessMode, applied, pendingQuestions, failureDiagnostic } = input
  const optional = reportNote(accessMode)

  if (status === 'recovery_required') {
    return {
      tone: 'danger',
      stage: '需要恢复',
      next: '工作进程是否已经退出还不能确认，调度已停止。重启服务不会自动解除。请核对诊断、保留的工作区和备份，并取得进程已经退出的证据后再处理。',
    }
  }
  if (status === 'failed') {
    const reason = failureDiagnostic ? `${failureDiagnostic} ` : ''
    return {
      tone: 'danger',
      stage: '执行失败',
      next: `${reason}调度已停止。确认原因后可以重试。已有的执行和交付仍可查看。`,
    }
  }
  if (status === 'cancelled') {
    return {
      tone: 'neutral',
      stage: '已取消',
      next: '这张任务不会再被调度。已经产生的执行和交付还在。',
    }
  }
  if (status === 'needs_input' || (pendingQuestions > 0 && (status === 'running' || status === 'starting'))) {
    return {
      tone: 'attention',
      stage: '需要你回答',
      next: '执行停在问题上。提交回答后才会继续。',
    }
  }
  if (status === 'awaiting_review') {
    return {
      tone: 'attention',
      stage: '待验收',
      next: `请阅读冻结的交付和文件差异，再手动验收或发回返工。验收不会把文件写入项目。${optional}`,
    }
  }
  if (status === 'accepted') {
    if (accessMode === 'read-only') {
      return {
        tone: 'ok',
        stage: '报告已验收',
        next: '验收已完成。这是只读报告，不必写入项目。',
      }
    }
    if (applied) {
      const revision = applied.revision ? `提交 ${applied.revision.slice(0, 12)}。` : ''
      return {
        tone: 'ok',
        stage: '已写入项目',
        next: `交付已标记为已应用。${revision}`,
      }
    }
    return {
      tone: 'ok',
      stage: '已验收，尚未写入项目',
      next: '验收已完成，项目文件还没有变化。应用由主代理自行完成，完成后在这里标记已应用。',
    }
  }
  if (status === 'starting') {
    return { tone: 'neutral', stage: '正在启动', next: '执行环境正在准备。这里不显示虚构的完成百分比。' }
  }
  if (status === 'running') {
    return { tone: 'neutral', stage: '执行中', next: '可以补充说明，或打开这次执行发送消息。没有单独的进度条。' }
  }
  if (status === 'blocked') {
    return { tone: 'attention', stage: '等待依赖', next: '它依赖的任务还没有写入项目，所以这一张还不能开始。' }
  }
  return { tone: 'neutral', stage: '待开始', next: '任务在队列里。调度条件满足后会开始执行。' }
}
