import { BackgroundTask } from 'db/models'
import { grantOf } from '../biz/access/evaluate.js'
import type { ImportActor } from '../biz/doc-import/target-access.js'
import { taskStore } from './task.store.js'

/**
 * What a route that answers a job by its id says of it, or null: then the route answers 404, as for an id of nothing.
 *
 * ⚠ A job's result is what its starter was shown: prices, costs, contacts, a backup's file. The id alone opens none of
 * it (#1551): only a job of the kinds the door itself starts (`types`), and only to the person who started it or to the
 * Administrator, whose role sees everything. The live task first; the row survives a restart of the server.
 */
export async function jobAnswer(user: ImportActor, orgId: string, taskId: string, types: readonly string[]) {
  const live = taskStore.get(taskId)
  const job: any = live && String(live.orgId) === String(orgId)
    ? live
    : await BackgroundTask.findOne({ _id: taskId, orgId }).lean()
  if (!job || !types.includes(job.type)) return null
  if (String(job.userId) !== String(user.id) && !grantOf(user).all) return null
  return { status: job.status, progress: job.progress, logs: (job.logs || []).slice(-20), result: job.result, error: job.error }
}
