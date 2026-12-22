import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { sessionFor } from 'services/biz/auth.service'
import { lookupCompany, lookupBulgaria, lookupEU, resetLookupFetch } from 'services/biz/company-lookup.service'

// verifyvat.com burst limit: 2 requests per 10 seconds
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

beforeAll(async () => {
  await setupTestDB()
})

afterAll(async () => {
  await teardownTestDB()
})

/** The two sources, as they answered on 2026-12-22, with a made-up company in them. */
const EIK = '999000106'
const ADDRESS = { street: 'р-н Средец, ул. Тестова, № 18, ап. 2', city: 'София', postalCode: '1124', country: 'BG' }

const eikBgPage = (seat = '<dt>Седалище и адрес на управление</dt><dd class="">\n   <span class="">БЪЛГАРИЯ, гр. София, р-н Средец, п.к. 1124, ул. Тестова, № 18, ап. 2</span>\n <p class="registration-note">Към 27.10.2022</p></dd>') => `<html><head>
  <title>Тест &amp; Ко ООД | ЕИК ${EIK}</title></head><body>
  <a href="https://eik.bg/adresi-s-nay-mnogo-firmi" >Адреси с най-много фирми</a>
  <a href="https://eik.bg/aop" >Обществени поръчки</a>
  <h1>Тест &amp; Ко ООД</h1>
  <dl><div class="key-value-row"><dt>Правна форма</dt><dd><div>ООД</div></dd></div>
  <div class="key-value-row">${seat}</div></dl></body></html>`

const p = (text: string) => `<div class='record-container record-container--preview'><p class='field-text'>${text}</p></div>`
const SEAT = 'Държава: БЪЛГАРИЯ<br/>Област: София (столица), Община: Столична<br />Населено място: гр. София, п.к. 1124<br />р-н Средец<br/>бул./ул. ул. Тестова № 18, ап. 2 Адрес на електронна поща: <a href="mailto:a@b.test">a@b.test</a>'
const deed = (o: { name?: string; form?: string; seat?: string } = {}) => ({
  uic: EIK,
  companyName: o.name ?? 'Тест',
  sections: [{ subDeeds: [{ groups: [{ fields: [
    { nameCode: 'CR_F_3_L', htmlData: p(o.form ?? 'Дружество с ограничена отговорност') },
    { nameCode: 'CR_F_5_L', htmlData: p(o.seat ?? SEAT) },
  ] }] }] }],
})

const saved = config.companyLookup.verifyVatToken
let asked: string[] = []
/** The double at the lookup's seam: `answer` for the Bulgarian source, the EU check never confirming. */
function sources(answer: () => Response) {
  resetLookupFetch(async (url) => {
    asked.push(url)
    return url === config.companyLookup.verifyVatUrl ? Response.json({ success: false }) : answer()
  })
}

