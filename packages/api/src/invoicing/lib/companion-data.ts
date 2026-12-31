import { documentSigners } from 'config/document-signers'
import { Contact, Org } from 'db/models'
import type { CompanionDocData } from 'reporting/pdf/companion-doc.pdf'
import { sourceDocLabel } from 'reporting/companion-doc.i18n'
import { personNameOf } from 'services/biz/creator-name'
import { documentDay, zoneOrBulgarian } from 'services/biz/local-day'
import { getOrgLogoDataUri } from 'services/biz/org-logo.service'
import { orgFooterLine } from './invoice-pdf.js'
import type { CompanionDocKind } from '../controllers/invoice.controller.js'

/**
 * What a companion document („Декларация за съответствие", „Приемо-предавателен протокол") prints: the export's
 * `?doc=certificate|ppprotocol` print of a document, and FR-35's prints of a delivery and a certificate, which take
 * their own date, lines, references and people over the document's (`over`). Moved here from
 * `invoice-export.controller.ts`, which re-exports `buildCompanionData`.
 */

function partyFromContact(contact: any, invoice: any) {
  const addr = contact?.addresses?.find((a: any) => a.isDefault) || contact?.addresses?.[0] || invoice?.billingAddress
  const name = contact
    ? (contact.companyName || [contact.firstName, contact.lastName].filter(Boolean).join(' '))
    : ''
  return {
    name: name || '',
    city: addr?.city || '',
    address: [addr?.street, addr?.street2].filter(Boolean).join(' '),
    taxId: contact?.taxNumber || contact?.vatNumber || '',
  }
}

function partyFromOrg(org: any) {
  const addr = org?.addresses?.find((a: any) => a.isDefault) || org?.addresses?.[0]
  return {
    name: org?.name || '',
    city: addr?.city || '',
    address: addr?.street || '',
    taxId: org?.taxNumber || org?.vatNumber || '',
  }
}

/**
 * What a companion document prints, from its invoice. „Съставил" is the invoice's creator by the name they carry now,
 * or the name an import carried in (`config/document-signers`). Exported for the tests, which read it without Chromium.
 */
export async function buildCompanionData(
  orgId: string,
  invoice: any,
  kind: CompanionDocKind,
  locale: string,
  number: string,
  /** FR-35: a delivery's protocol or a certificate prints its own date, lines, references, note and people. */
  over: Partial<Pick<CompanionDocData, 'date' | 'lines' | 'sourceDocs' | 'additionalInfo' | 'preparedBy' | 'receivedBy'>> = {},
): Promise<CompanionDocData> {
  const [contact, org, creator]: [any, any, string] = await Promise.all([
    invoice.contactId ? Contact.findOne({ _id: invoice.contactId, orgId }).lean() : null,
    Org.findById(orgId).lean(),
    personNameOf(orgId, invoice.createdBy),
  ])

  const data: CompanionDocData = {
    ...companionBase(invoice, kind, number, locale, contact, org, creator),
    // Same letterhead the invoice form prints; the generator falls back to the bundled asset.
    logo: (await getOrgLogoDataUri(orgId)) ?? org?.logo,
    ...Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined)),
  }
  // Each date as the org's day (#1919): a cash sale keeps the moment it was rung, an invoice and a delivery a stored day.
  const dayOf = (at: Date | string) => documentDay(at, zoneOrBulgarian(org?.settings?.timezone))
  return { ...data, date: dayOf(data.date), sourceDocs: data.sourceDocs.map(d => ({ ...d, date: dayOf(d.date) })) }
}

function companionBase(invoice: any, kind: CompanionDocKind, number: string, locale: string, contact: any, org: any, creator: string): CompanionDocData {
  return {
    kind,
    number,
    date: invoice.issueDate,
    recipient: partyFromContact(contact, invoice),
    supplier: partyFromOrg(org),
    // Service lines (no product) still belong on a handover protocol, so nothing is filtered out.
    lines: (invoice.lines || []).map((l: any) => ({
      name: l.description,
      unit: l.unit || '',
      quantity: Number(l.quantity || 0),
    })),
    sourceDocs: [{
      label: sourceDocLabel(invoice.type, locale),
      number: invoice.invoiceNumber,
      date: invoice.issueDate,
    }],
    preparedBy: documentSigners(invoice, creator).preparedBy,
    // Typed on the document, printed in the "Допълнителна информация" block of both companions.
    additionalInfo: invoice.companionNote || '',
    footerText: orgFooterLine(org),
    locale,
  }
}
