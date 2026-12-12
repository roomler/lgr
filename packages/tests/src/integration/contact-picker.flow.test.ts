import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestInvoice } from '../helpers/factories'
import { contactController } from 'api/src/invoicing/controllers/contact.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { Contact } from 'db/models'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * FR-22.25: a document's partner picker shows the right side first, by recent use. It opened on
 * the org's newest contacts with suppliers mixed in, so the customer at the counter was typed every
 * time (the P5 walk: the customer was no. 14 of 20, below the menu's fold).
 *
 * `GET /invoicing/contact?prefer=customer|supplier` lists the contacts of that side's latest
 * documents first, then the rest of the side by name, then everyone else. A typed search lists the
 * side by name, then everyone else by name: recent use ranks only the list the box opens on (owner,
 * 2026-12-08). Without `prefer` the list is by the company's name, A to Z (owner, 2026-12-08; it was
 * the newest first).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(contactController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000)

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  // A few ms apart, so "newest first" has an order to keep.
  const contact = async (companyName: string, type: string) => {
    await Bun.sleep(5)
    return createTestContact(org._id, { companyName, type } as any)
  }
  // Created in this order, so the old newest-first list reads Епсилон, Делта, Гама, Бета, Алфа.
  const alfa = await contact('Алфа ООД', 'customer')
  const beta = await contact('Бета ЕООД', 'customer')
  const gama = await contact('Гама АД', 'customer')
  const delta = await contact('Делта Доставки', 'supplier')
  const epsilon = await contact('Епсилон', 'both')
  // Sold to Гама a month ago and to Бета yesterday; Делта's bill came last week.
  const doc = (c: any, direction: string, issueDate: Date) =>
    createTestInvoice(org._id, c._id, { direction, issueDate, invoiceNumber: `T-${Math.random().toString(36).slice(2, 10)}` } as any)
  await doc(gama, 'outgoing', daysAgo(30))
  await doc(beta, 'outgoing', daysAgo(1))
  await doc(delta, 'incoming', daysAgo(7))

  async function list(query: string): Promise<{ contacts: any[]; total: number }> {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoicing/contact?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    expect(res.status).toBe(200)
    return (await res.json()) as any
  }
  const rows = async (query: string) => (await list(query)).contacts
  const names = async (query: string): Promise<string[]> => (await rows(query)).map((c: any) => c.companyName)
  const total = async (query: string) => (await list(query)).total
  return { names, rows, total, contact, alfa, beta, gama, delta, epsilon }
}