describe('Company lookup: a Bulgarian company, from eik.bg or the Commercial Register (#1497)', () => {
  beforeEach(() => {
    asked = []
    ;(config.companyLookup as { verifyVatToken: string }).verifyVatToken = 'test-key'
  })
  afterEach(() => {
    resetLookupFetch()
    ;(config.companyLookup as { verifyVatToken: string }).verifyVatToken = saved
  })

  it("eik.bg: the seat comes from its own row, never from the menu", async () => {
    sources(() => new Response(eikBgPage()))
    expect(await lookupCompany(EIK, 'eik.bg')).toEqual({ companyName: 'Тест & Ко ООД', taxNumber: EIK, vatNumber: `BG${EIK}`, address: ADDRESS, isValid: true })
    expect(asked).toEqual([`https://eik.bg/eik/${EIK}`])
  })

  it('eik.bg: a layout it does not know gives the name and no address', async () => {
    sources(() => new Response(eikBgPage('<b>Адрес: другаде</b>')))
    const r = await lookupCompany(EIK, 'eik.bg')
    expect([r.isValid, r.companyName, r.address]).toEqual([true, 'Тест & Ко ООД', undefined])
  })

  it('eik.bg: the placeholder of a number it has no data on is "not found", never a company of that name', async () => {
    sources(() => new Response(`<title>ЕИК ${EIK} | EIK.bg</title><h1>ЕИК ${EIK}</h1>`))
    expect(await lookupCompany(EIK, 'eik.bg')).toEqual({ companyName: '', taxNumber: '', vatNumber: '', isValid: false })
  })

  it('eik.bg: over its limit, or a page that is not the company, says the source could not answer', async () => {
    for (const answer of [() => new Response('', { status: 429 }), () => new Response('<title>Вход</title><h1>Достигнат лимит</h1>'), () => { throw new TypeError('fetch failed') }]) {
      sources(answer)
      const r = await lookupCompany(EIK, 'eik.bg')
      expect([r.isValid, r.companyName, r.unavailable, r.reason]).toEqual([false, '', true, 'eik_bg_unavailable'])
    }
  })

  it('the register: name with its legal form, and the seat without its contacts; the EU check is not asked', async () => {
    sources(() => Response.json(deed()))
    expect(await lookupCompany(`BG${EIK}`, 'registryagency.bg')).toEqual({
      companyName: 'Тест ООД', taxNumber: EIK, vatNumber: `BG${EIK}`, isValid: true,
      address: { street: 'р-н Средец, ул. Тестова № 18, ап. 2', city: 'София', postalCode: '1124', country: 'BG' },
    })
    expect(asked).toEqual([`https://portal.registryagency.bg/CR/api/Deeds/${EIK}`])
  })

  it('the register: a village, a phone after the street, a trader, a name that carries its form', async () => {
    const read = async (o: Parameters<typeof deed>[0]) => {
      sources(() => Response.json(deed(o)))
      return lookupCompany(EIK, 'registryagency.bg')
    }
    const village = await read({ seat: 'Държава: БЪЛГАРИЯ<br/>Област: Пловдив, Община: Родопи<br />Населено място: с. Марково, п.к. 4108<br/>бул./ул. Ангел Кънчев № 25 Телефон: 8325174; 8325109, Факс: 8326036' })
    expect(village.address).toEqual({ street: 'Ангел Кънчев № 25', city: 'Марково', postalCode: '4108', country: 'BG' })
    expect((await read({ form: 'Едноличен търговец', name: 'Иван Тестов' })).companyName).toBe('ЕТ Иван Тестов')
    expect((await read({ form: 'Еднолично акционерно дружество\n' })).companyName).toBe('Тест ЕАД')
    expect((await read({ name: 'Тест ООД' })).companyName).toBe('Тест ООД')
    expect((await read({ form: 'Кооперация' })).companyName).toBe('Тест')
  })

  it('the register: an empty answer is "not found"; a 429, another record or a page is "could not answer"', async () => {
    sources(() => new Response(''))
    expect(await lookupCompany(EIK, 'registryagency.bg')).toEqual({ companyName: '', taxNumber: '', vatNumber: '', isValid: false, reason: 'not_in_registry' })
    for (const answer of [() => new Response('', { status: 429 }), () => Response.json({ ...deed(), uic: '1' }), () => new Response('<html>')]) {
      sources(answer)
      const r = await lookupCompany(EIK, 'registryagency.bg')
      expect([r.isValid, r.unavailable, r.reason]).toEqual([false, true, 'registry_unavailable'])
    }
  })

  it('a malformed number is refused without a call', async () => {
    sources(() => new Response(eikBgPage()))
    for (const bad of ['', 'abc', '123', '12345678901234']) expect((await lookupBulgaria(bad)).isValid).toBe(false)
    expect(asked).toEqual([])
  })

  it('the route: takes the source, asks the register without one, refuses another, and says which source is out', async () => {
    const org = await createTestOrg()
    const user = await createTestUser(org._id, { role: 'admin' })
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })).decorator.jwt
    const token = await signer.sign({ ...(await sessionFor(user)), exp: Math.floor(Date.now() / 1000) + 3600 })
    const app = new Elysia().use(createApiApp())
    const get = (query: string) => app.handle(new Request(`http://localhost/api/org/${org._id}/invoicing/contact/lookup/${EIK}${query}`, { headers: { authorization: `Bearer ${token}` } }))

    sources(() => Response.json(deed()))
    for (const query of ['?source=registryagency.bg', '']) {
      const found = await get(query)
      expect([found.status, (await found.json()).company.companyName]).toEqual([200, 'Тест ООД'])
    }
    expect(asked).toEqual(Array(2).fill(`https://portal.registryagency.bg/CR/api/Deeds/${EIK}`))
    sources(() => new Response(''))
    const missing = await get('')
    expect([missing.status, (await missing.json()).reason]).toEqual([404, 'not_in_registry'])
    sources(() => new Response(eikBgPage()))
    expect((await (await get('?source=eik.bg')).json()).company.address).toEqual(ADDRESS)
    expect((await get('?source=elsewhere')).status).toBe(422)
    sources(() => new Response('', { status: 429 }))
    for (const [source, reason] of [['registryagency.bg', 'registry_unavailable'], ['eik.bg', 'eik_bg_unavailable']]) {
      const r = await get(`?source=${source}`)
      const body = await r.json()
      expect([r.status, body.code, body.reason]).toEqual([503, 'lookup_unavailable', reason])
    }
  })
})

