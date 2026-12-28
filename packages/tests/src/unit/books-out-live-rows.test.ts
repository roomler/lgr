import { describe, expect, it } from 'bun:test'
import 'db/models'
import { mongoose } from 'db/connection'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { BOOKS_NEVER_CLONED } from 'services/biz/org-clone/policy'
import { LIVE_ROWS, runsOutAt, withoutBeat } from 'services/biz/accounting-books/live-rows'

/** #1718: what a live shop writes by itself while `books-out` runs. The list is closed; these say when it is out of date. */
describe('the rows a live shop writes by itself (#1718)', () => {
  const ofAnOrg = Object.entries(mongoose.models).filter(([name, m]) => m.schema.path('orgId') && !BOOKS_NEVER_CLONED[name])
  const expiry = (m: any) => m.schema.indexes().some(([, o]: any) => o?.expireAfterSeconds !== undefined)

  it('names every model of an org whose rows the database lets go by itself', () => {
    const expiring = ofAnOrg.filter(([, m]) => expiry(m)).map(([name]) => name)
    expect(expiring.filter(name => !['comes_and_goes', 'runs_out'].includes(LIVE_ROWS[name] as string))).toEqual([])
    expect(Object.keys(LIVE_ROWS).filter(name => LIVE_ROWS[name] === 'runs_out' && !expiring.includes(name))).toEqual([])
  })

  it('is no way to hide a row of the shop: whole rows are a server\'s own state, and a beat is named by fields the model has', () => {
    for (const [name, how] of Object.entries(LIVE_ROWS)) {
      expect([name, !!mongoose.models[name]]).toEqual([name, true])
      if (Array.isArray(how)) for (const f of how) expect([`${name}.${f}`, f === 'updatedAt' || Object.keys(mongoose.models[name].schema.paths).some(p => p === f || p.startsWith(`${f}.`))]).toEqual([`${name}.${f}`, true])
      else expect([name, (REPLICATION_META as any)[name].class]).toEqual([name, 'N'])
    }
  })

  it('reads a row\'s time from the model\'s own expiry, and its beat apart from the rest', () => {
    const at = new Date('2027-01-08T20:00:00Z')
    expect(runsOutAt('Code', { validTo: at })).toBe(at.getTime() + 3_600_000)
    // A credential in use has no day of its removal, and never runs out.
    expect([runsOutAt('OnpremCredential', {}), runsOutAt('Invoice', { createdAt: at })]).toEqual([null, null])
    expect(withoutBeat('FiscalDevice', { name: 'x', lastCommunicationAt: at })).toEqual({ name: 'x' })
    expect(withoutBeat('Invoice', { total: 1 })).toBeNull()
  })
})
