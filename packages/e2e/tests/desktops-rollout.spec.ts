/**
 * #1287, "The turn" (FR-20 B56, step 3): the Desktops page shows the shop's rollout and its actions, and marks a till
 * that has waited a day for a free moment, listing it after three with the advice to restart its shell.
 *
 * The page's three reads (the desktops, their till states, the rollout) are answered in the browser (`page.route`), so
 * the spec needs no till and writes nothing: the rollout's own logic and its routes are the suite's
 * (`integration/till-turn.flow.test.ts`). What is held here is what a person sees and what each button sends.
 */
import { test, expect, type Page, type Request } from '@playwright/test'
import { loginAsAdmin } from './helpers/login'

const DAY = 24 * 60 * 60 * 1000
const TILL_A = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const TILL_B = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const TILL_C = 'cccccccccccccccccccccccc'

function desktop(id: string, name: string, waitDays: number | null, startInstall = false) {
  return {
    id, name, nameAdminSet: true, machineId: `m-${name}`, installationId: `i-${name}`, os: { platform: 'windows', version: '11', arch: 'x86_64' },
    hostname: name, status: 'active', ephemeral: false, appVersion: '0.2.0', capabilities: {}, fiscalDeviceIds: [], startPath: '',
    lastSeenAt: new Date().toISOString(), keyEpoch: 1, enrolledAt: new Date(Date.now() - 30 * DAY).toISOString(), presence: 'online',
    ...(waitDays === null ? {} : { updateWait: { version: '1.2.3', since: new Date(Date.now() - waitDays * DAY - 60_000).toISOString(), ...(startInstall ? { startInstall } : {}) } }),
  }
}

const rollout = (over: Record<string, unknown> = {}) => ({
  version: '1.2.3', rev: 4, state: 'open', stoppedBy: null, stopReason: null, stoppedAt: null, firstTillId: TILL_B,
  turn: { desktopId: TILL_A, step: 'installing', since: new Date().toISOString(), installingAt: new Date(Date.now() - 20 * 60_000).toISOString(), refusing: true, legacy: false, silent: true },
  passed: [], failed: [], skipped: [], waiting: [{ desktopId: TILL_C, since: new Date().toISOString(), reason: 'turn_held' }],
  ...over,
})

/** The page's reads answered here; every rollout action the page sends, kept, and answered by `act` where a test has one. */
async function stub(page: Page, state: { rollout: Record<string, unknown>; offered?: string; cloud?: boolean; more?: Record<string, unknown>[]; act?: () => { status?: number; json: unknown } }) {
  const sent: string[] = []
  await page.route(/\/api\/org\/[^/]+\/desktops(\?.*)?$/, route => route.fulfill({
    json: { desktops: [desktop(TILL_A, 'TILL-A', null), desktop(TILL_B, 'TILL-B', 1), desktop(TILL_C, 'TILL-C', 3, true)], total: 3, page: 0, size: 25 },
  }))
  await page.route(/\/desktops\/till-states$/, route => route.fulfill({ json: { tills: [] } }))
  await page.route(/\/desktops\/rollout(\/.*)?$/, async route => {
    const req: Request = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { offered: state.offered ?? '1.2.3', ...(state.cloud === undefined ? {} : { cloud: state.cloud }), rollouts: [state.rollout, ...(state.more ?? [])] } })
    sent.push(`${req.method()} ${new URL(req.url()).pathname.replace(/^.*\/desktops\/rollout/, '')} ${req.postData() ?? ''}`)
    return route.fulfill(state.act?.() ?? { json: { ok: true } })
  })
  return sent
}