// These assert a live hit: to run them, put a registered firm's VAT number where the made-up BG one is.
describe.skip('Company Lookup Service — EU (verifyvat.com) — skipped: external API rate-limited', () => {
  it('should lookup EU company by VAT (AT)', async () => {
    const result = await lookupEU('ATU66280133')
    expect(result.isValid).toBe(true)
    expect(result.vatNumber).toContain('ATU66280133')
    expect(result.companyName).toBeTruthy()
  })

  it('should return address for EU VAT lookup (AT)', async () => {
    await wait(6000)
    const result = await lookupEU('ATU66280133')
    expect(result.isValid).toBe(true)
    expect(result.address).toBeDefined()
    expect(result.address!.country).toBeTruthy()
  })

  it('should lookup Bulgarian VAT number via EU adapter', async () => {
    await wait(6000)
    const result = await lookupEU('BG999000106')
    expect(result.isValid).toBe(true)
    expect(result.vatNumber).toContain('BG999000106')
  })

  it('should auto-detect country from VAT prefix via lookupCompany', async () => {
    await wait(6000)
    // BG prefix -> Bulgaria adapter first (eik.bg, no verifyvat)
    const bgResult = await lookupCompany('BG999000106')
    expect(bgResult.isValid).toBe(true)
    expect(bgResult.taxNumber).toBeTruthy()

    // AT prefix -> EU adapter (1 verifyvat call)
    const atResult = await lookupCompany('ATU66280133')
    expect(atResult.isValid).toBe(true)
    expect(atResult.companyName).toBeTruthy()
  })

  it('should lookup German VAT (partial coverage) and return country in address', async () => {
    await wait(6000)
    const result = await lookupEU('DE270518880')
    expect(result.isValid).toBe(true)
    expect(result.vatNumber).toBe('DE270518880')
    expect(result.taxNumber).toBe('270518880')
    // Germany has partial VIES coverage — may not return company name
    // But address should always have country from prefix
    expect(result.address).toBeDefined()
    expect(result.address!.country).toBe('DE')
  })

  it('should lookup DE270518880 via lookupCompany and return address with country', async () => {
    await wait(6000)
    const result = await lookupCompany('DE270518880')
    expect(result.isValid).toBe(true)
    expect(result.vatNumber).toBe('DE270518880')
    expect(result.address).toBeDefined()
    expect(result.address!.country).toBe('DE')
  })

  it('should return isValid=false for invalid VAT', async () => {
    const result = await lookupCompany('XX000000000')
    expect(result.isValid).toBe(false)
  })
})
