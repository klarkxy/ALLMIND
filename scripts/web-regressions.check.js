// From the repository root, start Vite on 47943 and create .allmind/refactor-fix-acceptance/.
// Run with playwright-cli run-code --filename=scripts/web-regressions.check.js
// Uses a disposable Vite browser session and mocked HTTP/SSE; no model or project writes.
async page => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  const origin = 'http://127.0.0.1:47943'
  const assert = (condition, message) => { if (!condition) throw new Error(message) }
  const until = async (predicate) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return
      await page.waitForTimeout(20)
    }
    throw new Error('Timed out waiting for a mock request')
  }
  const issue = (id, title = id) => ({
    id, title, projectId: 'p1', description: 'Fixture task', acceptanceCriteria: [],
    status: 'queued', dispatch: { mode: 'auto', profileId: null },
    createdAt: '2026-10-13T00:00:00Z', updatedAt: '2026-10-13T00:00:00Z',
    dependsOn: [], ownedPaths: [], readOnlyPaths: [], accessMode: 'workspace-write',
    attendance: 'manual', applied: false, version: 1,
  })
  const items = Array.from({ length: 6 }, (_, index) => issue(`task-${index + 1}`))
  const projects = ['p1', 'p2'].map(id => ({ id, name: id, kind: 'files', rootPath: '/fixture' }))
  let holdList = false
  let heldList = null
  let failList = false
  let duplicate = false
  let requests = 0
  let holdCreate = false
  let heldCreate = null
  const created = []
  await page.addInitScript(() => {
    window.__eventSources = []
    window.EventSource = class {
      constructor(url) { this.url = url; window.__eventSources.push(this) }
      close() { this.closed = true }
    }
    localStorage.removeItem('allmind.feedCollapsed')
  })
  await page.route('**/api/v1/**', async route => {
    const [url, query = ''] = route.request().url().split('?')
    const path = url.split('/api/v1')[1]
    const params = new Map(query.split('&').map(pair => pair.split('=').map(decodeURIComponent)))
    const respond = data => route.fulfill({ json: { data } })
    if (path === '/issues' && route.request().method() === 'POST') {
      const input = route.request().postDataJSON()
      const value = { ...issue(`created-${created.length + 1}`, input.title), ...input }
      created.push(value)
      if (holdCreate) await new Promise(resolve => { heldCreate = resolve })
      return respond(value)
    }
    if (path === '/issues') {
      requests += 1
      const projectId = params.get('projectId')
      if (holdList && !projectId) {
        holdList = false
        await new Promise(resolve => { heldList = resolve })
      }
      if (failList && !projectId) {
        failList = false
        return route.fulfill({ status: 503, json: { error: { code: 'fixture', message: 'Fixture refresh failure' } } })
      }
      const offset = Number(params.get('cursor') ?? 0)
      const result = projectId === 'p2' ? [issue('project-two')] : items.slice(offset, offset + 2)
      if (duplicate && offset === 2 && projectId !== 'p2') result.unshift(items[1])
      return respond({ items: result, nextCursor: projectId === 'p2' || offset + 2 >= items.length ? null : String(offset + 2) })
    }
    if (path.startsWith('/issues/')) {
      const id = path.split('/')[2]
      return respond({ issue: created.find(value => value.id === id) ?? issue(id), runs: [], deliveries: [], questions: [], evaluation: null })
    }
    if (path === '/projects') return respond({ items: projects, nextCursor: null })
    if (path === '/profiles' || path === '/events') return respond({ items: [], nextCursor: null })
    if (path === '/scheduler') return respond({ decisions: [], projects: [], settings: { globalMaxActive: 1 }, activeRunCount: 0 })
    if (path === '/storage') return respond({ canDispatch: true })
    return respond({})
  })
  let sequence = 0
  const event = () => page.evaluate(sequence => {
    for (const source of window.__eventSources) {
      if (!source.closed && source.onmessage) source.onmessage({ data: JSON.stringify({ sequence, type: 'issue.started', issueId: 'task-4', createdAt: '2026-10-13T00:00:00Z', data: {} }) })
    }
  }, ++sequence)
  const cards = () => page.locator('#main [data-task-card]').count()
  const waitCards = count => page.waitForFunction(count => document.querySelectorAll('#main [data-task-card]').length === count, count)

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${origin}/issues?view=list`)
  await waitCards(2)
  // Load-more races with SSE: refresh must wait, then refetch both loaded pages.
  holdList = true
  duplicate = true
  await page.getByRole('button', { name: '加载更多任务' }).click()
  await until(() => heldList !== null)
  items[3].title = 'updated-tail'
  const before = requests
  await event()
  await page.waitForTimeout(320)
  assert(requests === before, 'Refresh ran concurrently with load-more')
  heldList(); heldList = null
  await waitCards(4)
  await until(() => requests >= before + 2)
  await page.getByRole('link').filter({ hasText: 'updated-tail' }).waitFor()
  assert(await cards() === 4, 'SSE discarded loaded pages or duplicated an issue')

  // Refresh races with load-more: append must use the refreshed tail.
  holdList = true
  await event()
  await until(() => heldList !== null)
  await page.getByRole('button', { name: '加载更多任务' }).click()
  heldList(); heldList = null
  await waitCards(6)
  const titles = await page.locator('#main [data-task-card]').allTextContents()
  assert(new Set(titles).size === 6, 'Load-more race produced duplicate rows')

  // A failed refresh keeps the current extent, then retry reloads all three pages.
  failList = true
  await event()
  await page.getByRole('alert').filter({ hasText: 'Fixture refresh failure' }).waitFor()
  assert(await cards() === 6, 'Refresh failure discarded current rows')
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'Fixture refresh failure' }).waitFor({ state: 'hidden' })
  await waitCards(6)

  // A delayed response from the prior project must not replace the new scope.
  holdList = true
  await event()
  await until(() => heldList !== null)
  await page.getByRole('combobox', { name: '选择项目范围' }).click()
  await page.getByRole('option', { name: 'p2', exact: true }).click()
  await waitCards(1)
  heldList(); heldList = null
  await page.getByRole('link').filter({ hasText: 'project-two' }).waitFor()
  assert(await cards() === 1, 'Old project response leaked into new resource')

  // Same mounted Shell dialog: preserve the busy lock, then create again after success.
  for (let index = 1; index <= 2; index += 1) {
    await page.locator('nav').getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.locator('#ci-title').fill(`creation-${index}`)
    await dialog.locator('#ci-desc').fill('Create a fixture task')
    holdCreate = true
    await dialog.getByRole('button', { name: '创建任务', exact: true }).click()
    await until(() => heldCreate !== null)
    await page.keyboard.press('Escape')
    assert(await dialog.isVisible(), 'Escape closed a request still in flight')
    assert(await dialog.getByRole('button', { name: '正在创建…' }).isDisabled(), 'In-flight submit was enabled')
    heldCreate(); heldCreate = null; holdCreate = false
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForURL(`**/issues/created-${index}?**`)
  }
  assert(created.length === 2, 'Second creation failed or duplicated a write')

  // Phone width: main is available, overlay traps focus and returns it on Escape.
  await page.goto(`${origin}/issues?view=list`)
  await page.setViewportSize({ width: 390, height: 844 })
  await waitCards(2)
  const main = await page.locator('#main').boundingBox()
  assert(main && main.width >= 330, `Narrow main width is ${main?.width}`)
  for (const control of [page.getByRole('searchbox', { name: '搜索任务' }), page.getByRole('button', { name: '筛选', exact: true }), page.locator('#main').getByRole('button', { name: '新建任务', exact: true })]) {
    const bounds = await control.boundingBox()
    assert(bounds && bounds.x >= 52 && bounds.x + bounds.width <= 390, 'Narrow toolbar control exceeds viewport')
  }
  const toggle = page.getByRole('button', { name: '调度动态', exact: true })
  assert(await toggle.getAttribute('aria-expanded') === 'false', 'Mobile feed default was open')
  await toggle.click()
  const feed = page.getByRole('dialog', { name: '调度动态' })
  await feed.waitFor()
  const bounds = await feed.boundingBox()
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390, 'Feed overlay exceeds viewport')
  await page.keyboard.press('Tab')
  assert(await feed.evaluate(element => element.contains(document.activeElement)), 'Focus escaped feed dialog')
  await page.screenshot({ path: '.allmind/refactor-fix-acceptance/web-regressions-mobile-feed.png' })
  await page.keyboard.press('Escape')
  await feed.waitFor({ state: 'hidden' })
  assert(await toggle.evaluate(element => element === document.activeElement), 'Closing feed did not restore toggle focus')
  assert(await page.evaluate(() => localStorage.getItem('allmind.feedCollapsed')) === null, 'Mobile toggle changed desktop preference')
  await page.screenshot({ path: '.allmind/refactor-fix-acceptance/web-regressions-mobile.png' })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.waitForFunction(() => document.getElementById('scheduler-feed-toggle')?.getAttribute('aria-expanded') === 'true')
  await toggle.click()
  await page.waitForFunction(() => localStorage.getItem('allmind.feedCollapsed') === '1')
  await page.waitForFunction(() => document.getElementById('scheduler-feed')?.getBoundingClientRect().width === 0)
  assert(await page.locator('#scheduler-feed').getByRole('button').count() === 0, 'Collapsed desktop feed retained focusable buttons')
  await page.screenshot({ path: '.allmind/refactor-fix-acceptance/web-regressions-desktop.png' })
  return { passed: ['SSE extent + deduplication', 'load-more / refresh races', 'refresh failure + retry', 'project response isolation', 'two creations + busy lock', '390px main + overlay focus', 'desktop preference + hidden controls'], requests, created: created.length }
}
