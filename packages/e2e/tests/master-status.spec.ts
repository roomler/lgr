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
    try {
      const gib = 2 ** 30
      const low = { wantHours: 720, hours: 0, kept: false, reason: 'disk_low', freeBytes: 5 * gib, totalBytes: 100 * gib, floorBytes: 10 * gib, resumeBytes: 20 * gib, error: null, checkedAt: new Date().toISOString() }
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), oplogRetention: low, writtenAt: new Date().toISOString() }))
      await masterSignIn(page)
      await page.goto('/settings/server', { waitUntil: 'domcontentloaded' })
      const machine = page.locator('[data-test="server-machine"]')
      await expect(machine).toBeVisible({ timeout: 15000 })
      // The history line is still there, and beside it whether it keeps thirty days, and why not.
      await expect(machine).toContainText('Database history')
      const retention = page.locator('[data-test="server-oplog-retention"]')
      const reason = (free: string) => `Less than 30 days · ${free} GB free on the data disk: under 10.0 GB the history is cut back to its size, and it holds 30 days again from 20.0 GB free`
      await expect(retention).toHaveText(reason('5.0'))
      // Given up, it stays so until the margin, with more than the floor free: the line must still be true.
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), oplogRetention: { ...low, freeBytes: 15 * gib }, writtenAt: new Date().toISOString() }))
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(retention).toHaveText(reason('15.0'), { timeout: 15000 })
      // Kept: said as such, and nothing more.
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), oplogRetention: { ...low, hours: 720, kept: true, reason: null, freeBytes: 60 * gib }, writtenAt: new Date().toISOString() }))
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(retention).toHaveText('At least 30 days', { timeout: 15000 })
    } finally {
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(fresh), writtenAt: new Date().toISOString() }))
      rmSync(`${statusFile}.frozen`, { force: true })
    }
  })
})
