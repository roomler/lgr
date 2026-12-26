/**
 * B44 (FR-20.20): the background tasks this process runs, the count the drain reads. The API's status says them
 * (`backgroundTasks`, `backgroundTaskSecs`), and a way back by a restart and the night's restart wait while one runs
 * (`packages/server/src/helper.rs#wait_for_quiet`, `night_restart.rs#tasks_counted`).
 */
import { describe, expect, test } from 'bun:test'
import { taskStore } from 'services/background/task.store'

describe('B44: the background tasks this process runs', () => {
  test('a pending or processing task counts, with how long it has run, the oldest first; a finished one does not', () => {
    taskStore.clear()
    const now = Date.parse('2026-12-18T10:00:00Z')
    const task = (id: string, status: string, startedSecsAgo: number | null, createdSecsAgo = 0) =>
      taskStore.set(id, {
        id, orgId: 'o', userId: 'u', type: 'doc-import', status, params: {}, progress: 0, logs: [],
        startedAt: startedSecsAgo === null ? undefined : new Date(now - startedSecsAgo * 1000),
        createdAt: new Date(now - createdSecsAgo * 1000),
      } as any)
    expect(taskStore.runningSecs(now)).toEqual([])
    task('import', 'processing', 30)
    task('backup', 'processing', 4000.4)
    task('queued', 'pending', null, 5)
    for (const status of ['completed', 'failed', 'cancelled']) task(`done-${status}`, status, 60)
    expect(taskStore.runningSecs(now)).toEqual([4000, 30, 5])
    // A task that ends leaves the count at once.
    task('backup', 'completed', 4000)
    expect(taskStore.runningSecs(now)).toEqual([30, 5])
    // A clock that went back never makes an age below 0.
    expect(taskStore.runningSecs(now - 60_000)).toEqual([0, 0])
    taskStore.clear()
  })
})