describe('the partner picker shows its side first, by recent use (FR-22.25)', () => {
  it('a sales document: the latest customers, the other customers by name, then the suppliers', async () => {
    const w = await world()
    expect(await w.names('prefer=customer&size=20')).toEqual([
      'Бета ЕООД', // invoiced yesterday
      'Гама АД', // a month ago
      'Алфа ООД', // a customer never invoiced, by name…
      'Епсилон', // …with a contact that is both
      'Делта Доставки', // a supplier, last
    ])
  })

  it('a bill: its suppliers only (the form asks for that side), the latest first', async () => {
    const w = await world()
    expect(await w.names('prefer=supplier&type=supplier&size=20')).toEqual(['Делта Доставки', 'Епсилон'])
  })

  it('a typed search lists the side by name, then everyone else by name (owner, 2026-12-08)', async () => {
    const w = await world()
    // „а" matches all but Епсилон. By recent use it was Бета, Гама, Алфа, Делта.
    expect(await w.names('prefer=customer&size=20&search=а')).toEqual(['Алфа ООД', 'Бета ЕООД', 'Гама АД', 'Делта Доставки'])
    // The type-ahead's own request (FR-30.12, FR-30.7): the same order.
    expect(await w.names('prefer=customer&size=20&search=а&count=none&fields=list')).toEqual(['Алфа ООД', 'Бета ЕООД', 'Гама АД', 'Делта Доставки'])
    // „д" matches all but Епсилон too: a bill's picker lists its supplier first, though by name it would come last.
    expect(await w.names('prefer=supplier&size=20&search=д')).toEqual(['Делта Доставки', 'Алфа ООД', 'Бета ЕООД', 'Гама АД'])
    // In pages.
    expect(await w.names('prefer=customer&size=2&search=а')).toEqual(['Алфа ООД', 'Бета ЕООД'])
    expect(await w.names('prefer=customer&size=2&page=1&search=а')).toEqual(['Гама АД', 'Делта Доставки'])
  })

  it('a search with nothing in it is no search: the list the box opens on, recent first', async () => {
    const w = await world()
    expect(await w.names('prefer=customer&size=20&search=%20%20')).toEqual(['Бета ЕООД', 'Гама АД', 'Алфа ООД', 'Епсилон', 'Делта Доставки'])
  })

  it('a page of the size asked for, recent first', async () => {
    const w = await world()
    expect(await w.names('prefer=customer&size=2')).toEqual(['Бета ЕООД', 'Гама АД'])
    expect(await w.names('prefer=customer&size=2&page=1')).toEqual(['Алфа ООД', 'Епсилон'])
  })

  it('without `prefer`: by the company\'s name, A to Z (owner, 2026-12-08), unless the request sorts', async () => {
    const w = await world()
    // The newest contact, whose name falls between the others'.
    await w.contact('Вега ЕТ', 'customer')
    expect(await w.names('size=20')).toEqual(['Алфа ООД', 'Бета ЕООД', 'Вега ЕТ', 'Гама АД', 'Делта Доставки', 'Епсилон'])
    expect(await w.names('size=20&search=а')).toEqual(['Алфа ООД', 'Бета ЕООД', 'Вега ЕТ', 'Гама АД', 'Делта Доставки'])
    // A column's sort keeps winning, in the list and over `prefer`.
    expect(await w.names('size=20&sortBy=createdAt&sortOrder=desc')).toEqual(['Вега ЕТ', 'Епсилон', 'Делта Доставки', 'Гама АД', 'Бета ЕООД', 'Алфа ООД'])
    expect(await w.names('size=20&sortBy=companyName&sortOrder=desc')).toEqual(['Епсилон', 'Делта Доставки', 'Гама АД', 'Вега ЕТ', 'Бета ЕООД', 'Алфа ООД'])
    expect(await w.names('prefer=customer&size=20&sortBy=createdAt&sortOrder=asc')).toEqual(['Алфа ООД', 'Бета ЕООД', 'Гама АД', 'Делта Доставки', 'Епсилон', 'Вега ЕТ'])
  })

  it('a deleted (deactivated) contact comes last, however recent, and says it is inactive (2026-12-08)', async () => {
    const w = await world()
    // Бета was invoiced yesterday and would lead; Делта's bill came last week.
    await Contact.updateMany({ _id: { $in: [w.beta._id, w.delta._id] } }, { $set: { isActive: false, deactivatedAt: new Date() } })
    // The active ones as before (Гама the latest, then by name), the deleted ones after them, by name.
    expect(await w.names('prefer=customer&size=20')).toEqual(['Гама АД', 'Алфа ООД', 'Епсилон', 'Бета ЕООД', 'Делта Доставки'])
    expect((await w.rows('prefer=customer&size=20&fields=list')).map((c: any) => [c.companyName, c.isActive !== false]))
      .toEqual([['Гама АД', true], ['Алфа ООД', true], ['Епсилон', true], ['Бета ЕООД', false], ['Делта Доставки', false]])
    // A bill's picker: the side's active suppliers first, the deleted one after them.
    expect(await w.names('prefer=supplier&type=supplier&size=20')).toEqual(['Епсилон', 'Делта Доставки'])
    // Still found by a search, and still counted: a picker says why it cannot be had instead of hiding it.
    expect(await w.names('prefer=customer&size=20&search=бета')).toEqual(['Бета ЕООД'])
    // A typed search lists them last too, by name.
    expect(await w.names('prefer=customer&size=20&search=а')).toEqual(['Алфа ООД', 'Гама АД', 'Бета ЕООД', 'Делта Доставки'])
    expect(await w.total('prefer=customer&size=2')).toBe(5)
  })
})
