import { useState, type FormEvent } from 'react'
import { runsApi } from '@/api/client'
import type { PendingQuestion } from '@/api/types'
import { ErrorBox, Field, JsonDetails } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

const PERMISSION_PROMPT = 'Allow this dsh tool action?'

const PERMISSION_OPTION_LABELS: Record<string, string> = {
  'allow-once': '只允许这一次',
  allow_once: '只允许这一次',
  'allow-always': '以后都允许',
  allow_always: '以后都允许',
  'reject-once': '拒绝这一次',
  reject_once: '拒绝这一次',
  'reject-always': '以后都拒绝',
  reject_always: '以后都拒绝',
}

function questionLabel(text: string): string {
  return text === PERMISSION_PROMPT ? '允许这次 dsh 工具操作？' : text
}

function optionLabel(option: string): string {
  return PERMISSION_OPTION_LABELS[option] ?? option
}

/**
 * 执行实例的待答复提问。仅针对仍处于 pending 的问题渲染表单；
 * 提交 POST /runs/:id/questions/:questionId/answer { answers }。
 */
export function QuestionCard({
  question,
  onAnswered,
}: {
  question: PendingQuestion
  onAnswered: () => void
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [freeform, setFreeform] = useState('')
  const [phase, setPhase] = useState<'idle' | 'pending' | 'submitted'>('idle')
  const [error, setError] = useState<unknown>(null)

  const knownItems = question.questions
  const valid =
    knownItems.length > 0
      ? knownItems.every((item) => !item.required || (values[item.id] ?? '').trim())
      : freeform.trim()

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!valid || phase !== 'idle') return
    setPhase('pending')
    setError(null)
    const answers: Record<string, string> =
      knownItems.length > 0
        ? Object.fromEntries(knownItems.map((item) => [item.id, (values[item.id] ?? '').trim()]))
        : { response: freeform.trim() }
    try {
      await runsApi.answerQuestion(question.runId, question.id, answers)
      setPhase('submitted')
      onAnswered()
    } catch (err) {
      setError(err)
      setPhase('idle')
    }
  }

  return (
    <form className="mb-3.5 rounded-xl border border-white/[0.04] bg-card p-4" onSubmit={submit} aria-label="待答复提问">
      {knownItems.length > 0 ? (
        knownItems.map((item) => {
          const fieldId = `q-${question.id}-${item.id}`
          return (
            <Field key={item.id} label={questionLabel(item.text) + (item.required ? '（必填）' : '')} htmlFor={fieldId}>
              {item.options && item.options.length > 0 ? (
                <Select
                  value={values[item.id] ?? ''}
                  disabled={phase !== 'idle'}
                  onValueChange={(value) => setValues((prev) => ({ ...prev, [item.id]: value }))}
                >
                  <SelectTrigger id={fieldId} className="w-full">
                    <SelectValue placeholder="请选择" />
                  </SelectTrigger>
                  <SelectContent>
                    {item.options.map((option) => (
                      <SelectItem key={option} value={option}>
                        {item.optionLabels?.[option] ?? optionLabel(option)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Textarea
                  id={fieldId}
                  rows={2}
                  value={values[item.id] ?? ''}
                  disabled={phase !== 'idle'}
                  onChange={(e) => setValues((prev) => ({ ...prev, [item.id]: e.target.value }))}
                />
              )}
            </Field>
          )
        })
      ) : (
        <>
          <Field label="实例请求输入" htmlFor={`q-${question.id}-freeform`}>
            <Textarea
              id={`q-${question.id}-freeform`}
              rows={2}
              value={freeform}
              disabled={phase !== 'idle'}
              onChange={(e) => setFreeform(e.target.value)}
            />
          </Field>
          {question.raw !== undefined ? <JsonDetails data={question.raw} summary="查看问题原始数据" /> : null}
        </>
      )}
      {error ? <ErrorBox error={error} /> : null}
      {phase === 'submitted' ? (
        <div className="mb-2.5 rounded-lg border border-[#57a8eb]/25 bg-[#57a8eb]/10 px-3 py-2 text-[12.5px] text-[#9cc9ee]">答复已提交。任务继续后，这个问题会从这里消失。</div>
      ) : null}
      <div className="mt-4 flex justify-end">
        <Button type="submit" disabled={!valid || phase !== 'idle'}>
          {phase === 'pending' ? '正在提交…' : phase === 'submitted' ? '已提交' : '提交答复'}
        </Button>
      </div>
    </form>
  )
}
