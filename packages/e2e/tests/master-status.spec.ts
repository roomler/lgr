import { test, expect } from '@playwright/test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { master, masterSignIn } from './helpers/master'

/**
 * FR-20.98, FR-20.50 — a master's own status page (`/settings/server`, `scripts/master-stack.ts`).
 *
 * On the server itself, for the org's admins, offline above all: what the supervisor last wrote of
 * itself (`state/status.json`), what this database says of the org, and the trader's Прил. 32 fields
 * ready to copy. Here the supervisor's file is the stack's, in its shape (`status_file.rs`); the VM
 * lanes are where a real supervisor writes it. A supervisor that stopped writing is called out: the
 * page must never present an old status as the server's present.
 */
test.skip(!master.url, 'no master to run against: run packages/e2e/scripts/master-stack.ts')

const statusFile = process.env.E2E_MASTER_STATUS_FILE || ''
const supto = process.env.E2E_MASTER_SUPTO || ''

test.describe('a master\'s status page', () => {
  test('the supervisor fresh, the org homed here, and Прил. 32 ready to copy', async ({ page }) => {
    await masterSignIn(page)
    await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
    const machine = page.locator('[data-test="server-machine"]')
    await expect(machine).toBeVisible({ timeout: 15000 })
    await expect(page.locator('[data-test="server-stale"]')).toHaveCount(0)
    await expect(page.locator('[data-test="server-supto"]')).toHaveText(supto)
    await expect(machine).toContainText('0.0.0-e2e')
    await expect(machine).toContainText('mongod: running')
    // The org is written here, and the till paired at setup is counted ("1 online of 1").
    const org = page.locator('[data-test="server-org"]')
    await expect(org).toContainText('On this server')
    // ⚠ No `\b`: the next label's text follows the digit with no space ("…of 1Fiscal devices").
    await expect(org).toContainText(/online of 1(?!\d)/)
    const pril32 = page.locator('[data-test="server-pril32"]')
    await expect(pril32).toContainText(master.lanUrl)
    await expect(pril32).toContainText('MongoDB')
    await expect(pril32).toContainText(supto)
    await expect(page.locator('[data-test="pril32-copy"]')).toBeEnabled()
  })

  // FR-20 plan step P1-2: the oplog's reach (FR-20.101) is on the page as a value once the oplog
  // wraps, and the database's version stands beside what its data is compatible with. The stack is a
  // new server, so its own status says neither: here the file says what a supervisor writes later
  // (`status_file.rs`, `fcv.rs`).
  test('the database history line with a value, and the database beside what its data is compatible with', async ({ page }) => {
    const fresh = readFileSync(statusFile, 'utf8')
    const says = (over: object) => writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), ...over, writtenAt: new Date().toISOString() }))
    const oplog = page.locator('[data-test="server-oplog"]')
    const database = page.locator('[data-test="server-database"]')
    const behind = page.locator('[data-test="server-database-behind"]')
    writeFileSync(`${statusFile}.frozen`, '')
    try {
      says({})
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      const machine = page.locator('[data-test="server-machine"]')
      await expect(machine).toContainText('Database history', { timeout: 15000 })
      // A new server: its oplog has not wrapped, so nothing is lost however long a capture stops.
      await expect(oplog).toHaveText('Not full yet')
      await expect(database).toHaveCount(0)

      // Wrapped, reaching nine days back; and the data at its binaries' release.
      says({ oplogWindowSecs: 9 * 86_400, database: { version: '7.0.30', compatibility: '7.0', binaries: '7.0', state: 'current', reason: null, error: null, behindSince: null } })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(oplog).toHaveText('9 days', { timeout: 15000 })
      await expect(database).toHaveText('7.0.30, compatibility version 7.0')
      await expect(behind).toHaveCount(0)

      // Data that lags its binaries: both versions at once, and from the second day, why.
      const lagging = (hours: number) => ({ database: { version: '8.0.4', compatibility: '7.0', binaries: '8.0', state: 'manual', reason: null, error: null, behindSince: new Date(Date.now() - hours * 3600_000).toISOString() } })
      says(lagging(2))
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(database).toHaveText('8.0.4, compatibility version 7.0', { timeout: 15000 })
      await expect(behind).toHaveCount(0)
      says(lagging(30))
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(behind).toContainText('the data is still compatible with 7.0, and the database is 8.0', { timeout: 15000 })
      await expect(behind).toContainText('this installation never raises it by itself')
    } finally {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date().toISOString() }))
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })

  // FR-20 plan step P1-2: what the supervisor says in its own words stands in an element of its own,
  // a refused version is said with or without an offer, and the operator's own database is named.
  test('why the version waits, a refused version, and the operator\'s own database', async ({ page }) => {
    const fresh = readFileSync(statusFile, 'utf8')
    const says = (over: object) => writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), ...over, writtenAt: new Date().toISOString() }))
    const database = page.locator('[data-test="server-database"]')
    const behind = page.locator('[data-test="server-database-behind"]')
    const said = page.locator('[data-test="server-database-said"]')
    const refusedLine = page.locator('[data-test="server-update-refused"]')
    const refusedReason = page.locator('[data-test="server-update-refused-reason"]')
    const since = new Date(Date.now() - 30 * 3600_000).toISOString()
    const lagging = { version: '8.0.4', compatibility: '7.0', binaries: '8.0', behindSince: since }
    writeFileSync(`${statusFile}.frozen`, '')
    try {
      // Waiting, and not for a confirmation: the page says only that it is not raised, and the reason is the supervisor's.
      says({ database: { ...lagging, state: 'waiting', reason: 'the update state cannot be read (access denied)', error: null } })
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      await expect(behind).toContainText('the version is not raised yet', { timeout: 15000 })
      await expect(said).toHaveText('the update state cannot be read (access denied)')
      await expect(refusedLine).toHaveCount(0)

      // A raise that fails: the answer it got, apart from the sentence.
      says({ database: { ...lagging, state: 'failing', reason: null, error: 'no answer within 120 s' } })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(behind).toContainText('raising it fails', { timeout: 15000 })
      await expect(said).toHaveText('no answer within 120 s')

      // The operator's own database: named, with no version and no lag.
      says({ database: { version: null, compatibility: null, binaries: null, state: 'external', reason: null, error: null, behindSince: null } })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(database).toHaveText('The operator\'s own database: the one in the package is not used', { timeout: 15000 })
      await expect(behind).toHaveCount(0)

      // A refused version with no offer for it (a server with no link, or automatic updates off).
      const reason = 'its database is mongod 9.0.1, which opens data compatible with 8.0 and 9.0, and this server\'s data is compatible with 7.0'
      const updateRefused = { version: '0.9.5', at: new Date(Date.now() - 3600_000).toISOString(), reason }
      says({ updateRefused })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(refusedLine).toContainText('0.9.5 was refused on', { timeout: 15000 })
      await expect(refusedLine).toContainText('the server stays on 0.0.0-e2e')
      await expect(refusedReason).toHaveText(reason)

      // The update line says it already when lgrai.app offers that version: it is not said twice.
      says({ updateRefused, update: { ...JSON.parse(fresh).update, state: 'failing', available: '0.9.5', error: `not switched to: ${reason}`, nextTryAt: null } })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-test="server-machine"]')).toContainText('0.9.5 fails to install', { timeout: 15000 })
      await expect(refusedLine).toHaveCount(0)
    } finally {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date().toISOString() }))
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })

  test('a supervisor that stopped writing its status is said to have', async ({ page }) => {
    const fresh = readFileSync(statusFile, 'utf8')
    writeFileSync(`${statusFile}.frozen`, '')
    try {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date(Date.now() - 10 * 60_000).toISOString() }))
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-test="server-stale"]')).toBeVisible({ timeout: 15000 })
    } finally {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date().toISOString() }))
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })

  test('the history line, and why thirty days of it are not kept (FR-20.15)', async ({ page }) => {
    const fresh = readFileSync(statusFile, 'utf8')
    writeFileSync(`${statusFile}.frozen`, '')
    // The supervisor's status with the routine's object and the window it measured, as it writes them.
    const put = (oplogRetention: unknown, oplogWindowSecs: number | null = null) =>
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), oplogRetention, oplogWindowSecs, writtenAt: new Date().toISOString() }))
    try {
      const gib = 2 ** 30
      const day = 86_400
      const low = { wantHours: 720, hours: 0, kept: false, reason: 'disk_low', freeBytes: 5 * gib, totalBytes: 100 * gib, floorBytes: 10 * gib, resumeBytes: 20 * gib, error: null, checkedAt: new Date().toISOString() }
      const kept = { ...low, hours: 720, kept: true, reason: null, freeBytes: 60 * gib }
      const noDisk = { freeBytes: null, totalBytes: null, floorBytes: null, resumeBytes: null }
      put(low)
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      const machine = page.locator('[data-test="server-machine"]')
      await expect(machine).toBeVisible({ timeout: 15000 })
      // The history line is still there, and beside it whether it keeps thirty days, and why not.
      await expect(machine).toContainText('Database history')
      const line = page.locator('[data-test="server-oplog-retention"]')
      const text = page.locator('[data-test="server-oplog-retention-text"]')
      const detail = page.locator('[data-test="server-oplog-retention-error"]')
      const disk = (free: string) => `${free} GB free on the data disk: under 10.0 GB the history is cut back to its size, and it holds 30 days again from 20.0 GB free`
      /** One state: the sentence, whether it is red, and the database's own words below it. */
      async function shows(sentence: string, red: boolean, error: string | null = null) {
        await expect(text).toHaveText(sentence, { timeout: 15000 })
        if (red) await expect(line).toHaveClass(/text-error/)
        else await expect(line).not.toHaveClass(/text-error/)
        if (error) await expect(detail).toHaveText(error)
        else await expect(detail).toHaveCount(0)
      }
      async function state(oplogRetention: unknown, oplogWindowSecs: number | null = null) {
        put(oplogRetention, oplogWindowSecs)
        await page.reload({ waitUntil: 'domcontentloaded' })
      }
      await shows(`30 days not kept · ${disk('5.0')}`, true)
      // Given up, it stays so until the margin, with more than the floor free: the line must still be true.
      await state({ ...low, freeBytes: 15 * gib })
      await shows(`30 days not kept · ${disk('15.0')}`, true)
      // Kept: said as such, and nothing more; also with a window that reaches past thirty days.
      await state(kept)
      await shows('At least 30 days', false)
      await state(kept, 40 * day)
      await shows('At least 30 days', false)
      // Kept, while the window measured is shorter: how far it reaches so far, never "at least".
      await state(kept, 3 * day)
      await shows('Keeps 30 days: it reaches back 3 days so far', false)
      // A start the database has not answered yet: being checked, not an alarm.
      await state({ ...low, ...noDisk, hours: null, kept: null, reason: 'checking', error: 'no administrator password yet' })
      await shows('Checking, as the database starts', false)
      // It answered before and does not now: an alarm, with the database's own words below.
      await state({ ...low, hours: null, kept: null, reason: 'unreadable', error: 'no answer within 20 s' })
      await shows('Not known: the database did not answer', true, 'no answer within 20 s')
      // Under the floor, and the give-up did not take: still kept, and it may still grow.
      await state({ ...low, hours: 720, kept: true, error: 'no answer within 20 s' })
      await shows(`At least 30 days · ${disk('5.0')} · the database did not take the change: the history may still grow, and it is tried again`, true, 'no answer within 20 s')
      // Free space that cannot be read: kept on a recent reading, said, and red.
      await state({ ...kept, ...noDisk, reason: 'disk_unknown' })
      await shows('At least 30 days · the free space on the data disk is not known: if that lasts, the history no longer keeps 30 days', true)
      // ... and given up once no recent reading left room.
      await state({ ...kept, ...noDisk, hours: 0, kept: false, reason: 'disk_unknown' })
      await shows('30 days not kept · the free space on the data disk is not known', true)
      // A raise the database refused with room on the disk: a reason of its own, its words as detail.
      await state({ ...kept, hours: 0, kept: false, reason: 'command_failed', error: 'replSetResizeOplog: not authorized' })
      await shows('30 days not kept · the database did not take the change, which is tried again', true, 'replSetResizeOplog: not authorized')
    } finally {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date().toISOString() }))
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })

  // FR-20.152 (B48): the way back to the version before, asked here. The file says what a supervisor writes of it
  // (`way_back_page.rs`); no update helper runs in this stack, so the ask stands, as one does until the helper takes it.
  test('the way back is asked with a reason, after what it does is said, and then stands', async ({ page }) => {
    const fresh = readFileSync(statusFile, 'utf8')
    const goBack = { from: '0.1.20', to: '0.1.19', by: 'restart', confirmedAt: '2026-12-28T06:00:00Z', refused: null as string | null, goingBack: null, last: null, asksTaken: [] }
    const says = (over: object) => writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), goBack: { ...goBack, ...over }, writtenAt: new Date().toISOString() }))
    const card = page.locator('[data-test="server-way-back"]')
    const dialog = page.locator('[data-test="way-back-dialog"]')
    writeFileSync(`${statusFile}.frozen`, '')
    try {
      says({ to: null, refused: 'settled' })
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      await expect(card.locator('[data-test="way-back-why"]')).toContainText('has settled', { timeout: 15000 })
      await expect(card.locator('[data-test="way-back-ask"]')).toHaveCount(0)

      says({})
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(card.locator('[data-test="way-back-intro"]')).toContainText('0.1.19', { timeout: 15000 })
      await card.locator('[data-test="way-back-ask"]').click()
      await expect(dialog).toContainText('nothing is lost')
      await expect(dialog).toContainText('The server restarts')
      await expect(dialog).toContainText('stands for 60 minutes')
      const confirm = dialog.locator('[data-test="way-back-confirm"]')
      await expect(confirm).toBeDisabled()
      await dialog.locator('[data-test="way-back-reason"] input').fill('A wrong total on every receipt')
      // The server moved on while the dialog was open: refused in words, and nothing is asked.
      says({ from: '0.1.21', to: '0.1.20' })
      await confirm.click()
      await expect(dialog.locator('[data-test="way-back-error"]')).toContainText('Another version runs')
      says({})
      await confirm.click()
      await expect(dialog).toHaveCount(0)
      await expect(card.locator('[data-test="way-back-now"]')).toContainText('from 0.1.20 to 0.1.19')
      await expect(card).toContainText('A wrong total on every receipt')
      // It stands over a reload, and offers no second one.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(card.locator('[data-test="way-back-now"]')).toBeVisible({ timeout: 15000 })
      await expect(card.locator('[data-test="way-back-ask"]')).toHaveCount(0)
      // Until when it stands, and taken back: it is over, and may be asked again.
      await expect(card.locator('[data-test="way-back-until"]')).toContainText('the ask ends and nothing changes')
      await card.locator('[data-test="way-back-take-back"]').click()
      await expect(card.locator('[data-test="way-back-last"]')).toContainText('It was taken back')
      await expect(card.locator('[data-test="way-back-ask"]')).toBeVisible()
    } finally {
      writeFileSync(statusFile, fresh)
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })
})
