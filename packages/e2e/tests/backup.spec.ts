/**
 * `admin/backup` — the FR-13.27 operator screen (gjovanov/lgr#31 P2).
 *
 * ⚠ #31 recorded backup as "not worth an e2e until the Phase 4 operator screen lands". It has
 * landed — `web/src/modules/portal/views/admin/BackupView.vue`, routed at `admin/backup`, shipped with
 * the object-storage work. So this spec is writable now, and the issue's note is stale.
 *
 * What it covers is the half of `backup.store.ts` that its own header warns about: "any
 * signed-in user can type `/admin/backup` and this store will happily call every endpoint".
 * The screen is presentation; the server's allow-list is the control. A spec that only drove
 * a configured sys-admin would test the easy path and miss the one that matters.
 *
 * `BACKUP_SYS_ADMINS` is unset on a normal dev machine, so the seeded admin is deliberately
 * NOT a backup administrator here — which is exactly the state the banner exists for. An org's
 * own admin makes and downloads its backups; restoring one is what takes the allow-list.
 */
import { test, expect } from '@playwright/test'
import { loginAsAdmin } from './helpers/login'

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page)
  await page.goto('/admin/backup', { waitUntil: 'networkidle' })
})

test('renders the screen and its history table', async ({ page }) => {
  await expect(page.getByRole('heading', { name: /backup & restore/i })).toBeVisible()
  // One line for a system administrator, another for the org's own admin: both are legitimate
  // deployments, and a spec that demands one of them is a spec people delete.
  await expect(page.getByTestId('backup-subtitle')).toHaveText(/system-administrator area|make a backup of this organisation/i)

  await expect(page.getByText(/create a backup now/i)).toBeVisible()
  await expect(page.getByText(/^backups$/i).first()).toBeVisible()
})

test('the org’s own admin is told what is theirs, and makes a backup', async ({ page }) => {
  const note = page.getByTestId('backup-org-admin-note')

  // Skipped rather than failed when the machine DOES configure a backup admin (see above).
  test.skip(!(await note.isVisible().catch(() => false)), 'BACKUP_SYS_ADMINS is configured here')

  await expect(note).toContainText(/you can make and download backups/i)
  // Two distinct reasons, and conflating them costs an operator an afternoon: nobody is
  // configured on this server, versus you personally are not on the list.
  await expect(note).toContainText(/no backup administrator is configured|not on the server/i)

  // What goes in a bundle is a system administrator's choice: an org admin's holds the records.
  await expect(page.getByRole('combobox', { name: /contents/i })).toHaveCount(0)

  const create = page.getByTestId('backup-create')
  await expect(create).toBeEnabled()
  const before = await page.getByText(/no off-site copy/i).count()
  await create.click()

  // The bundle lands in the list, marked as kept on this server only. ⚠ Or this organisation has
  // used its day's allowance, which a re-run on the same database does: then the screen must say
  // THAT, in its own words, and nothing else counts as passing.
  await expect(async () => {
    const limited = await page.getByTestId('backup-error').isVisible()
    if (limited) {
      await expect(page.getByTestId('backup-error')).toContainText(/limit of \d+ backups in 24 hours/i)
      return
    }
    expect(await page.getByText(/no off-site copy/i).count()).toBeGreaterThan(before)
  }).toPass({ timeout: 45_000 })
})

test('the navigation offers the screen to the org’s own admin', async ({ page }) => {
  // It used to be offered only to a system administrator, so an org admin reached it by typing the URL.
  await expect(page.getByTestId('nav-backup')).toBeVisible()
})

