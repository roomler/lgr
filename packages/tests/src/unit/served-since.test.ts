import { afterAll, describe, expect, it } from 'bun:test'
import { config } from 'config'
import { API_MODE_ENV, serve, startAs } from '../../../api/src/front/standby'
import { awayTooRecently } from '../../../api/src/invoicing/lib/session-close'

/** FR-20.127 (B52): the minutes a till's bridge has to come back count from when this API began to serve, not from its start. */
const grace = config.sessionAutoClose.bridgeGraceMs
afterAll(() => { (config.sessionAutoClose as any).bridgeGraceMs = grace; startAs({}) })

const nothing = async () => undefined
const steps = {
  database: nothing, migrate: async () => null, indexCheck: async () => [], markLost: nothing, checks: nothing, indexes: nothing,
  handlers: () => {}, atWord: async () => ({ schedulers: 0, devicesOpen: 0 }), afterWord: nothing,
}

describe('the grace for the bridges', () => {
  it('of an API that stood by begins with the word to serve; of any other, with its start', async () => {
    ;(config.sessionAutoClose as any).bridgeGraceMs = 300
    await Bun.sleep(300)
    startAs({})
    expect(awayTooRecently('a-device')).toBeNull()
    startAs({ [API_MODE_ENV]: 'standby' })
    expect((await serve(steps, { info: () => {}, error: () => {} })).serving).toBe(true)
    expect(awayTooRecently('a-device')).toBe('bridges_returning')
    // One that never stood by counts from its start again.
    startAs({})
    expect(awayTooRecently('a-device')).toBeNull()
    startAs({ [API_MODE_ENV]: 'standby' })
    await serve(steps, { info: () => {}, error: () => {} })
    await Bun.sleep(320)
    expect(awayTooRecently('a-device')).toBeNull()
  })
})
