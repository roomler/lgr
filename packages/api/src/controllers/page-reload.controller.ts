import { Elysia, t } from 'elysia'
import { FiscalDevice } from 'db/models'
import { givePageYes, takePageYesBack } from 'fiscal/device-turn'
import { isDeviceConnected } from 'fiscal/fiscal-device.service'
import { FiscalRoute, deviceFromParams, fiscalSelf } from 'fiscal/fiscal-route'
import { receiptLeftOpen } from 'fiscal/receipt-left'
import { isOurs, livePresence } from 'services/biz/fiscal-presence.service'
import { AuthService } from '../auth/auth.service.js'

/**
 * FR-20.129 (#1293; rows 77, 78 and 90 of `docs/architecture/updates-without-a-gap.md`): a sale page that holds a
 * printer's port asks before it reloads to take the build served. Its bridge relays one command at a time and knows no
 * receipt, so a reload between two commands of a receipt the back office prints through it would leave that receipt open.
 *
 * Both run in the process that holds the device (`fiscalDevice`), which alone knows of a receipt on it. The yes and the
 * refusal that goes with it live there too: `fiscal/device-turn.ts#givePageYes`.
 *
 * ⚠ Only the page that holds the port is answered yes: the presence row's own tab (`instanceId`, what its bridge registered
 * with). Another tab, or a person at another computer, would shut the printer of a till that sells.
 */
const name = t.String({ minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })
const NOT_FOUND = { message: 'Fiscal device not found' }

const numberOf = async (orgId: string, id: string): Promise<string | null> => {
  const device = await FiscalDevice.findOne({ _id: id, orgId }, { deviceNumber: 1 }).lean().exec()
  return device ? String(device.deviceNumber) : null
}

export const pageReloadController = new Elysia({ prefix: '/org/:orgId/fiscal/device' })
  .use(AuthService)
  .use(FiscalRoute)
  .post('/:id/page-reload', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const deviceNumber = await numberOf(orgId, id)
    if (!deviceNumber) return status(404, NOT_FOUND)
    const row = await livePresence({ orgId, deviceNumber })
    // Nothing is awaited from here: the look and the yes are one step.
    const its = !!row && isOurs(row, fiscalSelf()) && row.kind === 'user' && row.instanceId === body.page && isDeviceConnected(id)
    if (!its) return { answer: 'no', why: 'not_held' }
    if (!givePageYes(id, body.name, receiptLeftOpen(id))) return { answer: 'no', why: 'receipt_open' }
    return { answer: 'yes', name: body.name }
  }, { isSignIn: true, fiscalDevice: deviceFromParams, body: t.Object({ name, page: t.String({ minLength: 1, maxLength: 100 }) }) })
  .post('/:id/page-reload-back', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!await numberOf(orgId, id)) return status(404, NOT_FOUND)
    return { ack: true, acted: takePageYesBack(id, body.name) }
  }, { isSignIn: true, fiscalDevice: deviceFromParams, body: t.Object({ name }) })
