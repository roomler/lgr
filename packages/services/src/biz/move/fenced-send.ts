/**
 * A replaced server's side of its export (FR-20.84, plan step P3-6e): made once, kept here, and sent to lgrai.app in chunks
 * (`fenced-export.service.ts` writes it and receives it). A step of the moves' round (`move-worker.service.ts`).
 */
import { existsSync } from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { resolve } from 'node:path'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, OrgHome } from 'db/models'
import { thisNode } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { exportFrom } from './export-wait.js'
import { isNoRoom, leftOutOf, type LeftOutFile } from './fenced-files.js'
import { FENCED_CHUNK, fencedExportPath, fencedLimits, writeFencedExport, type LeftOut } from './fenced-export.service.js'
import { isIdShape, oid, phaseOf, refuseMalformed, setPhase, type Call, type MoveView, type Phase } from './move-worker.service.js'

const exportKey = (moveId: string) => `fenced-export:${moveId}`
/** At most this many chunks of an export a tick: the link is the shop's, and other work waits. */
const CHUNKS_PER_TICK = 16
/** A disk without room for the export is tried again after this long: each try reads every document here, or takes a piece over the shop's link. */
const ROOM_WAIT_MS = 10 * 60_000

/**
 * FR-20.84 (P3-6e): once fenced, everything this server captured above the cutoff, exported for
 * lgrai.app, where a person reviews it and brings it in through the audited import. Built once and
 * kept here for good (under the org's `docs/`, so its backups carry it); sent in chunks at the offset
 * global holds, so a cut link resumes. Global never imports it on its own. Built only once the journal
 * holds everything the org wrote here (`exportFrom`).
 *
 * #1690: one made before exports had a size limit, and larger than lgrai.app takes, is made again: with every document, and the
 * newest files that fit. The first one stays beside it (`.whole`). A disk without room for the export is said on this server's page.
 */
