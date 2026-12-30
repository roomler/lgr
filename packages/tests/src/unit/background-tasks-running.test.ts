/**
 * B44 (FR-20.20): the background tasks this process runs, the count the drain reads. The API's status says them
 * (`backgroundTasks`, `backgroundTaskSecs`), and a way back by a restart and the night's restart wait while one runs
 * (`packages/server/src/helper.rs#wait_for_quiet`, `night_restart.rs#tasks_counted`).
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { taskStore } from 'services/background/task.store'

afterEach(() => { setSystemTime(); taskStore.clear() })

const task = (id: string, status: string, startedAt?: Date) =>
  taskStore.set(id, { id, orgId: 'o', userId: 'u', type: 'doc-import', status, params: {}, progress: 0, logs: [], startedAt, createdAt: new Date() } as any)

describe('B44: the background tasks this process runs', () => {
  test('a pending or processing task counts, with how long it has run, the oldest first; a finished one does not', async () => {
    taskStore.clear()
    expect(taskStore.runningSecs()).toEqual([])
    task('backup', 'processing')
    await Bun.sleep(1_100)
    task('import', 'processing')
    task('queued', 'pending')
    for (const status of ['completed', 'failed', 'cancelled']) task(`done-${status}`, status)
    const now = performance.now()
    expect(taskStore.runningSecs(now)).toEqual([1, 0, 0])
    expect(taskStore.runningSecs(now + 4000_000)).toEqual([4001, 4000, 4000])
    // Written again as it goes on, it has run since its first word.
    task('backup', 'processing', new Date())
    expect(taskStore.runningSecs(now + 4000_000)).toEqual([4001, 4000, 4000])
    // A task that ends leaves the count at once.
    task('backup', 'completed')
    expect(taskStore.runningSecs(now)).toEqual([0, 0])
  })

  test('#1736: the machine\'s clock set forward or back by days changes no age: a task that runs is never one of the night before', () => {
    taskStore.clear()
    task('import', 'processing', new Date())
    for (const days of [3, -3]) {
      setSystemTime(new Date(Date.now() + days * 86_400_000))
      expect(taskStore.runningSecs()).toEqual([0])
    }
  })
})