test.describe('the Desktops page: the rollout of a version', () => {
  test('names the till that holds the turn and the first till, and offers Go on without it and Stop', async ({ page }) => {
    await loginAsAdmin(page)
    const state = { rollout: rollout() }
    const sent = await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const card = page.getByTestId('desktops-rollout')
    await expect(card).toContainText('1.2.3')
    await expect(page.getByTestId('rollout-holder')).toContainText('TILL-A')
    await expect(page.getByTestId('rollout-first')).toContainText('TILL-B')
    await expect(page.getByTestId('rollout-silent')).toBeVisible()
    await expect(card).toContainText('TILL-C')

    await page.getByTestId('rollout-go-on').click()
    await page.getByTestId('rollout-stop').click()
    await expect.poll(() => sent.map(s => s.split(' ').slice(0, 2).join(' '))).toEqual(['POST /1.2.3/go-on', 'POST /1.2.3/stop'])
  })

  test('a stopped rollout offers Release again, and a till can be made the first', async ({ page }) => {
    await loginAsAdmin(page)
    const state = { rollout: rollout({ state: 'stopped', stoppedBy: 'failure', stopReason: 'page_check', turn: null, firstTillId: null, failed: [{ desktopId: TILL_A, reason: 'page_check' }] }) }
    const sent = await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    await expect(page.getByTestId('rollout-state')).toContainText('page_check')
    await expect(page.getByTestId('rollout-stop')).toHaveCount(0)
    await page.getByTestId('rollout-release').click()
    await expect.poll(() => sent[0]?.split(' ').slice(0, 2).join(' ')).toBe('POST /1.2.3/release')

    // The row's menu: make TILL-C the first till.
    const row = page.locator('tr', { hasText: 'TILL-C' })
    await row.locator('button').first().click()
    await page.getByRole('menuitem', { name: /first till/i }).or(page.locator('.v-list-item', { hasText: /first till/i })).first().click()
    await expect.poll(() => sent.find(s => s.includes('/first'))).toContain(TILL_C)
  })

  test('the version on offer has its card and its Stop before anything failed (#1506)', async ({ page }) => {
    await loginAsAdmin(page)
    // As the cloud answers it while the org has no record of the version: no `rev`, and how many tills do not run it.
    const state: Parameters<typeof stub>[1] = { rollout: rollout({ rev: null, behind: 2, turn: null, firstTillId: null, waiting: [] }) }
    state.act = () => {
      state.rollout = rollout({ rev: 1, state: 'stopped', stoppedBy: 'admin', stopReason: 'admin', turn: null, firstTillId: null, waiting: [] })
      return { json: { ok: true, stopped: true } }
    }
    const sent = await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const card = page.getByTestId('desktops-rollout')
    await expect(card).toHaveCount(1)
    await expect(card).toContainText('1.2.3')
    await expect(card.getByTestId('rollout-state')).toHaveText(/On offer to the tills/)
    await expect(card.getByTestId('rollout-behind')).toContainText('do not run it yet: 2')
    await expect(card).not.toContainText('Passed')
    await card.getByTestId('rollout-stop').click()
    await expect.poll(() => sent).toEqual(['POST /1.2.3/stop {}'])
    // Read again: the stopped rollout stands in its place.
    await expect(card.getByTestId('rollout-state')).toHaveText(/Stopped/)
    await expect(card.getByTestId('rollout-behind')).toHaveCount(0)
    await expect(card.getByTestId('rollout-release')).toBeVisible()
  })

  test('an open rollout says on the cloud that each till installs by itself, on an org\'s own server that they go one at a time (#1507)', async ({ page }) => {
    await loginAsAdmin(page)
    const state: Parameters<typeof stub>[1] = { rollout: rollout({ turn: null, firstTillId: null, waiting: [] }), cloud: true }
    await stub(page, state)
    const says = page.getByTestId('desktops-rollout').getByTestId('rollout-state')
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await expect(says).toHaveText(/Each till installs it by itself/)
    await expect(page.getByTestId('desktops-rollout')).not.toContainText('Passed')
    await page.getByTestId('desktops-rollout').screenshot({ path: test.info().outputPath('cloud-card.png') })
    // An own server, and a server from before this answer (it says nothing of the cloud).
    for (const cloud of [false, undefined]) {
      state.cloud = cloud
      await page.reload({ waitUntil: 'networkidle' })
      await expect(says).toHaveText(/Tills take it one at a time/)
      await expect(page.getByTestId('desktops-rollout')).toContainText('Passed: 0')
    }
  })

  test('says why the tills with a printer wait and what ends it, and which till went back (#1672)', async ({ page }) => {
    await loginAsAdmin(page)
    const open = { turn: null, firstTillId: null, waiting: [{ desktopId: TILL_C, since: new Date().toISOString(), reason: 'printer_unproven' }] }
    const state: Parameters<typeof stub>[1] = { rollout: rollout({ ...open, printerHeld: [{ desktopId: TILL_A, why: 'left' }], wentBack: [TILL_B], noWayBack: [TILL_C] }) }
    await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await expect(page.getByTestId('rollout-printer-held')).toHaveText(/TILL-A ran this version.*press Stop, then Release again/)
    await expect(page.getByTestId('rollout-went-back')).toHaveText(/TILL-B went back from this version/)
    await expect(page.getByTestId('rollout-no-way-back')).toHaveText(/TILL-C keeps no version to go back to/)
    // A server from before it says neither.
    state.rollout = rollout(open)
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByTestId('desktops-rollout')).toContainText('TILL-C')
    await expect(page.getByTestId('rollout-printer-held')).toHaveCount(0)
    await expect(page.getByTestId('rollout-went-back')).toHaveCount(0)
    await expect(page.getByTestId('rollout-no-way-back')).toHaveCount(0)
  })

  test('Release again sends the rollout as the page read it; refused on another, it says so and reads again (#1494)', async ({ page }) => {
    await loginAsAdmin(page)
    const stopped = { state: 'stopped', stoppedBy: 'admin', stopReason: 'admin', turn: null, firstTillId: null, waiting: [] }
    const state: Parameters<typeof stub>[1] = { rollout: rollout(stopped) }
    state.act = () => {
      // A till's crash loop recorded since the page read it.
      state.rollout = rollout({ ...stopped, rev: 5, failed: [{ desktopId: TILL_A, reason: 'crash_loop' }] })
      return { status: 409, json: { code: 'rollout_changed', message: 'as the server says it' } }
    }
    const sent = await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const card = page.getByTestId('desktops-rollout')
    await expect(card).not.toContainText('Failed on')
    await card.getByTestId('rollout-release').click()
    await expect(page.getByText(/the rollout has changed since this page read it/)).toBeVisible()
    await expect(card).toContainText('Failed on: TILL-A')
    await card.getByTestId('rollout-release').click()
    await expect.poll(() => sent).toEqual(['POST /1.2.3/release {"rev":4}', 'POST /1.2.3/release {"rev":5}'])
  })

  test('a Stop that finds the rollout stopped already says so, and shows why (#1494)', async ({ page }) => {
    await loginAsAdmin(page)
    const state: Parameters<typeof stub>[1] = { rollout: rollout({ turn: null, firstTillId: null, waiting: [] }) }
    state.act = () => {
      state.rollout = rollout({ rev: 5, state: 'stopped', stoppedBy: 'failure', stopReason: 'crash_loop', turn: null, firstTillId: null, waiting: [] })
      return { json: { ok: true, stopped: false } }
    }
    await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await page.getByTestId('rollout-stop').click()
    await expect(page.getByText(/It was stopped already/)).toBeVisible()
    await expect(page.getByTestId('rollout-state')).toContainText('keeps crashing at its start')
  })

  test('a till stuck on a crash-looping version with no way back is said, with what to do, whatever version is offered (#1488)', async ({ page }) => {
    await loginAsAdmin(page)
    const offered = rollout({ version: '1.2.4', turn: null, firstTillId: null, waiting: [] })
    const old = rollout({
      state: 'stopped', stoppedBy: 'failure', stopReason: 'crash_loop_no_way_back', turn: null, firstTillId: null, waiting: [],
      failed: [{ desktopId: TILL_A, reason: 'crash_loop_no_way_back' }],
      stuck: [{ desktopId: TILL_A, name: 'TILL-A', fallback: '1.2.2', reason: 'no_rollback_kept' }],
    })
    await stub(page, { rollout: offered, offered: '1.2.4', more: [old] })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const card = page.locator('[data-testid="desktops-rollout"][data-version="1.2.3"]')
    await expect(card.getByTestId('rollout-state')).toContainText('no way back')
    await expect(card.getByTestId('rollout-stuck')).toContainText('TILL-A is stuck on version 1.2.3')
    await expect(card.getByTestId('rollout-stuck')).toContainText('No installer of the previous version was kept')
    await expect(card.getByTestId('rollout-stuck')).toContainText('install the version that worked before (1.2.2)')
    await expect(page.locator('[data-version="1.2.4"]').getByTestId('rollout-stuck')).toHaveCount(0)
  })

  test('a stop by a till that went back by itself is said in words, never as the shell\'s code (#1488)', async ({ page }) => {
    await loginAsAdmin(page)
    // The reason every shell of the turn gives with its `verdict: back`.
    await stub(page, { rollout: rollout({ state: 'stopped', stoppedBy: 'failure', stopReason: 'rolled_back', turn: null, firstTillId: null, waiting: [], failed: [{ desktopId: TILL_A, reason: 'rolled_back' }] }) })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await expect(page.getByTestId('rollout-state')).toContainText('the till went back to the version before')
    await expect(page.getByTestId('rollout-state')).not.toContainText('rolled_back')
  })

  test('each till\'s check after its update is shown with its reasons; one that came to nothing holds the rollout, with Go on without it and Stop (FR-20.128)', async ({ page }) => {
    await loginAsAdmin(page)
    const passed = { result: 'passed' }
    const none = { turn: null, firstTillId: null, waiting: [] }
    const at = new Date().toISOString()
    const held = { desktopId: TILL_A, at, outcome: 'held', holds: true, page: { result: 'not_made', reason: 'server_changed' }, bridge: passed, printer: { result: 'not_made', reason: 'moon_phase' } }
    const owed = { desktopId: TILL_B, at, outcome: 'printer_owed', holds: false, page: passed, bridge: passed, printer: { result: 'not_made', reason: 'silent_before' } }
    const state: Parameters<typeof stub>[1] = { rollout: rollout({ ...none, checks: [held, owed] }) }
    state.act = () => {
      state.rollout = rollout({ ...none, skipped: [TILL_A], checks: [{ ...held, holds: false }, owed] })
      return { json: { ok: true } }
    }
    const sent = await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const of = (till: string) => page.locator(`[data-testid="rollout-check"][data-till="${till}"]`)
    await expect(page.getByTestId('rollout-state')).toHaveText(/On hold/)
    await expect(page.getByTestId('rollout-holds')).toContainText('The check of TILL-A after its update could not be finished')
    await expect(of(TILL_A)).toContainText('TILL-A: its check could not be finished')
    // A reason the page has no words for stands as it came.
    await expect(of(TILL_A)).toContainText('Page: not checked (the server was updated meanwhile) · Link to the fiscal device: passed · Printer: not checked (moon_phase)')
    await expect(of(TILL_B)).toContainText('its printer has not answered yet')
    await expect(of(TILL_B)).toContainText('Printer: not checked (it did not answer before the update either)')
    await expect(page.getByTestId('rollout-stop')).toBeVisible()
    await page.getByTestId('desktops-rollout').screenshot({ path: test.info().outputPath('held-card.png') })

    await page.getByTestId('rollout-go-on').click()
    await expect.poll(() => sent).toEqual(['POST /1.2.3/go-on {}'])
    // Gone on without: its check stays shown, and holds nothing.
    await expect(page.getByTestId('rollout-holds')).toHaveCount(0)
    await expect(page.getByTestId('rollout-go-on')).toHaveCount(0)
    await expect(page.getByTestId('rollout-state')).toHaveText(/Tills take it one at a time/)
    await expect(of(TILL_A)).toBeVisible()
  })

  test('a till with several devices says its check of each by its name; a check that never came is said in words (FR-20.128)', async ({ page }) => {
    await loginAsAdmin(page)
    const passed = { result: 'passed' }
    const silent = { result: 'not_made', reason: 'silent' }
    const at = new Date().toISOString()
    const [first, second] = ['d1d1d1d1d1d1d1d1d1d1d1d1', 'd2d2d2d2d2d2d2d2d2d2d2d2']
    const many = { desktopId: TILL_A, at, outcome: 'printer_owed', holds: false, page: passed, bridge: passed, printer: { result: 'not_made', reason: 'silent_before' }, devices: [
      { id: first, bridge: passed, printer: passed }, { id: second, bridge: passed, printer: { result: 'not_made', reason: 'silent_before' } },
    ] }
    const one = { desktopId: TILL_B, at, outcome: 'proven', holds: false, page: passed, bridge: passed, printer: passed, devices: [{ id: first, bridge: passed, printer: passed }] }
    const never = { desktopId: TILL_C, at, outcome: 'held', holds: true, page: silent, bridge: silent, printer: silent }
    await page.route(/\/fiscal\/device(\?.*)?$/, route => route.fulfill({ json: { fiscalDevices: [{ id: first, name: 'Counter', deviceNumber: 'ED1' }, { id: second, name: 'Kitchen', deviceNumber: 'ED2' }] } }))
    await stub(page, { rollout: rollout({ turn: null, firstTillId: null, waiting: [], checks: [many, one, never] }) })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const devices = (till: string) => page.locator(`[data-testid="rollout-check"][data-till="${till}"] [data-testid="rollout-check-device"]`)
    await expect(devices(TILL_A)).toHaveText([
      /Counter \(ED1\): Link to the fiscal device: passed · Printer: passed/,
      /Kitchen \(ED2\): Link to the fiscal device: passed · Printer: not checked \(it did not answer before the update either\)/,
    ])
    await expect(devices(TILL_B)).toHaveCount(0)
    await expect(page.locator(`[data-testid="rollout-check"][data-till="${TILL_C}"]`)).toContainText('Page: not checked (the till never said what its check found)')
    await expect(page.getByTestId('rollout-go-on')).toBeVisible()
    await expect(page.getByTestId('rollout-stop')).toBeVisible()
    await page.getByTestId('desktops-rollout').screenshot({ path: test.info().outputPath('devices-card.png') })
  })

  test('a stop by a failed check says which one, in words (FR-20.128)', async ({ page }) => {
    await loginAsAdmin(page)
    const checks = [{ desktopId: TILL_A, at: new Date().toISOString(), outcome: 'back', holds: false, page: { result: 'passed' }, bridge: { result: 'failed' }, printer: { result: 'not_made' } }]
    await stub(page, { rollout: rollout({ state: 'stopped', stoppedBy: 'failure', stopReason: 'check_bridge', turn: null, firstTillId: null, waiting: [], failed: [{ desktopId: TILL_A, reason: 'check_bridge' }], checks }) })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await expect(page.getByTestId('rollout-state')).toContainText('the link to the fiscal device did not come back')
    await expect(page.getByTestId('rollout-check')).toContainText('Link to the fiscal device: failed · Printer: not checked')
    await expect(page.getByTestId('rollout-go-on')).toHaveCount(0)
  })

  test('a till that has waited a day for a free moment is marked; after three days it is listed with the advice', async ({ page }) => {
    await loginAsAdmin(page)
    await stub(page, { rollout: rollout() })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    await expect(page.getByTestId(`update-wait-${TILL_A}`)).toHaveCount(0)
    const day = page.getByTestId(`update-wait-${TILL_B}`)
    await expect(day).toBeVisible()
    await expect(day).toHaveClass(/text-warning/)
    const three = page.getByTestId(`update-wait-${TILL_C}`)
    await expect(three).toContainText('3')
    await expect(three).toHaveClass(/text-error/)
    await three.hover()
    await expect(page.getByText(/restart LGR Desktop/i)).toBeVisible()
  })

  test('on lgrai.app a till that installs at its start says that it waits for a restart, and how to make one (FR-20.131)', async ({ page }) => {
    await loginAsAdmin(page)
    await stub(page, { rollout: rollout({ turn: null, firstTillId: null, waiting: [] }), cloud: true })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    const waits = page.getByTestId(`update-wait-${TILL_C}`)
    await expect(waits).toContainText('1.2.3 waits for a restart of LGR Desktop')
    await waits.hover()
    await expect(page.getByText(/quit LGR Desktop from its icon beside the clock/i)).toBeVisible()
    // A shell that does not say so (one from before it) installs when it is free.
    await expect(page.getByTestId(`update-wait-${TILL_B}`)).toContainText('Waits for a free moment')
  })

  test('a till that waits for a stopped version is not said to wait for a free moment (#1501)', async ({ page }) => {
    await loginAsAdmin(page)
    const state = { rollout: rollout({ state: 'stopped', stoppedBy: 'admin', stopReason: 'admin', turn: null, firstTillId: null, waiting: [] }) }
    await stub(page, state)
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })
    await expect(page.getByTestId('rollout-release')).toBeVisible()
    await expect(page.getByTestId(`update-wait-${TILL_C}`)).toHaveCount(0)
  })

  test('a turn held of a version no longer offered is shown in a card of its own, and its actions name that version (mend 2)', async ({ page }) => {
    await loginAsAdmin(page)
    // The hub offers 1.2.4 now; TILL-A still holds its turn of 1.2.3, silent past its install.
    const offered = rollout({ version: '1.2.4', turn: null, firstTillId: null, waiting: [{ desktopId: TILL_C, since: new Date().toISOString(), reason: 'turn_held' }] })
    const held = rollout({ firstTillId: null, waiting: [], silentRefused: [TILL_B] })
    const sent = await stub(page, { rollout: offered, offered: '1.2.4', more: [held] })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const cards = page.getByTestId('desktops-rollout')
    await expect(cards).toHaveCount(2)
    // The card of the turn comes first, whatever its version.
    await expect(cards.first()).toHaveAttribute('data-version', '1.2.3')
    const old = page.locator('[data-testid="desktops-rollout"][data-version="1.2.3"]')
    await expect(old.getByTestId('rollout-holder')).toContainText('TILL-A')
    await expect(old.getByTestId('rollout-silent-refused')).toContainText('TILL-B')
    await expect(page.locator('[data-testid="desktops-rollout"][data-version="1.2.4"]')).toContainText('TILL-C')
    await old.getByTestId('rollout-go-on').click()
    await expect.poll(() => sent.map(s => s.split(' ').slice(0, 2).join(' '))).toEqual(['POST /1.2.3/go-on'])
  })

  test('a rollout that keeps a till refused is shown whatever its version, with "release its devices" (mend 3)', async ({ page }) => {
    await loginAsAdmin(page)
    const offered = rollout({ version: '1.2.4', turn: null, firstTillId: null, waiting: [] })
    const old = rollout({ version: '1.2.1', turn: null, firstTillId: null, waiting: [], silentRefused: [TILL_B] })
    const sent = await stub(page, { rollout: offered, offered: '1.2.4', more: [rollout({ version: '1.2.2', turn: null, firstTillId: null, waiting: [] }), old] })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const card = page.locator('[data-testid="desktops-rollout"][data-version="1.2.1"]')
    await expect(card.getByTestId('rollout-silent-refused')).toContainText('TILL-B')
    await expect(page.locator('[data-testid="desktops-rollout"][data-version="1.2.2"]')).toHaveCount(0)
    await card.getByTestId('rollout-release-devices').click()
    await expect.poll(() => sent.map(s => s.split(' ').slice(0, 2).join(' '))).toEqual([`POST /tills/${TILL_B}/release-devices`])
  })

  test('FR-20 B59: a till that somebody else installs is shown whatever its version, and released only once it is silent', async ({ page }) => {
    await loginAsAdmin(page)
    const none = { turn: null, firstTillId: null, waiting: [] }
    const old = rollout({ version: '1.2.1', ...none, alone: [{ desktopId: TILL_B, since: new Date(Date.now() - 20 * 60_000).toISOString(), silent: true }, { desktopId: TILL_C, since: new Date().toISOString(), silent: false }] })
    const sent = await stub(page, { rollout: rollout({ version: '1.2.4', ...none }), offered: '1.2.4', more: [rollout({ version: '1.2.2', ...none }), old] })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    const rows = page.locator('[data-testid="desktops-rollout"][data-version="1.2.1"]').getByTestId('rollout-alone')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('TILL-B')
    await expect(rows.last()).toContainText('TILL-C')
    await expect(rows.last().getByTestId('rollout-alone-release')).toHaveCount(0)
    await rows.first().getByTestId('rollout-alone-release').click()
    await expect.poll(() => sent.map(s => s.split(' ').slice(0, 2).join(' '))).toEqual([`POST /tills/${TILL_B}/release-devices`])
  })

  test('FR-20.128: sends a till back with a reason, only where one is kept, and says who asked and where it stands', async ({ page }) => {
    await loginAsAdmin(page)
    const state = {
      rollout: rollout({
        turn: null, state: 'stopped', stoppedBy: 'back', stopReason: 'back_admin', stoppedTill: TILL_B, stoppedWho: 'Maria Petrova',
        backAsks: [{ desktopId: TILL_B, who: 'Maria Petrova', reason: 'slow page', at: new Date().toISOString(), state: 'asked', ended: null, why: null }],
      }),
    }
    const sent = await stub(page, state)
    await page.route(/\/api\/org\/[^/]+\/desktops(\?.*)?$/, route => route.fulfill({
      json: { desktops: [{ ...desktop(TILL_A, 'TILL-A', null), wayBackTo: '0.1.9' }, desktop(TILL_B, 'TILL-B', null)], total: 2, page: 0, size: 25 },
    }))
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    await expect(page.getByTestId('rollout-state')).toContainText('Maria Petrova')
    await expect(page.getByTestId('rollout-state')).toContainText('TILL-B')
    await expect(page.getByTestId('rollout-back-ask')).toContainText('slow page')

    const menuOf = (name: string) => page.locator('tr', { hasText: name }).locator('button').first()
    await menuOf('TILL-B').click()
    await expect(page.locator('.v-overlay--active').getByText('Update now')).toBeVisible()
    await expect(page.getByTestId('desktop-go-back')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('.v-overlay--active').getByText('Update now')).toHaveCount(0)
    await menuOf('TILL-A').click()
    await page.getByTestId('desktop-go-back').click()
    await expect(page.getByTestId('go-back-dialog')).toContainText('0.1.9')
    await expect(page.getByTestId('go-back-confirm')).toBeDisabled()
    await page.getByTestId('go-back-reason').locator('input').fill('the page is slow')
    await page.getByTestId('go-back-confirm').click()
    await expect.poll(() => sent).toContain(`POST /tills/${TILL_A}/go-back {"version":"0.2.0","reason":"the page is slow"}`)
  })

  test('FR-20.128: an ask is withdrawn; Release again says first that it ends the asks; a press and a way back not made are told', async ({ page }) => {
    await loginAsAdmin(page)
    const at = new Date().toISOString()
    const ask = { id: 'ask-1', desktopId: TILL_B, who: 'Maria Petrova', reason: 'slow page', at, state: 'taken', ended: null as string | null, endedBy: null as string | null, why: null }
    const stopped = rollout({
      turn: null, state: 'stopped', stoppedBy: 'back', stopReason: 'back_person', stoppedTill: TILL_A, stoppedWho: null, backAsks: [ask],
      backPresses: [{ desktopId: TILL_A, at, times: 3 }], backNotMade: [{ desktopId: TILL_A, at, reason: 'installer_did_not_start', to: '0.1.9' }, { desktopId: TILL_C, at, reason: 'called_off', to: '0.1.9' }],
    })
    const sent = await stub(page, { rollout: stopped })
    await page.goto('/settings/desktops', { waitUntil: 'networkidle' })

    await expect(page.getByTestId('rollout-back-press')).toContainText('TILL-A')
    await expect(page.getByTestId('rollout-back-press')).toContainText('3')
    await expect(page.getByTestId('rollout-back-not-made').first()).toContainText('The installer did not start')
    await expect(page.getByTestId('rollout-back-not-made').last()).toContainText('called off')
    await expect(page.getByTestId('desktops-rollout')).not.toContainText(/installer_did_not_start|called_off/)
    // *Release again* asks first, and does nothing until it is answered.
    await page.getByTestId('rollout-release').click()
    await expect(page.getByTestId('release-dialog')).toContainText('TILL-B')
    expect(sent.filter(s => s.includes('/release'))).toEqual([])
    await page.getByTestId('release-confirm').click()
    await expect.poll(() => sent.filter(s => s.includes('/release')).length).toBe(1)
    await expect(page.getByTestId('release-dialog')).toHaveCount(0)

    await page.getByTestId('rollout-back-withdraw').click()
    await expect.poll(() => sent).toContain(`POST /tills/${TILL_B}/go-back/withdraw {"id":"ask-1"}`)
    // Over: nothing to withdraw, and *Release again* asks nothing.
    Object.assign(ask, { state: 'ended', ended: 'withdrawn', endedBy: 'Ivan Ivanov' })
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByTestId('rollout-back-ask')).toContainText('Ivan Ivanov')
    await expect(page.getByTestId('rollout-back-withdraw')).toHaveCount(0)
    await page.getByTestId('rollout-release').click()
    await expect.poll(() => sent.filter(s => s.includes('/release')).length).toBe(2)
  })
})
