import { describe, it, expect } from 'bun:test'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createHttpClient } from 'ui-shared/composables/useHttpClient'
import { RECORD_ID_MISSING, missingPathValue } from 'ui-shared/composables/missing-id'
import { loadFailureOf } from 'ui-shared/composables/load-failure'
import { prepareIssue } from '../../../web/src/modules/invoicing/composables/document-issue'
import { saleHref } from '../../../web/src/modules/inventory/composables/movement-links'
import { documentPath } from '../../../web/src/modules/accounting/views/accounting/product-groups-page'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/**
 * #1474: `GET /api/org/<regal-sf>/invoices/undefined` reached the server from a live shop's tab. The way there, held
 * here end to end:
 *
 *   1. a link to a document built as a string from an id that is missing reads `/invoicing/invoices/undefined/edit`
 *      (a link by NAME cannot: vue-router refuses a missing param before anything loads);
 *   2. on that address the edit form's `:id` is the text "undefined", and the form reads that document
 *      (`load.ts`, `InvoiceFormView`: `getDocument(String(route.params.id))`, issuing: `prepareIssue`, line 242);
 *   3. the web's HTTP client now answers such an address itself, as a 404 (`record_id_missing`), and sends nothing:
 *      the form shows "not found" with Back, the page an id the server does not know shows.
 */

/** A client whose transport records what was sent, and answers 200 to it. */
function recordingClient() {
  const sent: string[] = []
  const client = createHttpClient('/api')
  client.defaults.adapter = (config: any) => {
    sent.push(String(config.url))
    return Promise.resolve({ data: { invoice: { _id: 'x', lines: [] } }, status: 200, statusText: 'OK', headers: {}, config })
  }
  return { client, sent }
}

async function failure(p: Promise<unknown>): Promise<any> {
  try {
    await p
    return null
  } catch (e) {
    return e
  }
}

describe('a link from a missing id', () => {
  it('built as a string, it names "undefined", and the edit route takes that as the id', () => {
    const link = saleHref(undefined as unknown as string)
    expect(link).toContain('/invoicing/invoices/undefined/edit')
    expect(documentPath({ docId: undefined as unknown as string, type: 'invoice' })).toBe('/invoicing/invoices/undefined/edit')
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/invoicing/invoices/:id/edit', name: 'invoicing.sales.edit', component: {} }] })
    const at = router.resolve('/invoicing/invoices/undefined/edit')
    expect(at.name).toBe('invoicing.sales.edit')
    expect(at.params.id).toBe('undefined')
  })

  it('by name, it is refused before anything loads', () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/invoicing/invoices/:id/edit', name: 'invoicing.sales.edit', component: {} }] })
    let refused = false
    try {
      router.resolve({ name: 'invoicing.sales.edit', params: { id: undefined as unknown as string } })
    } catch {
      refused = true
    }
    expect(refused).toBe(true)
  })
})

describe('the HTTP client never sends an address that names a missing value', () => {
  it("the issue's read of that document (`prepareIssue`) is answered 404 here, and nothing is sent", async () => {
    const { client, sent } = recordingClient()
    const e = await failure(prepareIssue(client as any, '/org/0123456789abcdef01234567', 'undefined'))
    expect(sent).toEqual([])
    expect(e?.response?.status).toBe(404)
    expect(e?.response?.data?.code).toBe(RECORD_ID_MISSING)
    // What the edit form says of it: the record is not found (FR-31.6), with Back.
    expect(loadFailureOf(e)).toBe('not_found')
  })

  it('a read of the form (`GET /invoices/:id`) the same, for every way a missing value is written out', async () => {
    const { client, sent } = recordingClient()
    for (const v of [undefined, null, Number.NaN, {}]) {
      const e = await failure(client.get(`/org/0123456789abcdef01234567/invoices/${v}`))
      expect({ v: String(v), status: e?.response?.status }).toEqual({ v: String(v), status: 404 })
    }
    expect(sent).toEqual([])
  })

  it('a refusal is never silent: it warns, naming the address (the bug that built it leaves a trace)', async () => {
    const { client } = recordingClient()
    const warned: unknown[][] = []
    const was = console.warn
    console.warn = (...args: unknown[]) => { warned.push(args) }
    try {
      await failure(client.get('/org/0123456789abcdef01234567/invoices/undefined'))
      await client.get('/org/0123456789abcdef01234567/invoices/0123456789abcdef01234568')
    } finally {
      console.warn = was
    }
    expect(warned.length).toBe(1)
    expect(String(warned[0][0])).toContain('not sent')
    expect((warned[0][1] as { url?: string }).url).toBe('/org/0123456789abcdef01234567/invoices/undefined')
  })

  it('a well-formed address is sent as before, and a value in the query is not read', async () => {
    const { client, sent } = recordingClient()
    await client.get('/org/0123456789abcdef01234567/invoices/0123456789abcdef01234568')
    await client.get('/org/0123456789abcdef01234567/invoices', { params: { q: 'undefined' } })
    await client.get('/org/0123456789abcdef01234567/invoices?q=null')
    expect(sent).toEqual([
      '/org/0123456789abcdef01234567/invoices/0123456789abcdef01234568',
      '/org/0123456789abcdef01234567/invoices',
      '/org/0123456789abcdef01234567/invoices?q=null',
    ])
  })

  it('reads a segment as it is written, escaped or not, and only a whole segment', () => {
    expect(missingPathValue('/invoices/undefined/send')).toBe('undefined')
    expect(missingPathValue('/invoices/%5Bobject%20Object%5D')).toBe('[object Object]')
    expect(missingPathValue('/contacts/undefinedness')).toBeNull()
    expect(missingPathValue('/invoices/%E0%A4%A')).toBeNull()
    expect(missingPathValue(undefined)).toBeNull()
  })
})

describe('the words for it', () => {
  it('are in every catalogue', () => {
    for (const [lang, catalogue] of Object.entries({ en, bg, de, mk })) {
      const text = (catalogue as any).common?.noSuchRecord
      expect({ lang, text: typeof text === 'string' && text.length > 10 }).toEqual({ lang, text: true })
    }
  })
})
