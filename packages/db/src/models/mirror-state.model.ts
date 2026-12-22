import { Schema, model, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * Where global's mirror of an org homed on a master is (FR-20.64–20.67, plan step P3-2a, Part A.5.1):
 * the last page applied, where the hash chain stands, and the epochs it was sent under.
 *
 * Global's own, outside every replicated document, so no page can overwrite it (FR-20.63). The master
 * is told the watermark and the chain hash (FR-20.67). ⚠ It may use that hash only to pick the page
 * it built itself that global holds, never as a `prevHash` it did not compute: a restored, reverted or
 * cloned master that adopted it would pass for the one whose history it no longer has (FR-20.51).
 */
export interface IMirrorAlarm {
  kind: string
  at: Date
  detail?: string
}

/** B32: why no file of an org's mirror may be removed. Each has its words on the Servers card (`servers.reconcile.sweep.why`). */
export const MIRROR_SWEEP_HOLDS = [
  'not_mirrored', 'moving', 'no_copy', 'pages_refused', 'went_back', 'reconciling', 'documents_set_aside', 'restoring', 'backing_up', 'no_rows',
  'changed_meanwhile', 'unreadable',
] as const
export type MirrorSweepHold = (typeof MIRROR_SWEEP_HOLDS)[number]

/** B32: what the last pass over the org's mirrored files found, and did (`mirror-sweep.ts`). */
export interface IMirrorFilesSweep {
  at: Date
  /** `report` removes nothing and says what it would. */
  mode: 'report' | 'remove'
  /** Why nothing may be removed now: empty when nothing stands in the way. */
  held: MirrorSweepHold[]
  detail?: string
  /** The files held for the org, and their bytes. */
  files: number
  bytes: number
  /** Those no row names, whatever their age, and the oldest of them. */
  unnamed: number
  unnamedBytes: number
  oldest?: Date
  /** Those past the grace: what this pass removed, or would have. */
  due: number
  dueBytes: number
  removed: number
  removedBytes: number
  /** Files in the org's store that no record knows: counted, never removed. */
  strays: number
  /** File rows with a path and no content: no file here is theirs. */
  hashless: number
  /**
   * Ids a row gives for a file whose own row is gone, and that no record here knows, and a few of them: such a file may
   * be one of those that would go, or one that never came. Read it before `remove` is set.
   */
  unknownIds: number
  unknownSample: string[]
}

export interface IMirrorState {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  /** The master that sends it, and the home epoch, instance and journal epochs it sends under. */
  nodeId?: string
  epoch?: number
  /** The master's data instance (FR-20.71): a new one is a restore, refused until a re-seed (P3-7). */
  instanceEpoch?: string
  /** The master's journal epoch: a page of a newer one waits for a reconcile (FR-20.61, FR-20.70). */
  journalEpoch?: number
  /** The highest journal seq applied. */
  watermark: number
  /** The hash chain up to and including the last page applied; empty until the first. */
  chainHash: string
  lastPageAt?: Date
  /** Pages refused since the last one applied, and why the last one was. */
  refused: number
  lastRefusal?: { reason: string; at: Date; detail?: string }
  /** A newer journal epoch, waiting for a reconcile. Written only by a global before P3-7f, which refused it. */
  reconcileRequired?: { journalEpoch: number; since: Date }
  /**
   * FR-20.70 (P3-7f): the master lost the record of its changes (a new journal epoch) and this copy is
   * being made equal to its home again, the home winning. From the first page of the epoch: `deleted`
   * counts what its pages removed from the copy since, and `kept` the issued sales they would have
   * removed (FR-20.51: never). `head` is where the master's journal stood once it had journaled every
   * id this copy holds again; the reconcile is done when the watermark reaches it.
   */
  reconcile?: {
    journalEpoch: number
    since: Date
    head?: number
    reportedAt?: Date
    asked?: number
    doneAt?: Date
    deleted: number
    kept: Array<{ coll: string; id: string; number?: string; at: Date }>
    /** B32: the ask of an administrator this reconcile answers; absent for one that lost history started. */
    ask?: string
  }
  /** B32: a reconcile the org's administrator asked for, until the server starts it (`reconcile.ts#askReconcile`). */
  reconcileAsked?: { id: string; by: Types.ObjectId; at: Date }
  filesSweep?: IMirrorFilesSweep
  /** B32: written first in a removal's transaction, so that it and a page that applies cannot both commit. */
  filesSweptAt?: Date
  /** B32: the last pass that removed files. */
  filesRemoved?: { at: Date; files: number; bytes: number }
  /** What needs a person: a forged or foreign page, a broken chain, an unsanctioned membership. The newest 20. */
  alarms: IMirrorAlarm[]
  /**
   * FR-20 B40 (mend 4): the memberships (ids) whose page named a person global never linked, so the mirror dropped the
   * link (`membership_unsanctioned`). Kept for good, unlike the alarms: a member's invitation of one of these must
   * name the person (`memberIid`), or the cloud refuses it.
   */
  unlinkedMembers?: string[]
  updatedAt: Date
}

const mirrorStateSchema = new Schema<IMirrorState>(
  {
    orgId: { type: Schema.Types.ObjectId, required: true },
    nodeId: { type: String, maxlength: 80 },
    epoch: Number,
    instanceEpoch: { type: String, maxlength: 64 },
    journalEpoch: Number,
    watermark: { type: Number, default: 0 },
    chainHash: { type: String, default: '' },
    lastPageAt: Date,
    refused: { type: Number, default: 0 },
    lastRefusal: { reason: String, at: Date, detail: String },
    reconcileRequired: { journalEpoch: Number, since: Date },
    reconcile: {
      type: new Schema(
        {
          journalEpoch: Number,
          since: Date,
          head: Number,
          reportedAt: Date,
          asked: Number,
          doneAt: Date,
          deleted: { type: Number, default: 0 },
          kept: { type: [{ _id: false, coll: String, id: String, number: String, at: Date }], default: [] },
          ask: String,
        },
        { _id: false },
      ),
      default: undefined,
    },
    reconcileAsked: { type: new Schema({ id: String, by: Schema.Types.ObjectId, at: Date }, { _id: false }), default: undefined },
    filesSweep: {
      type: new Schema(
        {
          at: Date, mode: String, held: { type: [String], default: [] }, detail: String, files: Number, bytes: Number,
          unnamed: Number, unnamedBytes: Number, oldest: Date, due: Number, dueBytes: Number, removed: Number, removedBytes: Number, strays: Number, hashless: Number, unknownIds: Number, unknownSample: { type: [String], default: undefined },
        },
        { _id: false },
      ),
      default: undefined,
    },
    filesSweptAt: Date,
    filesRemoved: { type: new Schema({ at: Date, files: Number, bytes: Number }, { _id: false }), default: undefined },
    alarms: { type: [{ _id: false, kind: String, at: Date, detail: String }], default: [] },
    unlinkedMembers: { type: [String], default: undefined },
  },
  { timestamps: { createdAt: false, updatedAt: true }, collection: 'mirror_state' },
)
mirrorStateSchema.index({ orgId: 1 }, { unique: true })

replicate(mirrorStateSchema, { class: 'N' })

export const MirrorState = model<IMirrorState>('MirrorState', mirrorStateSchema)
