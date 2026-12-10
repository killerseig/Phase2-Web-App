import { expect, test, type Page } from './helpers/test.js'
import {
  createJobsFixture,
  createJobDashboardFixture,
  gotoPhase2App,
} from './helpers/phase2AppFixture.js'
import { createRequire } from 'node:module'
import type { SharedDashboardWidget } from '../functions/src/sharedDashboardModel'
import type { FormRecord } from '../functions/src/formModel'
const { defaultSharedWidgets } = createRequire(import.meta.url)(
  '../functions/lib/sharedDashboardModel.js',
) as typeof import('../functions/src/sharedDashboardModel')
async function mockShared(page: Page, admin = true, enabled = false) {
  const templates = new Map<
    string,
    { widgets: SharedDashboardWidget[]; version: number; allowRoleEditing: boolean }
  >()
  const content = new Map<
    string,
    { notes: Record<string, string>; events: unknown[]; version: number }
  >()
  const requests: Record<string, unknown>[] = []
  let fail = false
  await page.route('**/sharedDashboardWorkspace', async (route) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers })
      return
    }
    const data = route.request().postDataJSON().data
    requests.push(data)
    const role = data.role || (admin ? 'admin' : 'foreman'),
      key = data.scope === 'job' ? 'all-jobs' : 'role-' + role
    const state = templates.get(key) || {
      widgets: defaultSharedWidgets(data.scope),
      version: 0,
      allowRoleEditing: enabled,
    }
    const owner = data.scope === 'job' ? data.jobId : admin ? 'admin-e2e' : 'foreman-e2e'
    const saved = content.get(owner) || { notes: {}, events: [], version: 0 }
    if (data.action === 'save-template') {
      if (fail) {
        fail = false
        await route.fulfill({
          status: 409,
          headers,
          json: {
            error: {
              status: 'ABORTED',
              message: 'This dashboard changed elsewhere. Reload and review before saving.',
            },
          },
        })
        return
      }
      state.widgets = structuredClone(data.widgets)
      state.version++
      state.allowRoleEditing = data.allowRoleEditing ?? state.allowRoleEditing
      templates.set(key, state)
    } else if (data.action === 'save-notes') {
      saved.notes[data.widgetId] = data.text
      saved.version++
      content.set(owner, saved)
    } else if (data.action === 'save-calendar') {
      saved.events = data.events
      saved.version++
      content.set(owner, saved)
    }
    if (data.action === 'save-notes' || data.action === 'save-calendar') {
      await route.fulfill({ headers, json: { result: { ...saved } } })
      return
    }
    const fixture = admin ? createJobsFixture() : createJobDashboardFixture(),
      job = fixture.jobs.find((job) => job.id === data.jobId)
    await route.fulfill({
      headers,
      json: {
        result: {
          ...state,
          canEdit: admin || (data.scope === 'role' && state.allowRoleEditing),
          role,
          job: job ? { ...job, startDate: '2026-10-03', finishDate: '2026-10-30' } : null,
          notes: saved.notes,
          events: saved.events,
          notesVersion: saved.version,
        },
      },
    })
  })
  await page.route('**/formTemplates', (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      json: { result: { templates: [] } },
    }),
  )
  await page.addInitScript(() => {
    window.__PHASE2_FORM_SERVER__ = true
  })
  return {
    templates,
    requests,
    content,
    failSave: () => {
      fail = true
    },
  }
}

