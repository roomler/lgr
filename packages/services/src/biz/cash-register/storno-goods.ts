/**
 * #1608: the goods of a storno a person settled as not printed, once they had come back.
 *
 * ⚠ Only an older version's document can stand so: it took the device's counter for a print, brought the goods back and left
 * the document in doubt. Every storno since moves its goods after its print is known. Out of `register.service.ts`, which is on
 * the large-files list (FR-32.26).
 */
import { StockMovement } from 'db/models'
import { logger } from '../../logger/logger.js'
import { revertMovement } from '../movement-revert.service.js'
import { setRegister, type RegisterContext } from './register.service.js'

/**
 * Takes them out again, each return by its reversal, once. ⚠ What cannot be taken back (sold since) does not hold the storno:
 * it did not print, and that stands. The document says it, as a sale whose goods could not leave does.
 */
export async function takeBackReturned(c: RegisterContext, storno: any): Promise<void> {
  const returned: any[] = await StockMovement.find(
    { orgId: storno.orgId, invoiceId: storno._id, type: 'return', status: 'completed', reversedBy: { $exists: false } }, { _id: 1 },
  ).lean().exec()
  try {
    for (const m of returned) {
      try {
        await revertMovement(c.orgId, String(m._id), c.user.id, undefined, { forDocument: String(storno._id) })
      } catch (e: any) {
        if (e?.code !== 'revert_already_reverted') throw e // by another run of this one's, a moment ago (#1617)
      }
    }
  } catch (e: any) {
    logger.error({ documentId: String(storno._id), error: e?.message }, 'The goods of a storno that did not print could not be taken back')
    await setRegister(storno._id, { stockError: e?.message })
  }
}
