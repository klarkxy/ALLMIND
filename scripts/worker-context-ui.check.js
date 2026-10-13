// Run via the pinned playwright-cli run-code against the isolated preview on 47964.
// HTTP and events are fixtures; this never dispatches a real worker.
async page => {
  const origin = 'http://127.0.0.1:47964'
  const assert = (value, message) => { if (!value) throw new Error(message) }
  const timestamp = '2026-10-13T00:00:00Z'
  const issue = (id, title, projectId = 'project-a') => ({ id, title, projectId, description: '界面验收用任务',
    acceptanceCriteria: ['保留已有行为'], dispatch: { mode: 'auto', profileId: null }, dependsOn: [], relatedIssues: [],
    ownedPaths: [], readOnlyPaths: [], status: 'queued', version: 1, accessMode: 'workspace-write', attendance: 'manual',
    currentRunId: null, acceptedDeliveryId: null, applied: null, createdAt: timestamp, updatedAt: timestamp })
  const source = { ...issue('source', '登录组件初版'), status: 'accepted', acceptedDeliveryId: 'delivery-new', applied: { at: timestamp, revision: null } }
  const old = { ...issue('followup-old', '调整登录组件样式'), relatedIssues: [{ issueId: source.id, deliveryId: 'delivery-old' }] }
  const tasks = [source, ...Array.from({ length: 61 }, (_, i) => issue(`peer-${i}`, `参考任务 ${i + 1}`)), old]
  const projectB = issue('other-source', '另一个项目的任务', 'project-b')
  const projects = [{ id: 'project-a', name: '组件项目', kind: 'files', rootPath: '/fixture/a' }, { id: 'project-b', name: '另一个项目', kind: 'files', rootPath: '/fixture/b' }]
  const delivery = (id, summary) => ({ id, issueId: source.id, runId: `run-${id}`, profileId: 'profile', profileRevision: 1,
    summary, finalResponse: summary, files: [], evidence: [], manifestSha256: 'fixture', createdAt: timestamp })
  const deliveries = [delivery('delivery-old', '原始登录组件交付'), delivery('delivery-new', '后续登录组件交付')]
  const created = []
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.addInitScript(() => {
    window.EventSource = class { close() {} }
  })
  await page.route('**/api/v1/**', async route => {
    const [url, query = ''] = route.request().url().split('?')
    const path = url.split('/api/v1')[1]
    const params = new Map(query.split('&').map(pair => pair.split('=').map(decodeURIComponent)))
    const respond = data => route.fulfill({ json: { data } })
    if (path === '/session') return respond({ actor: { kind: 'browser', id: 'fixture' } })
    if (path === '/projects') return respond({ items: projects, nextCursor: null })
    if (path === '/profiles') return respond({ items: [], nextCursor: null })
    if (path === '/events') return respond({ items: [], nextCursor: null })
    if (path === '/scheduler') return respond({ decisions: [], projects: [], settings: { globalMaxActive: 4 }, activeRunCount: 0 })
    if (path === '/storage') return respond({ canDispatch: true })
    if (path === '/agent/search_issues') {
      const input = route.request().postDataJSON()
      const items = (input.projectId === 'project-b' ? [projectB] : tasks).filter(item => !input.query || item.title.includes(input.query) || item.id === input.query)
      const offset = Number(input.cursor || 0)
      return respond({ items: items.slice(offset, offset + input.limit).map(item => ({ issueId: item.id, title: item.title, status: item.status })),
        nextCursor: offset + input.limit < items.length ? String(offset + input.limit) : null })
    }
    if (path === '/issues' && route.request().method() === 'POST') {
      const input = route.request().postDataJSON()
      created.push(input)
      const result = { ...issue('new-ticket', input.title), ...input,
        relatedIssues: input.relatedIssues.map(ref => ({ ...ref, deliveryId: ref.issueId === source.id ? 'delivery-new' : null })) }
      tasks.push(result)
      return respond(result)
    }
    if (path === '/issues') return respond({ items: params.get('projectId') === 'project-b' ? [projectB] : tasks, nextCursor: null })
    if (path.startsWith('/issues/')) {
      const value = [...tasks, projectB].find(item => item.id === path.split('/')[2])
      return respond({ issue: value, runs: [], deliveries: value.id === source.id ? deliveries : [], questions: [], comments: [], checkpoints: [], evaluation: null })
    }
    return respond({})
  })
  await page.setViewportSize({ width: 1280, height: 950 })
  await page.goto(`${origin}/issues?view=list`)
  await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
  await page.locator('#ci-title').fill('添加登录提示')
  await page.locator('#ci-desc').fill('参考已有组件，增加提示文案。')
  const picker = page.getByRole('group', { name: '选择参考任务' })
  await picker.getByRole('checkbox').first().check()
  await page.locator('#ci-project').click()
  await page.getByRole('option', { name: '另一个项目', exact: true }).click()
  await picker.getByText('另一个项目的任务', { exact: true }).waitFor()
  assert(await picker.getByRole('checkbox', { checked: true }).count() === 0, 'project change kept old references')
  await page.locator('#ci-project').click()
  await page.getByRole('option', { name: '组件项目', exact: true }).click()
  await picker.getByText('登录组件初版', { exact: true }).waitFor()
  await page.getByRole('button', { name: '下一页参考任务' }).click()
  await picker.getByText('参考任务 61', { exact: true }).waitFor()
  await picker.locator('label').filter({ hasText: '参考任务 61' }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '上一页参考任务' }).click()
  await picker.getByText('登录组件初版', { exact: true }).waitFor()
  await page.getByRole('button', { name: '移除参考：参考任务 61', exact: true }).click()
  await page.getByRole('textbox', { name: '筛选参考任务' }).fill('参考任务 61')
  await picker.getByText('参考任务 61', { exact: true }).waitFor()
  assert(await picker.getByRole('checkbox').count() === 1, 'historical server search did not narrow results')
  await page.getByRole('textbox', { name: '筛选参考任务' }).fill('')
  await picker.getByText('登录组件初版', { exact: true }).waitFor()
  for (let i = 0; i < 20; i++) await picker.getByRole('checkbox').nth(i).check()
  assert(await picker.getByRole('checkbox').nth(20).isDisabled(), 'reference cap not enforced')
  for (let i = 1; i < 20; i++) await picker.getByRole('checkbox').nth(i).uncheck()
  await page.screenshot({ path: '.lachesis/worker-context-create.png', fullPage: true })
  await page.getByRole('button', { name: '创建任务', exact: true }).click()
  await page.waitForURL('**/issues/new-ticket*')
  assert(created.length === 1, 'unexpected submit count')
  assert(JSON.stringify(created[0].relatedIssues) === JSON.stringify([{ issueId: source.id }]), 'creation must let server pin omitted deliveryId')
  await page.goto(`${origin}/issues/followup-old?tab=brief`)
  await page.getByText('该份不是当前已验收交付', { exact: false }).waitFor()
  await page.screenshot({ path: '.lachesis/worker-context-linked.png', fullPage: true })
  await page.getByRole('link', { name: '固定交付 · delivery-old', exact: true }).click()
  await page.waitForURL('**/issues/source?tab=review&delivery=delivery-old')
  await page.locator('#delivery-delivery-old').waitFor()
  assert(await page.locator('#delivery-delivery-old').isVisible(), 'historical delivery anchor unavailable')
  return { passed: ['project switch clears references', 'historical server search and pagination', 'selection persists across pages', '20 reference limit', 'server-time pinning payload', 'old delivery status', 'exact historical delivery navigation'], screenshots: ['.lachesis/worker-context-create.png', '.lachesis/worker-context-linked.png'] }
}
