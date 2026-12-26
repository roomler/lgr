import type { Migration, MigrationContext } from '../types.js'
import { adoptLegacyCompanions } from 'services/biz/deliveries/delivery.service'

type Db = MigrationContext['db']

/**
 * FR-35 R7: the declaration (CERT) and handover protocol (PPP) a sales document carried before deliveries existed
 * become a delivery and a certificate.
 *
 * Until this release a sales invoice, credit note or debit note had ONE „Приемо-предавателен протокол" and ONE
 * „Декларация за съответствие", numbered by their first print and kept on the document (`ppProtocolNumber`,
 * `certificateNumber`). From this release a protocol belongs to a delivery, and a certificate covers deliveries. In
 * every org of this node (`orgFilter`), each such document that has either number becomes ONE full delivery (every
 * line of a quantity above zero, its whole quantity, dated the document's issue date) with a new DEL number that keeps
 * the PPP number, a newly issued PPP when it had a CERT only, and a certificate over it that keeps the CERT number
 * when it had one. A voided document's are made storno'd: the numbers stay used, nothing is delivered. A draft is left
 * alone (a draft is never delivered).
 *
 * Each document is converted by `services/biz/deliveries/delivery.service#adoptLegacyCompanions`, in a transaction of
 * its own, the same code the first delivery write on a document runs (for one printed after this ran on an older
 * version). Idempotent and convergent: a document with any delivery is left alone, and the index
 * `one_migrated_delivery` allows one migrated delivery per document. Expand only: the two fields on the document stay
 * as they are and readable (a later release contracts them). A document whose number another document of the org
 * already holds (a unique key of deliveries or certificates) is logged and left as it was; its own reprint still works.
 */

const IN_SCOPE = ['invoice', 'credit_note', 'debit_note']

function candidates(db: Db, orgFilter: Record<string, unknown>) {
  return db.collection('invoices').find(
    {
      ...orgFilter,
      direction: 'outgoing',
      type: { $in: IN_SCOPE },
      // A draft delivered nothing: the numbers it carries are taken over by its first delivery once it is issued.
      status: { $ne: 'draft' },
      $or: [{ ppProtocolNumber: { $nin: [null, ''] } }, { certificateNumber: { $nin: [null, ''] } }],
    },
    { projection: { _id: 1, orgId: 1, invoiceNumber: 1, ppProtocolNumber: 1, certificateNumber: 1 } },
  ).sort({ orgId: 1, _id: 1 })
}

export const deliveriesFromCompanionNumbers: Migration = {
  id: '0034-deliveries-from-companion-numbers',
  description: 'FR-35 R7: a sales document\'s PPP/CERT numbers become one full delivery that keeps the PPP and a certificate that keeps the CERT',
  async up({ db, log, orgFilter }) {
    const counts: Record<string, number> = {}
    let failed = 0
    for await (const doc of candidates(db, orgFilter)) {
      try {
        const result = await adoptLegacyCompanions(String(doc.orgId), String(doc._id))
        counts[result] = (counts[result] ?? 0) + 1
        if (result === 'adopted') log(`${doc.invoiceNumber}: delivery with ${doc.ppProtocolNumber || 'a new PPP'}${doc.certificateNumber ? `, certificate ${doc.certificateNumber}` : ''}`, { orgId: String(doc.orgId) })
      } catch (e: any) {
        failed++
        log(`${doc.invoiceNumber}: left as it was: ${String(e?.message ?? e).slice(0, 200)}`, { orgId: String(doc.orgId) })
      }
    }
    log('deliveries from companion numbers', { ...counts, failed })
  },
  async preview({ db, orgFilter }) {
    const lines: string[] = []
    for await (const doc of candidates(db, orgFilter)) {
      if (await db.collection('deliveries').findOne({ orgId: doc.orgId, invoiceId: doc._id }, { projection: { _id: 1 } })) continue
      lines.push(`${String(doc.orgId)} ${doc.invoiceNumber}: PPP ${doc.ppProtocolNumber || '(new)'}, CERT ${doc.certificateNumber || '(none)'}`)
    }
    return lines
  },
}