test('the screen never reveals another organisation\'s runs', async ({ page }) => {
  // `backup.controller.ts` is the one controller that compares the caller's org to the one in
  // the path (gjovanov/lgr#30). Driving it through the real UI is the end-to-end half of the
  // integration control in `tenant-isolation.flow.test.ts`.
  const token = await page.evaluate(() => localStorage.getItem('lgr_token'))
  const api = process.env.BASE_URL || 'http://localhost:4001'

  const beta = await fetch(`${api}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgSlug: 'beta-inc', username: 'admin', password: 'test123' }),
  }).then(r => r.json())

  const res = await fetch(`${api}/api/org/${beta.org._id || beta.org.id}/backup/runs`, {
    headers: { Authorization: `Bearer ${token}` },
  })

  expect(res.status).toBe(403)
})

test('restore is offered only to a backup administrator, and the page says why', async ({ page }) => {
  // ⚠ Rewritten 2026-10-28. This expected the restore section on screen, but since FR-13 Phase 4
  // (2026-09-10) it renders only for a sys-admin (`BackupView.vue`, `v-if="store.sysAdmin"`), fail
  // closed — and, as the header says, the seeded admin is deliberately NOT one here. So the test
  // asked for a section the page correctly hides. What a NON-sys-admin must see: the restore
  // surface absent, and the banner that explains the 403s (the server's allow-list is the control).
  await expect(page.getByText(/you cannot use the restore functions on this screen/i)).toBeVisible()
  await expect(page.getByText(/restore from a bundle/i)).toHaveCount(0)
  await expect(page.getByText(/a restore writes to live data/i)).toHaveCount(0)
})

/**
 * #1729: a restore outlives its connection, and an upload has a limit. The restore half answers a backup administrator
 * only, and this machine names none, so the server's answers are the spec's own here: what is under test is the screen.
 */
test.describe('a restore on a cut connection, and an upload (#1729)', () => {
  const MB = 1024 * 1024
  const run = (over: Record<string, unknown> = {}) => ({
    _id: '6a99000000000000000000f1', mode: 'inspect', status: 'running', startedAt: '2026-12-28T10:00:00.000Z',
    source: { type: 'upload', filename: '1-shop.ndjson.zst' }, ...over,
  })
  const uploaded: number[] = []

  test.beforeEach(async ({ page }) => {
    uploaded.length = 0
    await page.route('**/backup/access', route => route.fulfill({ json: { sysAdmin: true, configured: true, create: true, restore: true, uploadMaxBytes: 2 * MB } }))
    await page.route('**/backup/restores**', route => route.fulfill({ json: { runs: [] } }))
    await page.route('**/backup/upload', route => {
      uploaded.push(1)
      return route.fulfill({ json: { path: 'uploads/1-shop.ndjson.zst', filename: 'shop.ndjson.zst', bytes: 10 } })
    })
    await page.reload({ waitUntil: 'networkidle' })
  })

  const pick = (page: any, size: number) =>
    page.locator('input[type=file]').setInputFiles({ name: 'shop.ndjson.zst', mimeType: 'application/zstd', buffer: Buffer.alloc(size, 1) })

  test('an inspection whose connection is cut is followed to its end, and the page says so meanwhile', async ({ page }) => {
    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)

    // An older inspection of the same file is there before: it is not taken for this one.
    const older = run({ _id: '6a99000000000000000000f0', status: 'completed', collections: [{ name: 'Older', inBundle: 1, inLive: 1, missing: 0, differing: 0 }] })
    let cut = false
    let looks = 0
    await page.route('**/backup/restores**', route => {
      if (cut) looks++
      const mine = looks < 2 ? run() : run({ status: 'completed', warnings: [], collections: [{ name: 'Contact', inBundle: 7, inLive: 5, missing: 2, differing: 0 }] })
      return route.fulfill({ json: { runs: cut ? [mine, older] : [older] } })
    })
    await page.route('**/backup/restore/inspect', route => { cut = true; return route.abort('connectionreset') })
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()

    await expect(page.getByTestId('backup-working')).toContainText(/connection was cut, but the server has been working on it since/i)
    await expect(page.getByRole('cell', { name: 'Contact', exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('cell', { name: 'Older', exact: true })).toHaveCount(0)
    await expect(page.getByTestId('backup-working')).toHaveCount(0)
    await expect(page.getByTestId('backup-error')).toHaveCount(0)
  })

  test('a restore whose server ended is said to have stopped, with its safety copy, and to be done again', async ({ page }) => {
    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)
    await page.route('**/backup/restore/inspect', route => route.fulfill({ json: run({ status: 'completed', warnings: [], collections: [{ name: 'Contact', inBundle: 7, inLive: 5, missing: 2, differing: 0 }] }) }))
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()
    await expect(page.getByRole('cell', { name: 'Contact', exact: true })).toBeVisible()

    let sent = false
    await page.route('**/backup/restores**', route => route.fulfill({ json: { runs: sent
      ? [run({ _id: '6a99000000000000000000f2', mode: 'merge', status: 'stopped', inspectionId: '6a99000000000000000000f1', safetyFilename: 'lgr-shop-full-pre-restore.ndjson.zst' })]
      : [] } }))
    await page.route('**/backup/restore/apply', route => { sent = true; return route.abort('connectionreset') })
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()

    await expect(page.getByTestId('backup-error')).toContainText(/stopped half way.*restore it again.*lgr-shop-full-pre-restore\.ndjson\.zst/i, { timeout: 15_000 })
    await expect(page.getByTestId('backup-working')).toHaveCount(0)
    // The history says it too, for who comes to the page later.
    await expect(page.getByRole('row').filter({ hasText: 'stopped half way' })).toContainText('stopped')

    // Restored again since: the row stays, its advice goes.
    await page.route('**/backup/restores**', route => route.fulfill({ json: { runs: [
      run({ _id: '6a99000000000000000000f3', mode: 'merge', status: 'completed', startedAt: '2026-12-28T11:00:00.000Z' }),
      run({ _id: '6a99000000000000000000f2', mode: 'merge', status: 'stopped', safetyFilename: 'before.zst' }),
    ] } }))
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByRole('cell', { name: 'stopped', exact: true })).toBeVisible()
    await expect(page.getByText('stopped half way')).toHaveCount(0)
  })

  test('a replace from a backup without the cost of imported sales says so before; a way back that failed names the safety copy', async ({ page }) => {
    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)
    const inspected = run({ status: 'completed', warnings: [], collections: [{ name: 'Invoice', inBundle: 7, inLive: 7, missing: 0, differing: 7 }], costsLacking: 7 })
    await page.route('**/backup/restore/inspect', route => route.fulfill({ json: inspected }))
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()
    await expect(page.getByRole('cell', { name: 'Invoice', exact: true })).toBeVisible()
    await expect(page.getByTestId('restore-costs-lacking')).toHaveCount(0)
    await page.getByRole('radio', { name: /replace this organisation/i }).check()
    await expect(page.getByTestId('restore-costs-lacking')).toContainText(/cost of imported sales is not in this backup.*invoices this concerns: 7/i)
    await page.getByRole('radio', { name: /merge \(additive\)/i }).check()
    await expect(page.getByTestId('restore-costs-lacking')).toHaveCount(0)

    const failed = run({ _id: '6a99000000000000000000f4', mode: 'merge', status: 'failed', rolledBack: false, rollbackDetail: 'THE ROLLBACK ALSO FAILED', safetyFilename: 'before-it.zst' })
    await page.route('**/backup/restores**', route => route.fulfill({ json: { runs: [failed] } }))
    await page.route('**/backup/restore/apply', route => route.fulfill({ status: 422, json: { code: 'restore_way_back_failed', message: 'The restore did not complete', detail: 'closed', rolledBack: false, safetyFilename: 'before-it.zst' } }))
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect(page.getByTestId('backup-error')).toContainText(/putting the data back from the safety copy failed too.*incomplete.*before-it\.zst/i)
    await expect(page.getByRole('row').filter({ hasText: 'before-it.zst' })).toContainText('failed')
  })

  test('before a restore starts the page says that nobody may work meanwhile; a files bundle is no backup to choose (#1744)', async ({ page }) => {
    // The files bundle first, as a person may: nothing is chosen by it, and its files are asked for.
    await page.route('**/backup/upload', route => route.fulfill({ json: { path: 'uploads/1-shop.files.ndjson.zst', filename: 'shop.files.ndjson.zst', bytes: 10 } }))
    await page.locator('input[type=file]').setInputFiles({ name: 'shop.files.ndjson.zst', mimeType: 'application/zstd', buffer: Buffer.alloc(10, 1) })
    await expect(page.getByTestId('backup-files-uploaded')).toContainText('shop.files.ndjson.zst')
    await expect(page.getByRole('button', { name: 'Inspect', exact: true })).toBeDisabled()

    await page.route('**/backup/upload', route => { uploaded.push(1); return route.fulfill({ json: { path: 'uploads/2-shop.ndjson.zst', filename: 'shop.ndjson.zst', bytes: 10 } }) })
    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)
    await page.route('**/backup/restore/inspect', route => route.fulfill({ json: run({ status: 'completed', warnings: [], collections: [{ name: 'Contact', inBundle: 7, inLive: 5, missing: 2, differing: 0 }] }) }))
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()
    // In both modes: a merge that goes back takes it too.
    await expect(page.getByTestId('restore-nobody-works')).toContainText(/nobody may work in this organisation until the restore has ended.*lost/i)
    await page.getByRole('radio', { name: /replace this organisation/i }).check()
    await expect(page.getByTestId('restore-nobody-works')).toBeVisible()
    await page.getByRole('radio', { name: /merge \(additive\)/i }).check()

    let asked: any
    await page.route('**/backup/restore/apply', route => { asked = route.request().postDataJSON(); return route.fulfill({ json: run({ _id: '6a99000000000000000000f5', mode: 'merge', status: 'completed', warnings: [] }) }) })
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect.poll(() => asked).toMatchObject({ source: { type: 'upload', path: 'uploads/2-shop.ndjson.zst' }, restoreFiles: true })
  })

  test('a files bundle that was cut and a disk with no room are said in words; both files of a backup can be downloaded (#1744)', async ({ page }) => {
    await page.route('**/backup/runs**', route => route.fulfill({ json: { total: 2, runs: [
      { _id: '6a99000000000000000000b1', date: '2026-12-02', startedAt: '2026-12-02T02:00:00.000Z', status: 'completed', variant: 'full', filename: 'shop.ndjson.zst', filesFilename: 'shop.files.ndjson.zst', bytes: 10, documentCount: 7 },
      { _id: '6a99000000000000000000b2', date: '2026-12-01', startedAt: '2026-12-01T02:00:00.000Z', status: 'completed', variant: 'data', filename: 'older.ndjson.zst', bytes: 10, documentCount: 7 },
    ] } }))
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByTestId('backup-download-files')).toHaveCount(1)
    const asked = page.waitForRequest(/6a99000000000000000000b1\/download\?.*files=1/)
    await page.route('**/backup/*/download**', route => route.fulfill({ contentType: 'application/zstd', headers: { 'content-disposition': 'attachment; filename="shop.files.ndjson.zst"' }, body: 'x' }))
    await page.getByTestId('backup-download-files').click()
    await asked

    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)
    const inspect = async () => {
      await page.route('**/backup/restore/inspect', route => route.fulfill({ json: run({ status: 'completed', warnings: [], collections: [{ name: 'Contact', inBundle: 7, inLive: 5, missing: 2, differing: 0 }] }) }))
      await page.getByRole('button', { name: 'Inspect', exact: true }).click()
      await expect(page.getByRole('cell', { name: 'Contact', exact: true })).toBeVisible()
    }
    await inspect()
    await page.route('**/backup/restore/apply', route => route.fulfill({ status: 422, json: { code: 'restore_files_no_room', message: 'The restore did not complete', detail: 'need 8 MB', room: { needBytes: 8 * MB, freeBytes: 2 * 1024 * MB + 3 * MB, floorBytes: 2 * 1024 * MB } } }))
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect(page.getByTestId('backup-error')).toContainText(/files of this backup need 8 MB.*2 GB are free.*2 GB have to stay free for the database.*nothing was changed.*at least 5 MB/i)
    await page.route('**/backup/restore/apply', route => route.fulfill({ json: run({ _id: '6a99000000000000000000f6', mode: 'merge', status: 'completed', warnings: [], filesCut: 0 }) }))
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect(page.getByTestId('restore-files-cut')).toContainText(/its end is missing.*from what is there: 0/i)
    await expect(page.getByTestId('restore-filesLeft')).toHaveCount(0)
    // #1804: what a restore left as it was, what has another name now, and what a replace took.
    await inspect()
    await page.route('**/backup/restore/apply', route => route.fulfill({ json: run({ _id: '6a99000000000000000000f7', mode: 'merge', status: 'completed', warnings: [], filesLeft: 3, filesOwnName: 2, filesReplaced: 1 }) }))
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect(page.getByTestId('restore-filesLeft')).toContainText(/newer version of the document has their place: 3.*stayed as it was/i)
    await expect(page.getByTestId('restore-filesOwnName')).toContainText(/a name of their own.*: 2/i)
    await expect(page.getByTestId('restore-filesReplaced')).toContainText(/were replaced: 1.*safety backup/i)
    await expect(page.getByTestId('restore-files-stopped')).toHaveCount(0)
    // #1812: files that did not all come, and those that are damaged in the backup.
    await inspect()
    const stopped = run({ _id: '6a99000000000000000000f8', mode: 'replace', status: 'incomplete', warnings: [], safetyFilename: 'shop-pre-restore.ndjson.zst', filesStopped: { done: 32, of: 40 }, filesDamaged: 1, filesDamagedNames: ['docs/2026-12-20/scan.pdf'] })
    await page.route('**/backup/restores**', route => route.fulfill({ json: { runs: [stopped], total: 1 } }))
    await page.route('**/backup/restore/apply', route => route.fulfill({ json: stopped }))
    await page.getByRole('button', { name: 'Restore missing documents', exact: true }).click()
    await expect(page.getByTestId('restore-files-stopped')).toContainText(/through 32 of the backup’s 40 files and stopped/i)
    await expect(page.getByTestId('restore-files-damaged')).toContainText(/damaged in this backup.*: 1\..*docs\/2026-12-20\/scan\.pdf/i)
    await expect(page.getByText('replace · not all files came')).toBeVisible()
    await expect(page.getByText(/go back to the safety copy shop-pre-restore\.ndjson\.zst/)).toBeVisible()
  })

  test('a safety copy is chosen from the page and restored as any backup is (#1812)', async ({ page }) => {
    const inspect = () => page.getByRole('button', { name: 'Inspect', exact: true })
    await page.route('**/backup/safety-copies', route => route.fulfill({ json: { copies: [] } }))
    await page.reload({ waitUntil: 'networkidle' })
    await expect(inspect()).toBeVisible()
    await expect(page.getByTestId('backup-safety-pick')).toHaveCount(0)
    const copies = ['b', 'a'].map((n, i) => ({ filename: `shop-${n}.ndjson.zst`, path: `safety/shop-${n}.ndjson.zst`, at: `2026-12-2${8 - i}T10:00:00.000Z`, mode: i ? 'replace' : 'merge', files: !!i }))
    await page.route('**/backup/safety-copies', route => route.fulfill({ json: { copies } }))
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('backup-safety-pick').click()
    await expect(page.getByRole('option')).toHaveCount(2)
    await page.getByRole('option', { name: /before: Replace this organisation\. With the files it replaced/ }).click()
    const asked = page.waitForRequest('**/backup/restore/inspect')
    await page.route('**/backup/restore/inspect', route => route.fulfill({ json: run({ status: 'completed', warnings: ['said before it'], collections: [{ name: 'Contact', inBundle: 7, inLive: 5, missing: 2, differing: 0 }] }) }))
    await inspect().click()
    expect((await asked).postDataJSON()).toEqual({ source: { type: 'path', path: 'safety/shop-a.ndjson.zst' } })
    // The same warnings, and nothing is chosen for the person but its files.
    await expect(page.getByText('said before it')).toBeVisible()
    await expect(page.getByTestId('restore-nobody-works')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: 'Also restore the document files' })).toBeChecked()
    await expect(page.getByRole('radio', { name: /Merge \(additive\)/ })).toBeChecked()
    await page.getByRole('radio', { name: /Replace this organisation/ }).click()
    await expect(page.getByRole('button', { name: /REPLACE/ })).toBeDisabled()
  })

  test('the room for the backups is told with its numbers, and a failed one says why (#1790)', async ({ page }) => {
    const GB = 1024 * MB
    const room = { freeBytes: 6.4 * GB, totalBytes: 40 * GB, floorBytes: 2 * GB, nightBytes: 1.4 * GB, nights: 9, keep: 14, fits: 12 }
    const made = { date: '2026-12-02', startedAt: '2026-12-02T02:00:00.000Z', status: 'completed', variant: 'full', filename: 'shop.ndjson.zst', filesFilename: 'shop.files.ndjson.zst', bytes: 0.1 * GB, filesBytes: 1.3 * GB, documentCount: 7 }
    let answer: any = { runs: [{ _id: '6a99000000000000000000c1', ...made }], total: 1, room: { state: 'short', of: 'night', ...room } }
    await page.route('**/backup/runs**', route => route.fulfill({ json: answer }))
    await page.reload({ waitUntil: 'networkidle' })
    const told = page.getByTestId('backup-room')
    await expect(told).toContainText(/room for about 12 nightly backups, and 14 are set.*there are 9 now.*take 1\.4 GB.*6\.4 GB are free, and 2 GB have to stay free for the database/i)
    // The rows and the files, both.
    await expect(page.getByRole('row').filter({ hasText: '2026-12-02' })).toContainText('1.4 GB')

    const failed = { ...made, _id: '6a99000000000000000000c2', date: '2026-12-03', status: 'failed', filename: undefined, bytes: undefined, reason: 'this backup needs', reasonCode: 'no_room', room: { ...room, needBytes: 1.5 * GB, freeBytes: 2.1 * GB } }
    answer = { runs: [failed, { ...failed, _id: '6a99000000000000000000c3', date: '2026-12-01', reasonCode: undefined, room: undefined, reason: 'connection closed' }], total: 2, room: { state: 'none', of: 'night', ...failed.room } }
    await page.reload({ waitUntil: 'networkidle' })
    await expect(told).toContainText(/nightly backup was not made.*it needs 1\.5 GB\. 2\.1 GB are free.*free at least 1\.4 GB/i)
    await expect(page.getByTestId('backup-failed-why')).toHaveText([/^No room on the disk: it needs 1\.5 GB, 2\.1 GB are free, and 2 GB have to stay free for the database\. Free at least 1\.4 GB\.$/, 'connection closed'])

    // #1799: an update that found no room names what to free, and the way without a backup.
    answer = { runs: [failed], total: 1, room: { state: 'none', of: 'update', ...failed.room, floorBytes: GB, needBytes: 0.9 * GB, freeBytes: 1.2 * GB } }
    await page.reload({ waitUntil: 'networkidle' })
    await expect(told).toContainText(/server was not updated.*new version.*it needs 921\.6 MB\. 1\.2 GB are free, and 1 GB have to stay free.*free at least 717 MB.*lgr-server update apply with --no-backup/i)

    answer = { runs: [], total: 0, room: null }
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByTestId('backup-create')).toBeVisible()
    await expect(told).toHaveCount(0)
  })

  test('a refusal of a restore is said as before, and nothing is followed', async ({ page }) => {
    await pick(page, 1000)
    await expect.poll(() => uploaded.length).toBe(1)
    await page.route('**/backup/restore/inspect', route => route.fulfill({ status: 422, json: { message: 'The bundle could not be inspected', detail: 'bundle failed verification' } }))
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()
    await expect(page.getByTestId('backup-error')).toContainText('bundle failed verification')
    await expect(page.getByTestId('backup-working')).toHaveCount(0)
  })

  test('a file over the limit is refused before it is sent; one cut or refused on the way says which', async ({ page }) => {
    await pick(page, 2 * MB + 1)
    await expect(page.getByTestId('backup-error')).toContainText('this server accepts at most 2 MB')
    expect(uploaded).toEqual([])

    await page.route('**/backup/upload', route => route.fulfill({ status: 413, contentType: 'text/html', body: '<h1>413 Request Entity Too Large</h1>' }))
    await pick(page, 1000)
    await expect(page.getByTestId('backup-error')).toContainText(/a server between this page and LGR refused it/i)
    await page.route('**/backup/upload', route => route.abort('connectionreset'))
    await pick(page, 1001)
    await expect(page.getByTestId('backup-error')).toContainText(/did not arrive whole/i)
  })
})