test('shared job template uses safe styled Text and the same catalog, while job notes remain distinct', async ({
  page,
}) => {
  const api = await mockShared(page)
  await gotoPhase2App(page, '/dashboards/job-home/job-1', createJobsFixture())
  await expect(page.locator('.shared-variable-text')).toContainText('Acoustical Remodel')
  await expect(page.locator('.app-shell__sidebar-main nav a')).toHaveText(['Jobs', 'Personal dashboard', 'Role dashboard', 'Job dashboards', 'Company Library', 'Forms'])
  await expect(page.locator('.app-shell__sidebar a[href="/dashboards/role-home"]')).toHaveCount(0)
  await expect(page.locator('.app-shell__sidebar a[href="/dashboards/role"]')).toHaveCount(1)
  await expect(page.locator('.app-shell__sidebar a[href="/dashboards/job-home"]')).toHaveCount(1)
  await expect(page.getByRole('complementary', { name: 'Dashboard library' })).toHaveCount(0)
  await expect(
    page.getByRole('link', { name: 'Daily Logs', exact: false }).first(),
  ).toHaveAttribute('href', '/jobs/job-1/daily-logs')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  for (const label of [
    'Job tools',
    'Text',
    'Assigned jobs',
    'Calendar',
    'Notes',
    'Documents',
    'Role resources',
    'Forms',
  ])
    await expect(page.getByRole('button', { name: 'Add ' + label, exact: true })).toBeVisible()
  await page.getByLabel('Text content', { exact: true }).fill('Job: ')
  await page.getByRole('button', { name: 'Job name', exact: true }).click()
  await expect(page.getByLabel('Text content', { exact: true })).toHaveValue('Job: {{ job.name }}')
  await page.getByLabel('Font size (px)', { exact: true }).fill('32')
  await page.getByLabel('Font size (px)', { exact: true }).blur()
  await page.getByLabel('Text alignment', { exact: true }).selectOption('center')
  await page.getByRole('button', { name: 'Phone', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Fit content', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Fit frame', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Save template', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await expect(page.locator('.shared-variable-text')).toHaveCSS('font-size', '32px')
  await page.getByRole('button', { name: 'Edit notes', exact: true }).click()
  await page.getByLabel('Job notes', { exact: true }).fill('Only the first job')
  await page.getByRole('button', { name: 'Save notes', exact: true }).click()
  await expect(page.locator('.shared-note-text')).toHaveText('Only the first job')
  await page.getByLabel('Choose job', { exact: true }).selectOption('job-2')
  await expect(page.locator('.shared-variable-text')).toHaveText('Job: Drywall Buildout')
  await expect(page.locator('.shared-note-text')).toHaveText('No notes yet.')
  await expect(page.locator('.shared-variable-text')).toHaveCSS('text-align', 'center')
  expect(api.templates.size).toBe(1)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect
    .poll(() =>
      page
        .locator('.app-shell__sidebar')
        .evaluate((element) => element.getBoundingClientRect().right),
    )
    .toBeLessThanOrEqual(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({
    path: 'test-results/shared-job-phone.png',
    fullPage: true,
  })
})

test('Admin explicitly enables a selected role; editor and permission controls stay out of normal viewing', async ({
  page,
}) => {
  const api = await mockShared(page)
  await gotoPhase2App(page, '/dashboards/role-home', createJobsFixture())
  await expect(page.getByLabel('Shared layout for', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('Shared layout for', { exact: true }).selectOption('foreman')
  const permission = page.getByLabel('Allow this role to edit its dashboard', { exact: true })
  await expect(permission).not.toBeChecked()
  await permission.check()
  await page.getByLabel('Text content', { exact: true }).fill('Welcome {{ user.name }}')
  await page.getByRole('button', { name: 'Save template', exact: true }).click()
  await expect(page.getByLabel('Shared layout for', { exact: true })).toHaveCount(0)
  expect(api.templates.get('role-foreman')!.allowRoleEditing).toBe(true)
  await expect(page.locator('.shared-variable-text')).toHaveText('Welcome Dan Admin')
  await page.screenshot({
    path: 'test-results/shared-role-desktop.png',
    fullPage: true,
  })
})

test('a foreman owns personal notes and calendar without being able to edit the role template', async ({
  page,
}) => {
  await mockShared(page, false)
  await gotoPhase2App(page, '/dashboards/role-home', createJobDashboardFixture())
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
  await expect(page.locator('.shared-variable-text')).toContainText('Chris (CJ) Larsen')
  await page.getByRole('button', { name: 'Edit notes', exact: true }).click()
  await page.getByLabel('Your notes', { exact: true }).fill('My private reminder')
  await page.getByRole('button', { name: 'Save notes', exact: true }).click()
  await expect(page.locator('.shared-note-text')).toHaveText('My private reminder')
  await page.getByRole('button', { name: 'Edit calendar', exact: true }).click()
  await page.getByRole('button', { name: 'Add date', exact: true }).click()
  await page.getByLabel('Event title', { exact: true }).fill('My inspection')
  await page.getByLabel('Date', { exact: true }).fill('2026-10-09')
  await page.getByRole('button', { name: 'Save calendar', exact: true }).click()
  await expect(page.locator('.shared-dates')).toContainText('My inspection')
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.locator('.shared-note-text')).toHaveText('My private reminder')
  await page.setViewportSize({ width: 320, height: 740 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('an opted-in foreman edits only their template; failed saves and cancelled navigation retain edits', async ({
  page,
}) => {
  const api = await mockShared(page, false, true)
  await gotoPhase2App(page, '/dashboards/role-home', createJobDashboardFixture())
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByLabel('Shared layout for', { exact: true })).toHaveCount(0)
  await expect(
    page.getByLabel('Allow this role to edit its dashboard', { exact: true }),
  ).toHaveCount(0)
  await page.getByLabel('Text content', { exact: true }).fill('Unsaved welcome')
  api.failSave()
  await page.getByRole('button', { name: 'Save template', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('changed elsewhere')
  await expect(page.getByLabel('Text content', { exact: true })).toHaveValue('Unsaved welcome')
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByLabel('Text content', { exact: true })).toHaveValue('Unsaved welcome')
  await page.getByRole('button', { name: 'Cancel edits', exact: true }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Discard changes', exact: true })
    .click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
})

test('Text renders HTML literally and clearly reports unavailable or unsupported tokens', async ({
  page,
}) => {
  await mockShared(page)
  await gotoPhase2App(page, '/dashboards/role-home', createJobsFixture())
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page
    .getByLabel('Text content', { exact: true })
    .fill('<img src=x onerror=alert(1)> {{ job.name }} {{ user.name.toUpperCase() }}')
  await expect(page.locator('.shared-variable-text img')).toHaveCount(0)
  await expect(page.locator('.shared-variable-text')).toContainText('[Not available: job.name]')
  await expect(page.locator('.shared-variable-text')).toContainText(
    '[Unknown variable: user.name.toUpperCase()]',
  )
})

test('anonymous dashboard and management routes require authentication', async ({ page }) => {
  for (const path of ['/dashboards/role-home', '/dashboards/job-home/job-1', '/dashboards/jobs/manage']) {
    await page.goto(path)
    await expect(page).toHaveURL(/\/login/)
  }
})

test('job Forms keep context through launcher, return and inline presentation without mixing drafts', async ({
  page,
}) => {
  const api = await mockShared(page),
    records = new Map<string, FormRecord>(),
    creates: string[] = []
  const definition = {
    title: 'Synthetic inspection',
    description: '',
    recipients: [],
    fields: [
      {
        id: 'inspection',
        label: 'Inspection',
        kind: 'text' as const,
        required: false,
        options: [],
      },
    ],
    version: 1,
    createdAt: '2026-10-03T00:00:00Z',
  }
  api.templates.set('all-jobs', {
    version: 1,
    allowRoleEditing: false,
    widgets: [
      ...defaultSharedWidgets('job'),
      {
        id: 'inspection-form',
        type: 'form',
        title: 'Inspection form',
        text: '',
        span: 12,
        form: { templateId: 'inspection', version: 1, presentation: 'launcher' },
      },
    ],
  })
  for (const name of ['formTemplates', 'formWorkspace'])
    await page.route('**/' + name, async (route) => {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers })
        return
      }
      const data = route.request().postDataJSON().data
      let result: unknown
      if (name === 'formTemplates')
        result = {
          templates: [
            {
              id: 'inspection',
              draft: definition,
              definition,
              revision: 2,
              latestVersion: 1,
              archived: false,
              used: true,
            },
          ],
        }
      else if (data.action === 'list')
        result = {
          records: [...records.values()].filter(
            (record) => !data.dashboardJobId || record.jobId === data.dashboardJobId,
          ),
        }
      else if (data.action === 'create') {
        const record: FormRecord = {
          id: crypto.randomUUID(),
          ownerUid: 'admin-e2e',
          jobId: data.dashboardJobId,
          templateId: 'inspection',
          templateVersion: 1,
          definition,
          revision: 1,
          status: 'draft',
          answers: {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        records.set(record.id, record)
        creates.push(data.dashboardJobId)
        result = record
      } else if (data.action === 'save') {
        const record = records.get(data.id)!
        record.answers = data.answers
        record.revision++
        result = record
      } else result = records.get(data.id)
      await route.fulfill({ headers, json: { result } })
    })
  await gotoPhase2App(page, '/dashboards/job-home/job-1', createJobsFixture())
  await page.getByRole('link', { name: 'Open full-page form', exact: true }).click()
  await expect(page).toHaveURL(/dashboardJob=job-1/)
  await expect.poll(() => records.size).toBe(1)
  await expect(page.getByRole('region', { name: 'Form content', exact: true })).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('textbox', { name: 'Inspection', exact: true }).fill('First job inspection')
  await page.getByRole('button', { name: 'Return to dashboard', exact: true }).click()
  await expect(page).toHaveURL(/\/dashboards\/job-home\/job-1/)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page
    .getByRole('complementary', { name: 'Dashboard library' })
    .getByRole('button', { name: 'Inspection form', exact: true })
    .click()
  await page.getByLabel('Presentation', { exact: true }).selectOption('inline')
  await page.getByRole('button', { name: 'Save template', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Inspection', exact: true })).toHaveValue(
    'First job inspection',
  )
  expect(creates).toEqual(['job-1'])
  await page.getByLabel('Choose job', { exact: true }).selectOption('job-2')
  await expect(page.getByRole('button', { name: 'Start draft', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Start draft', exact: true }).click()
  await page.getByRole('textbox', { name: 'Inspection', exact: true }).fill('Second job inspection')
  await page.getByLabel('Choose job', { exact: true }).selectOption('job-1')
  await expect(page.getByRole('textbox', { name: 'Inspection', exact: true })).toHaveValue(
    'First job inspection',
  )
  expect(creates).toEqual(['job-1', 'job-2'])
  await page.getByLabel('Choose job',{exact:true}).selectOption('')
  await expect(page.getByText('Choose a job to use forms.',{exact:true})).toBeVisible()
  await expect(page.getByRole('link',{name:'Open full-page form',exact:true})).toHaveCount(0)
})

test('job dashboard management returns to its original selected job', async ({ page }) => {
  await mockShared(page)
  await gotoPhase2App(page, '/dashboards/job-home/job-1', createJobsFixture())
  await page.getByRole('link', { name: 'Manage job', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Return to dashboard', exact: true })).toHaveAttribute('href', '/dashboards/job-home/job-1')
  await page.getByRole('link', { name: 'Return to dashboard', exact: true }).click()
  await expect(page).toHaveURL(/\/dashboards\/job-home\/job-1(?:\?|$)/)
  await expect(page.locator('.shared-variable-text')).toContainText('Acoustical Remodel')
})

for (const scope of ['role', 'job'] as const) test(`${scope} editor saves free placement and resize without changing scope`, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 })
  const api = await mockShared(page)
  const key = { job: 'all-jobs', role: 'role-admin' }[scope]
  api.templates.set(key, { version: 1, allowRoleEditing: false, widgets: [
    { id: 'text', type: 'text', title: 'Positioned text', text: 'Test', span: 4 },
    { id: 'required', type: scope === 'job' ? 'workflows' : 'jobs', title: 'Required tool', text: '', span: 4 },
  ] })
  await gotoPhase2App(page, scope === 'job' ? '/dashboards/job-home/job-1' : '/dashboards/role', createJobsFixture())
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const canvas = page.locator('[data-widget-surface="shared-dashboard"]')
  const widget = page.locator('[data-widget-id="text"]')
  const bounds = (await canvas.boundingBox())!
  const scale = bounds.width / await canvas.evaluate(el => (el as HTMLElement).offsetWidth)
  const move = widget.getByRole('heading', { name: 'Positioned text', exact: true })
  const start = (await move.boundingBox())!, origin = (await widget.boundingBox())!
  const cx = start.x + start.width / 2, cy = start.y + start.height / 2
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width * 4 / 24 + cx - origin.x, bounds.y + 6 * 32 * scale + cy - origin.y, { steps: 10 })
  await page.mouse.up()
  const first = (await widget.boundingBox())!
  const resize = page.getByRole('button', { name: 'Resize Positioned text', exact: true })
  const grip = (await resize.boundingBox())!
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x + grip.width / 2 + bounds.width * 2 / 24, grip.y + grip.height / 2 + 64 * scale, { steps: 10 })
  await page.mouse.up()
  await page.screenshot({ path: test.info().outputPath(scope + '-free-canvas.png') })
  const resized = (await widget.boundingBox())!
  expect(resized.width).toBeGreaterThan(first.width + bounds.width / 24)
  expect(resized.height).toBeGreaterThan(first.height + 32 * scale)
  expect(Math.abs(resized.x - first.x)).toBeLessThan(2)
  expect(Math.abs(resized.y - first.y)).toBeLessThan(2)
  // A cancelled drag must not change this geometry.
  const again = (await move.boundingBox())!
  await page.mouse.move(again.x + 8, again.y + 8)
  await page.mouse.down()
  await page.mouse.move(again.x + 50, again.y + 80, { steps: 8 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  expect(await widget.boundingBox()).toEqual(resized)
  await widget.focus()
  await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: 'Save template', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  const placement = api.templates.get(key)!.widgets[0]!.placement!
  expect(placement).toMatchObject({ x: 5, y: 6 })
  expect(placement.w).toBeGreaterThan(9)
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  expect(api.templates.get(key)!.widgets[0]!.placement).toEqual(placement)
  expect(api.requests.filter(request => request.action === 'save-template').every(request => request.scope === scope)).toBe(true)
})
