import { config } from 'config'
import type { SchedulerDef } from 'services/scheduler/registry'

/**
 * The scheduled jobs of an API, which `unified.ts` hands to `startSchedulers` in this order. A list of its own, so that a
 * test can hold what each is called with.
 *
 * #1283: a job that asks for its hour or its day takes `due`, never the clock: a run a handover's pause put off past
 * midnight is still that night's.
 */
export async function scheduledJobs(): Promise<SchedulerDef[]> {
  /** A scheduler whose module is imported when it starts, so a broken import fails only it. */
  const lazy = <M>(load: () => Promise<M>, run: (m: M, due: Date) => Promise<unknown>) => {
    let mod: M
    return { load: async () => { mod = await load() }, tick: (due: Date) => run(mod, due) }
  }

  const owner = await import('services/background/task-owner')
  const tasks = await import('services/background/task.service')
  return [
    // FR-24.46: a device marked `online` that no live presence row holds (on any pod) is `offline`.
    {
      name: 'fiscal-presence', where: 'every-pod', intervalMs: 10_000, immediate: true,
      ...lazy(() => import('services/biz/fiscal-presence.service'), m => m.markUnheldDevicesOffline()),
    },
    // NTP time verification at start (the immediate tick), then every 6 hours by default.
    {
      name: 'fiscal-time-sync', where: 'every-pod', intervalMs: config.supto.timeSyncIntervalMs, immediate: true,
      ...lazy(() => import('fiscal/time-sync.service'), m => m.runTimeSyncCycle()),
    },
    // FR-11.5 (#21) — daily digest. `checkIntervalMs: 0` disables it; .env.test sets that so no
    // test ever mails. The tick is cheap and decides per org, in the org's own timezone, whether
    // its hour has come. The immediate pass catches up today after a restart past the hour.
    {
      name: 'daily-digest', where: 'every-pod', intervalMs: config.digest.checkIntervalMs, immediate: true,
      ...lazy(() => import('services/biz/digest/digest-runner.service'), (m, due) => m.digestTick(due)),
    },
    // FR-9.11 (#1349) — a till session somebody forgot closes by itself at its org's time, on the org's home. Every
    // pod: each closes on the devices it holds, and the close's own claim is the lock. The immediate pass catches up a
    // time a restart missed.
    {
      name: 'session-auto-close', where: 'every-pod', intervalMs: config.sessionAutoClose.checkIntervalMs, immediate: true,
      ...lazy(() => import('./invoicing/lib/session-auto-close.js'), m => m.autoCloseTick()),
    },
    // FR-25 R3 — the shadow ledger posted each night after the import (04:00 Sofia), for every org homed here whose
    // shadow a person started. `one`: it writes, so one process at a time. No immediate pass: the hour decides, and a
    // night a restart missed is caught up by the next, whose window is the whole shadow.
    {
      name: 'shadow-sales', where: 'one', intervalMs: config.shadowSales.checkIntervalMs, immediate: false,
      ...lazy(() => import('services/biz/accounting-books/shadow-nightly.service'), (m, due) => m.shadowNightlyTick({ now: due })),
    },
    // #994 (#929 §7.4) — each night (02:00 Sofia), on global and on every master, the invoices' stored running numbers
    // held against the numbers themselves, for every org homed here. Reads only; a mismatch is logged, audited, kept for
    // the health and fails the tick. `one`: its audit rows once. No immediate pass: the hour decides.
    {
      name: 'invoice-number-check', where: 'one', intervalMs: config.invoiceNumberCheck.checkIntervalMs, immediate: false,
      ...lazy(() => import('services/biz/invoice-number-check.service'), (m, due) => m.invoiceNumberCheckTick({ now: due })),
    },
    // FR-20.61 (P3-1b, P3-2b) — a master's capture of its own writes: one tailer under a lease, kept
    // running by this tick, and every org homed here captured. It ticks on every master because it
    // follows the link (Full: on), which can change while the API runs; LGR_REPLICATION=off stops it
    // for good, and global never runs it.
    {
      name: 'replication-capture', where: 'one', intervalMs: config.node.role === 'master' && config.replication.capture !== false ? 5_000 : 0, immediate: true,
      ...lazy(() => import('services/biz/replication/engine'), m => m.captureTick()),
    },
    // FR-13.10 (#24) — per-org backups. The claim is the unique {orgId, kind, date} on BackupRun.
    {
      name: 'backup', where: 'every-pod', intervalMs: config.backup.checkIntervalMs, immediate: true,
      ...lazy(() => import('services/biz/backup/backup-runner.service'), (m, due) => m.backupTick(due)),
    },
    // FR-13.43–13.46 (#24) — retention. Global and bounded by `batchSize`: a row 366 days old is
    // 366 days old in every timezone.
    // ⚠ Registered AFTER the backup scheduler on purpose. It is the only scheduled job that
    // destroys data, and its immediate pass must not run ahead of the backup's.
    {
      name: 'retention', where: 'one', intervalMs: config.retention.checkIntervalMs, immediate: true,
      ...lazy(() => import('services/biz/retention/retention.service'), m => m.retentionTick()),
    },
    // FR-14.19 (#57) — reap ephemeral desktops that stopped reporting. ⚠ Only `ephemeral: true`
    // rows: the field lanes' throwaway VMs, never a till whose shop lost its connection.
    {
      name: 'desktop-reaper', where: 'one', intervalMs: config.desktop.reaperIntervalMs, immediate: true,
      ...lazy(() => import('services/biz/desktop/desktop.service'), m => m.reapEphemeralDesktops()),
    },
    // FR-20.2 (P2-1) — on global, reap ephemeral masters silent for 24 h. ⚠ Only `ephemeral: true`
    // rows: the field lanes' throwaway masters, never a shop's whose internet is down.
    {
      name: 'node-reaper', where: 'one', intervalMs: config.node.role === 'global' ? config.node.reaperIntervalMs : 0, immediate: true,
      ...lazy(() => import('services/biz/node/node.service'), m => m.reapEphemeralNodes()),
    },
    { name: 'licence-grace-mail', where: 'every-pod', intervalMs: config.node.role === 'global' ? config.licence.graceMailIntervalMs : 0, immediate: true, ...lazy(() => import('services/biz/licence/grace-mail.service'), m => m.graceMailTick()) }, // FR-20.55 (B38): on global, a linked server's org admins once a day in its licence's grace; the org's row is the day's claim
    // FR-20.43 (P2-5) — on a master, its people's changes on lgrai.app, which end their sessions here.
    {
      name: 'identity-feed', where: 'one', intervalMs: config.node.role === 'master' ? config.identityFeed.intervalMs : 0, immediate: true,
      ...lazy(() => import('services/biz/identity/identity-feed.service'), m => m.identityFeedTick()),
    },
    // FR-20.42 (B29) — on a linked master, the joins of its invitations accepted on lgrai.app: the person, then the
    // membership, then the acknowledgement. People come down at the identity feed's pace (IDENTITY_FEED_INTERVAL_MS).
    {
      name: 'member-joins', where: 'one', intervalMs: config.node.role === 'master' ? config.identityFeed.intervalMs : 0, immediate: true,
      ...lazy(() => import('services/biz/identity/member-join-take.service'), m => m.memberJoinsTick()),
    },
    // FR-20.40 (P2-4c) — on a master, its seal key's public half where the supervisor signs it into
    // its token assertions: before registration too, so the first token already carries it.
    {
      name: 'seal-key', where: 'one', intervalMs: config.node.role === 'master' && config.node.sealPubFile ? 10 * 60_000 : 0, immediate: true,
      ...lazy(() => import('services/biz/node/node-seal-key'), m => m.publishSealKey()),
    },
    // FR-20.79 (P3-6a) — moving an org to its master: on global, a frozen move's copy once the home
    // cache has run out; on a master, its moves on global (take the copy, then the home).
    {
      name: 'move-tick', where: 'one', intervalMs: config.node.role === 'global' ? config.move.tickMs : 0, immediate: true,
      ...lazy(() => import('services/biz/move/move.service'), m => m.moveTick()),
    },
    // FR-20.80 (P3-6c) — a move back: on global, a verified one's files put back in place and its
    // flip, after which the master's bulk socket is welcomed again (it pages the org no more).
    {
      name: 'move-back-tick', where: 'one', intervalMs: config.node.role === 'global' ? config.move.tickMs : 0, immediate: true,
      ...lazy(
        async () => ({ back: await import('services/biz/move/move-back.service'), uplink: await import('./websocket/uplink.js') }),
        m => m.back.moveBackTick(new Date(), { flippedBack: nodeId => m.uplink.rewelcomeNode(nodeId) }),
      ),
    },
    // FR-20.51 (P3-7) — on a master: the journal against its mark, the legal counters against theirs
    // (#549: beside the database and on the backup drive, capture or not), and what lgrai.app says of
    // this server (a clone alarm, pages refused as a history that went back, how far it holds the
    // journal). Any of them locks legal numbering. From the start: a reverted disk is caught by the
    // backup drive's copy, or, linked, by lgrai.app's watermark.
    {
      name: 'series-lock-tick', where: 'one', intervalMs: config.node.role === 'master' ? 60_000 : 0, immediate: true,
      // Then what it says of each org goes to lgrai.app, for the Servers page there.
      ...lazy(
        async () => ({ lock: await import('services/biz/home/series-lock.service'), mark: await import('services/biz/home/legal-mark.service') }),
        async m => {
          const locked = (await m.lock.journalHwmTick()) + (await m.mark.legalMarkTick()) + (await m.lock.lanCloneTick()) + (await m.lock.linkAlarmsTick())
          await m.lock.reportOrgState()
          return locked
        },
      ),
    },
    // FR-20.70 (P3-7f) — after this master lost the record of its changes, lgrai.app's copy of each
    // org written here is made equal to it again: the copy's ids asked for and journaled again.
    {
      name: 'mirror-reconcile-tick', where: 'one', intervalMs: config.node.role === 'master' ? 60_000 : 0, immediate: true,
      ...lazy(() => import('services/biz/replication/reconcile'), m => m.mirrorReconcileTick()),
    },
    // B32 (#1101) — on lgrai.app: the mirrored files no row of their org names any more, counted, and removed
    // after thirty days only where `MIRROR_FILES_SWEEP=remove`.
    {
      name: 'mirror-sweep', where: 'one', intervalMs: config.node.role === 'global' ? config.mirror.sweepIntervalMs : 0, immediate: true,
      ...lazy(() => import('services/biz/replication/mirror-sweep'), m => m.mirrorSweepTick()),
    },
    // FR-20.84 (P3-6e) — the audited import of a fenced export a person asked for: one batch a tick,
    // under a lease, so a crash or another pod repeats nothing.
    {
      name: 'fenced-import-tick', where: 'one', intervalMs: config.node.role === 'global' ? config.move.tickMs : 0, immediate: true,
      ...lazy(() => import('services/biz/move/fenced-import.service'), m => m.fencedImportTick()),
    },
    // FR-20.71 (P3-7g) — on a master: what a re-seed kept, brought into the books once a person asks.
    {
      name: 'kept-import-tick', where: 'one', intervalMs: config.node.role === 'master' ? config.move.tickMs : 0, immediate: true,
      ...lazy(() => import('services/biz/move/kept-import.service'), m => m.keptImportTick()),
    },
    // B42: on a master, the round decides the requests to remove the old copy an org left here, removes each
    // confirmed copy under its fence, lifts the fence and reports the removal to lgrai.app.
    {
      name: 'old-copy-round', where: 'one', intervalMs: config.node.role === 'master' ? config.move.tickMs : 0, immediate: true,
      ...lazy(() => import('services/biz/move/old-copy-removal.service'), m => m.oldCopyRound()),
    },
    {
      name: 'move-worker', where: 'one', intervalMs: config.node.role === 'master' ? config.move.workerMs : 0, immediate: true,
      ...lazy(
        async () => ({ worker: await import('services/biz/move/move-worker.service'), fiscal: await import('fiscal/in-flight') }),
        // A move back is refused while a fiscal device of this process prints.
        m => m.worker.moveWorkerTick(new Date(), fetch, m.fiscal.fiscalInFlight),
      ),
    },
    // FR-20.86 (P2-6) — on a master, the outbox: mail global sends on its behalf. 0 disables it.
    {
      name: 'outbox', where: 'one', intervalMs: config.node.role === 'master' ? config.outbox.intervalMs : 0, immediate: true,
      ...lazy(() => import('services/biz/relay/outbox-worker'), m => m.outboxTick()),
    },
    // FR-20.54 (AC 26) — on lgrai.app, every pod writes what it counted of the masters' traffic.
    {
      name: 'node-traffic', where: 'every-pod', intervalMs: config.node.role === 'global' ? 30_000 : 0,
      ...lazy(() => import('services/biz/node/node-traffic'), m => m.flushTraffic()),
    },
    // FR-20.23 — background tasks: this process's heartbeat on the tasks it runs, and failing the
    // tasks whose process stopped (a deploy, a crash), so no screen polls a dead task for a week.
    { name: 'task-heartbeat', where: 'every-pod', intervalMs: owner.HEARTBEAT_MS, tick: async () => { await tasks.writeOwedEnds(); return owner.heartbeatOwnedTasks() } },
    { name: 'orphaned-task-reaper', where: 'every-pod', intervalMs: 60_000, immediate: true, tick: () => owner.failOrphanedTasks() },
    // FR-29.16: the journal entries still owed (`postingjobs`), tried again with a growing delay. Every pod may run it.
    {
      name: 'postings', where: 'every-pod', intervalMs: config.postings.drainIntervalMs, immediate: true,
      ...lazy(() => import('services/biz/postings/posting.service'), m => m.drainPostings()),
    },
  ]
}
