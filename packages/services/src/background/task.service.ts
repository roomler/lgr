import { randomUUID } from 'crypto'
import { BackgroundTask } from 'db/models'
import { taskStore } from './task.store.js'
import type { TaskInfo } from './task.types.js'
import { logger } from '../logger/logger.js'
import { ownerNow } from './task-owner.js'
import { countWork } from './work-in-flight.js'

/**
 * The write that ends a task, counted (#1283): the task has left the store's running ones, and an API stopped before
 * this write leaves it `processing`, to be failed as interrupted though its work was done.
 */
const writeEnd = (task: TaskInfo, update: Record<string, unknown>) =>
  countWork('task', task.type, () => BackgroundTask.findByIdAndUpdate(task.id, update).exec())

/** The ends of jobs that could not be written down, the database being away: by task, what is owed. */
const owedEnds = new Map<string, { task: TaskInfo; update: Record<string, unknown> }>()

/**
 * Writes the ends that are still owed; asked with each heartbeat, which would otherwise keep such a task `processing` for as long as
 * this process lives, and an org with a job running cannot move to its own server. How many were written.
 */
export async function writeOwedEnds(): Promise<number> {
  let written = 0
  for (const [id, { task, update }] of [...owedEnds]) {
    try {
      // Only an open one: the first write may have landed with its answer lost.
      await countWork('task', task.type, () => BackgroundTask.findOneAndUpdate({ _id: id, status: { $in: ['pending', 'processing'] } }, update).exec())
      owedEnds.delete(id)
      written++
    } catch (err) {
      logger.warn({ taskId: id, err: String(err) }, 'The end of a background task is still not written down')
    }
  }
  return written
}

export async function startJob(
  orgId: string,
  userId: string,
  type: string,
  params: Record<string, any>,
): Promise<TaskInfo> {
  const doc = await BackgroundTask.create({
    orgId,
    userId,
    type,
    status: 'processing',
    params,
    progress: 0,
    logs: [`Job started: ${type}`],
    startedAt: new Date(),
    owner: ownerNow(),
  })

  const task: TaskInfo = {
    id: String(doc._id),
    orgId,
    userId,
    type,
    status: 'processing',
    params,
    progress: 0,
    logs: [`Job started: ${type}`],
    startedAt: new Date(),
    createdAt: doc.createdAt,
  }

  taskStore.set(task.id, task)
  logger.info({ taskId: task.id, type }, 'Background task started')
  return task
}

/**
 * `stage` names what the task is doing now, as a code (#772): the task keeps it, in this process and on its row, for a
 * screen to say in the reader's language. The log line stays as it is written here. A call that names no stage leaves
 * the task's stage as it was.
 *
 * ⚠ Never rejects, nor does `failJob`: their callers run after the request has answered, where nobody catches, and an unhandled
 * rejection ends the whole process (#1852). Progress that could not be written is said by the next.
 */
export async function updateProgress(
  taskId: string,
  progress: number,
  logMessage?: string,
  stage?: string,
): Promise<void> {
  const task = taskStore.get(taskId)
  if (!task) return

  task.progress = progress
  if (logMessage) task.logs.push(logMessage)
  if (stage) task.stage = stage
  taskStore.set(taskId, task)

  await BackgroundTask.findByIdAndUpdate(taskId, {
    progress,
    ...(stage ? { stage } : {}),
    ...(logMessage ? { $push: { logs: logMessage } } : {}),
  }).exec().catch(err => logger.warn({ taskId, err: String(err) }, 'The progress of a background task could not be written down'))
}

export async function completeJob(
  taskId: string,
  result?: Record<string, any>,
): Promise<void> {
  const task = taskStore.get(taskId)
  if (!task) return

  task.status = 'completed'
  task.progress = 100
  task.result = result
  task.completedAt = new Date()
  task.logs.push('Job completed successfully')
  taskStore.set(taskId, task)

  await writeEnd(task, {
    status: 'completed',
    progress: 100,
    result,
    completedAt: new Date(),
    $push: { logs: 'Job completed successfully' },
  })

  logger.info({ taskId }, 'Background task completed')
}

/** Never rejects (see `updateProgress`): an end that cannot be written is kept, and written with a later heartbeat. */
export async function failJob(
  taskId: string,
  error: string,
): Promise<void> {
  const task = taskStore.get(taskId)
  if (!task) return

  task.status = 'failed'
  task.error = error
  task.completedAt = new Date()
  task.logs.push(`Job failed: ${error}`)
  taskStore.set(taskId, task)

  const update = { status: 'failed', error, completedAt: task.completedAt, $push: { logs: `Job failed: ${error}` } }
  try {
    await writeEnd(task, update)
  } catch (err) {
    owedEnds.set(taskId, { task, update })
    logger.warn({ taskId, err: String(err) }, 'The end of a background task could not be written down: tried again with the next heartbeat')
  }

  logger.error({ taskId, error }, 'Background task failed')
}
