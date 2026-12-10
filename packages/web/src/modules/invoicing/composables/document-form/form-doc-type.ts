import { DOCUMENT_CONFIGS } from './configs'
import type { DocType } from './types'

/**
 * The form a stored document opens in, by its `type` and `direction`: the config whose payload identity (`apiType`,
 * `direction`) they are, as that config's `docType` — the key its line grid keeps its column choice under. The sales and
 * the purchase form mount their config through it, and a list row's print and a mail find the row's line columns
 * through it (owner, 2026-12-10: a print's line columns are the grid's), so the two cannot disagree.
 *
 * Undefined for a document no form edits: a till's storno, a payment's receipt.
 */
export function formDocTypeOf(type: unknown, direction: unknown): DocType | undefined {
  for (const config of Object.values(DOCUMENT_CONFIGS)) {
    if (config.apiType === type && config.direction === direction) return config.docType
  }
  return undefined
}
