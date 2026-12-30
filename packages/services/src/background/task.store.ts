import { EventEmitter } from 'events'
import type { TaskInfo } from './task.types.js'
import type { WorkItem } from './work-in-flight.js'

/**
 * FR-29.28: a finished task leaves this store after `FINISHED_TASK_TTL_MS`. The store is a cache of the running tasks of
 * this process; the `BackgroundTask` row is the record, and every task route falls back to it (the document import's,
 * the files', the backup's). It used to keep every task until the process ended.
 */
export const FINISHED_TASK_TTL_MS = 10 * 60_000
const FINISHED = new Set(['completed', 'failed', 'cancelled'])

class BackgroundTaskStore extends EventEmitter {
  private tasks = new Map<string, TaskInfo>()
  /** When each finished task finished, by id. */
  private finishedAt = new Map<string, number>()
  /** When each task that runs was first set here, on a clock that never moves back. */
  private began = new Map<string, number>()

  /** Forget the tasks that finished more than `ttlMs` ago. Called on every write; exported for tests. */
  sweep(now = Date.now(), ttlMs = FINISHED_TASK_TTL_MS): number {
    let gone = 0
    for (const [id, at] of this.finishedAt) {
      if (now - at < ttlMs) continue
      this.tasks.delete(id)
      this.finishedAt.delete(id)
      gone++
    }
    return gone
  }

  /**
   * B44 (FR-20.20): the tasks this process runs now, the count the drain reads: how long each has run, in whole
   * seconds, the oldest first. The API's status says them (`backgroundTasks`, `backgroundTaskSecs`), and a way back
   * by a restart and the night's restart wait while one runs, unless it is one of the night before: so by the same clock
   * as `running`, never by the machine's, which may be corrected meanwhile (#1736).
   */
  runningSecs(now = performance.now()): number[] {
    return this.running(now).map(w => Math.floor(w.ms / 1000)).sort((a, b) => b - a)
  }

  /**
   * #1283: the same tasks by their type, for the API's word on what is still at work. How long each has run is counted
   * on a clock that a correction of the machine's does not move: an import must never look like one of the night before.
   */
  running(now = performance.now()): WorkItem[] {
    return [...this.began].map(([id, began]) => ({ name: this.tasks.get(id)?.type ?? 'task', ms: Math.max(0, now - began) }))
  }

  /** How many tasks the store holds (health, tests). */
  get size(): number {
    return this.tasks.size
  }

  get(taskId: string): TaskInfo | undefined {
    return this.tasks.get(taskId)
  }

  getByUser(userId: string): TaskInfo[] {
    return [...this.tasks.values()].filter(t => t.userId === userId)
  }

  getByOrg(orgId: string): TaskInfo[] {
    return [...this.tasks.values()].filter(t => t.orgId === orgId)
  }

  set(taskId: string, task: TaskInfo): void {
    this.sweep()
    this.tasks.set(taskId, task)
    if (FINISHED.has(String(task.status))) {
      if (!this.finishedAt.has(taskId)) this.finishedAt.set(taskId, Date.now())
      this.began.delete(taskId)
    } else {
      if (!this.began.has(taskId)) this.began.set(taskId, performance.now())
      this.finishedAt.delete(taskId)
    }
    this.emit('task:update', {
      taskId,
      status: task.status,
      progress: task.progress,
      logs: task.logs,
      result: task.result,
      error: task.error,
    })
  }

  delete(taskId: string): void {
    this.tasks.delete(taskId)
    this.finishedAt.delete(taskId)
    this.began.delete(taskId)
  }

  clear(): void {
    this.tasks.clear()
    this.finishedAt.clear()
    this.began.clear()
  }
}

export const taskStore = new BackgroundTaskStore()
