import { describe, expect, it } from 'bun:test'
import { followRestore, isRunOf, type RestoreAsk } from '../../../web/src/modules/portal/store/restore-follow'

/** #1729: what the backup screen makes of an inspection or a restore whose connection was cut. */

const apply: RestoreAsk = { mode: 'merge', source: { type: 'upload', path: 'uploads/1-a.zst' }, inspectionId: 'i1' }
const row = (over: Record<string, unknown> = {}) => ({ _id: 'r1', mode: 'merge', status: 'running', inspectionId: 'i1', source: { filename: '1-a.zst' }, ...over })

/** Follows with the looks given in turn (the last one repeated); what the screen heard, and how often it looked. */
async function follow(looks: Array<any[] | null | 'fails'>, ask = apply, before: string[] = []) {
  const heard: any[] = []
  let n = 0
  const result = await followRestore(ask, new Set(before), async () => {
    const look = looks[Math.min(n++, looks.length - 1)]
    if (look === 'fails') throw new Error('no network')
    return look
  }, r => heard.push(r.status), async () => {})
  return { result, heard, looks: n }
}

describe('a restore whose answer never came (#1729)', () => {
  it('is followed while it runs, through looks that fail, to how it ended', async () => {
    const done = row({ status: 'completed' })
    expect(await follow([[], 'fails', [row()], 'fails', [row()], [done]])).toEqual({ result: { ended: 'finished', run: done }, heard: ['running', 'running'], looks: 6 })
    for (const status of ['failed', 'rolled_back', 'stopped']) expect((await follow([[row({ status })]])).result).toMatchObject({ ended: 'finished', run: { status } })
  })

  it('that no look finds was not begun; a server that does not answer says nothing of that', async () => {
    expect((await follow([[]])).result).toEqual({ ended: 'not_begun' })
    expect((await follow([[row()]], apply, ['r1'])).result).toEqual({ ended: 'not_begun' })
    const silent = await follow([...Array(200).fill('fails'), [row({ status: 'completed' })]])
    expect([silent.result.ended, silent.looks]).toEqual(['finished', 201])
    expect((await follow(['fails'])).result).toEqual({ ended: 'unknown' })
    expect((await follow([[row()]])).result).toEqual({ ended: 'unknown' })
  })

  it('ends when the reader is in another organisation', async () => {
    expect(await follow([[row()], null])).toMatchObject({ result: { ended: 'unknown' }, looks: 2 })
  })

  it('is known by what it was asked: its inspection, or its bundle; never one that was there before', () => {
    const none = new Set<string>()
    expect(isRunOf(apply, none, row())).toBe(true)
    expect(isRunOf(apply, none, row({ inspectionId: 'i2' }))).toBe(false)
    expect(isRunOf(apply, none, row({ mode: 'replace' }))).toBe(false)
    expect(isRunOf(apply, new Set(['r1']), row())).toBe(false)
    const upload: RestoreAsk = { mode: 'inspect', source: { type: 'upload', path: 'uploads\\1-a.zst' } }
    expect(isRunOf(upload, none, row({ mode: 'inspect' }))).toBe(true)
    expect(isRunOf(upload, none, row({ mode: 'inspect', source: { filename: '2-a.zst' } }))).toBe(false)
    const listed: RestoreAsk = { mode: 'inspect', source: { type: 'run', runId: 'b1' } }
    expect(isRunOf(listed, none, row({ mode: 'inspect', source: { runId: 'b1' } }))).toBe(true)
    expect(isRunOf(listed, none, row({ mode: 'inspect', source: { runId: 'b2' } }))).toBe(false)
  })
})