export async function exportFenced(call: Call, m: MoveView, at: Phase | null, now: Date): Promise<boolean> {
  // K9: both ids name the export's file here and its address on lgrai.app: first their shape.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) {
    refuseMalformed(m)
    return false
  }
  if (m.state !== 'done' || at?.phase === 'uploaded') return false
  const row: any = await NodeState.findById(exportKey(m.id)).lean()
  const kept = row?.value
  const outgrown = !!kept?.sha256 && !kept.fits && kept.size > fencedLimits.export
  if (at?.phase === 'refused_by_global' && !outgrown) return false
  const orgId = oid(m.orgId)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  // Fenced for THIS promotion: a later move of the org here is another story.
  if (home?.state !== 'fenced' || home.epoch !== m.epochTo) return false
  const path = fencedExportPath(m.orgId, m.id)
  if (!kept?.sha256 || outgrown) {
    if (kept?.noRoom && now.getTime() - new Date(kept.at).getTime() < ROOM_WAIT_MS) return false
    const from = kept?.everything ? 'everything' : await exportFrom(mongoose.connection.db!, m, at, home.since, now)
    if (!from) return false
    // ⚠ Once: after a kill the one in its place is the smaller one already, and the first one is the evidence.
    if (outgrown && existsSync(path) && !existsSync(`${path}.whole`)) await rename(path, `${path}.whole`)
    const everything = from === 'everything'
    const w = await writeFencedExport(mongoose.connection.db!, { orgId, nodeId: thisNode(), moveId: m.id, cutoff: m.fenceCutoff ?? 0, journalEpoch: m.fenceJournalEpoch, everything }, path).catch(async (e) => {
      if (!isNoRoom(e)) throw e
      await NodeState.updateOne({ _id: exportKey(m.id) }, { $set: { value: { ...kept, orgId: m.orgId, ...(everything ? { everything } : {}), noRoom: e.bytes, at: now } } }, { upsert: true })
      logger.error({ orgId: m.orgId, moveId: m.id, bytes: e.bytes }, 'Fenced export: this server\'s disk has no room for it; it is tried again')
      return null
    })
    if (!w) return false
    const value = { orgId: m.orgId, fits: true, ...(everything ? { everything } : {}), ...(w.leftOut ? { leftOut: w.leftOut } : {}), sha256: w.sha256, size: w.size, documents: w.documents, deleted: w.deleted, files: w.files, missingFiles: w.missingFiles, at: new Date() }
    await NodeState.updateOne({ _id: exportKey(m.id) }, { $set: { value } }, { upsert: true })
    await setPhase(m.id, 'exported')
    logger.warn({ ...value, moveId: m.id, cutoff: m.fenceCutoff }, 'Fenced export: what this server did after the cutoff is exported for lgrai.app, and kept here')
    return true
  }
  if (kept.noRoomThere && now.getTime() - new Date(kept.noRoomThere).getTime() < ROOM_WAIT_MS) return false
  const base = `/api/node/v1/moves/${m.id}/fenced-export`
  const res = await call(base)
  if (!res.ok) throw new Error(`global answered ${res.status} to the export's status`)
  let st: any = await res.json()
  // What it refused by its size was another export than this one.
  if (st.tooLarge && st.size !== kept.size) st = { state: 'none', received: 0 }
  const fh = await open(path, 'r')
  try {
    for (let n = 0; n < CHUNKS_PER_TICK && st.state !== 'received' && st.state !== 'refused'; n++) {
      const offset = Number(st.received) || 0
      const len = Math.min(FENCED_CHUNK, kept.size - offset)
      if (len <= 0) break
      const chunk = Buffer.alloc(len)
      await fh.read(chunk, 0, len, offset)
      const put = await call(`${base}?offset=${offset}&size=${kept.size}&sha256=${kept.sha256}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: chunk }, 120_000)
      const body: any = await put.json().catch(() => ({ /* no body: the status says it */ }))
      // Global holds another offset (a lost answer, another pod): go on from there.
      if (put.status === 409 && body?.code === 'offset') st = { state: 'receiving', received: body.received }
      // lgrai.app's disk is full: it counted nothing of this piece, which is sent again later.
      else if (put.status === 507 && body?.code === 'no_room') {
        st = { state: 'receiving', received: offset, noRoom: true }
        break
      }
      else if (!put.ok) throw new Error(`global answered ${put.status} (${body?.code ?? ''}) to a chunk of the export`)
      else st = body
    }
  } finally {
    await fh.close()
  }
  if (st.noRoom || kept.noRoomThere) await NodeState.updateOne({ _id: exportKey(m.id) }, st.noRoom ? { $set: { 'value.noRoomThere': now } } : { $unset: { 'value.noRoomThere': 1 } })
  if (st.state === 'received') {
    await setPhase(m.id, 'uploaded')
    logger.warn({ orgId: m.orgId, moveId: m.id }, 'Fenced export: lgrai.app has it, for a person to review')
  } else if (st.state === 'refused') {
    // Kept here as well: a person brings it in by hand once they know why.
    await setPhase(m.id, 'refused_by_global', { error: st.error })
    logger.error({ orgId: m.orgId, moveId: m.id, error: st.error }, 'Fenced export: lgrai.app refused it; it stays here')
  }
  return true
}

/** What this server's page says of the export of what the org did here after lgrai.app took it over. */
export interface FencedSent { state: 'no_room' | 'no_room_there' | 'sending' | 'sent' | 'refused'; size: number; documents?: number; files?: number; leftOut: LeftOut | null }

/** The org's last export made here, null when there is none. One made before #1690 does not say whose it is. */
const lastOf = async (orgId: string): Promise<{ moveId: string; value: any } | null> => {
  const row: any = await NodeState.findOne({ _id: /^fenced-export:/, 'value.orgId': orgId }).sort({ 'value.at': -1 }).lean()
  return row ? { moveId: String(row._id).slice('fenced-export:'.length), value: row.value } : null
}

export async function fencedSentOf(orgId: string): Promise<FencedSent | null> {
  const last = await lastOf(orgId)
  if (!last) return null
  const v = last.value
  // The bytes it needs. What stays is known once it is made.
  if (v.noRoom) return { state: 'no_room', size: v.noRoom, leftOut: null }
  const phase = (await phaseOf(last.moveId))?.phase
  const state = phase === 'uploaded' ? 'sent' : phase === 'refused_by_global' ? 'refused' : v.noRoomThere ? 'no_room_there' : 'sending'
  return { state, size: v.size, documents: v.documents, files: v.files, leftOut: v.leftOut ?? null }
}

/** Each file that did not fit that export, and the folder of files they lie in. */
export async function fencedLeftHere(orgId: string): Promise<{ files: LeftOutFile[]; root: string }> {
  const last = await lastOf(orgId)
  return { files: last && isIdShape(orgId) && isIdShape(last.moveId) ? await leftOutOf(fencedExportPath(orgId, last.moveId)) : [], root: resolve(config.upload.dir) }
}
