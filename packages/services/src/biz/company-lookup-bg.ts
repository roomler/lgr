/**
 * What the two public sources of Bulgarian companies answer, read into the fields of a contact (#1497). Pure: the
 * calls themselves are `company-lookup.service.ts`'s.
 *
 * ⚠ Never guess. A layout this file does not know gives no address, never the nearest text that mentions one: in
 * December 2026 eik.bg changed its page, a loose fallback matched its menu link „Адреси с най-много фирми", and
 * `//eik.bg/aop" >Обществени поръчки` was saved as the street and the city of clients.
 */

export interface BgCompany {
  companyName: string
  address?: { street: string; city: string; postalCode: string; country: string }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—' }

/** The text of a piece of HTML: tags out, entities read, runs of space made one. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 0
      if (code) return code <= 0x10ffff ? String.fromCodePoint(code) : ''
      return ENTITIES[String(name).toLowerCase()] ?? all
    })
    .replace(/\s+/g, ' ')
    .trim()
}

const SETTLEMENT = /^(?:гр\.|с\.|к\.к\.|ман\.)\s*(.+)$/i
const POSTAL_CODE = /^п\.?\s?к\.?\s*(\d{4})$/i

/** `БЪЛГАРИЯ, [област …, община …,] гр. София, р-н Средец, п.к. 1124, ул. …, № 18`, as eik.bg writes a seat. */
function addressFromLine(line: string): BgCompany['address'] {
  const parts = line.split(/[,;]/).map(s => s.trim()).filter(Boolean)
  const cityAt = parts.findIndex(p => SETTLEMENT.test(p))
  if (cityAt < 0) return undefined
  // Before the settlement stand the country, the region and the municipality: no part of a street.
  const city = parts[cityAt].match(SETTLEMENT)![1].trim()
  const rest = parts.slice(cityAt + 1)
  const pcAt = rest.findIndex(p => POSTAL_CODE.test(p))
  const postalCode = pcAt < 0 ? '' : rest.splice(pcAt, 1)[0].match(POSTAL_CODE)![1]
  return { street: rest.join(', '), city, postalCode, country: 'BG' }
}

/**
 * The page `https://eik.bg/eik/<EIK>`. `null` when it is not the page of that number (a limit, a sign-in, a challenge
 * answered with a 200); an empty name when the site has no data on it.
 */
export function parseEikBgPage(html: string, eik: string): BgCompany | null {
  const title = textOf(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '')
  if (!title.includes(eik)) return null

  // For a number it has no data on, the site's <h1> is the number itself („ЕИК 123456786"): no data must read as no data.
  const heading = textOf(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '')
  const companyName = heading.replace(/\D/g, '') === eik ? '' : heading
  if (!companyName) return { companyName: '' }

  const seat = html.match(/<dt[^>]*>\s*Седалище и адрес на управление\s*<\/dt>\s*<dd[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/i)
  const address = seat ? addressFromLine(textOf(seat[1])) : undefined
  return { companyName, ...(address ? { address } : {}) }
}

/** The legal forms as the register writes them, and the short form that ends (ЕТ: begins) a company's name. */
const LEGAL_FORMS: Record<string, string> = {
  'дружество с ограничена отговорност': 'ООД',
  'еднолично дружество с ограничена отговорност': 'ЕООД',
  'акционерно дружество': 'АД',
  'еднолично акционерно дружество': 'ЕАД',
  'събирателно дружество': 'СД',
  'командитно дружество': 'КД',
  'командитно дружество с акции': 'КДА',
  'дружество с променлив капитал': 'ДПК',
  'еднолично дружество с променлив капитал': 'ЕДПК',
  'едноличен търговец': 'ЕТ',
}

function withLegalForm(name: string, legalForm: string): string {
  const short = LEGAL_FORMS[legalForm.toLowerCase()]
  if (!short || name.toUpperCase().split(/\s+/).includes(short)) return name
  return short === 'ЕТ' ? `ЕТ ${name}` : `${name} ${short}`
}

/** The seat as the register writes it, a line per part: `Населено място: гр. София, п.к. 1124<br/>р-н Средец<br/>бул./ул. …`. */
function addressFromRegister(html: string): BgCompany['address'] {
  const lines = html.split(/<br\s*\/?>/i).map(textOf).filter(Boolean)
  const at = lines.findIndex(l => /^Населено място:/i.test(l))
  if (at < 0) return undefined
  const [settlement, ...more] = lines[at].replace(/^Населено място:\s*/i, '').split(',').map(s => s.trim())
  const street = lines.slice(at + 1)
    // The contacts follow the street, on its own line or on the next ones.
    .map(l => l.replace(/\s*(?:Телефон|Факс|Адрес на електронна поща|Интернет страница):[\s\S]*$/i, ''))
    .map(l => l.replace(/^бул\.\/ул\.\s*/i, '').trim())
    .filter(Boolean)
    .join(', ')
  return {
    street,
    city: settlement.match(SETTLEMENT)?.[1].trim() ?? settlement,
    postalCode: more.map(p => p.match(POSTAL_CODE)?.[1]).find(Boolean) ?? '',
    country: 'BG',
  }
}

interface DeedField { nameCode?: string; htmlData?: string }
interface Deed {
  uic?: string
  companyName?: string
  sections?: Array<{ subDeeds?: Array<{ groups?: Array<{ fields?: DeedField[] }> }> }>
}

/**
 * The Commercial Register's `/CR/api/Deeds/<EIK>`: field 3 is the legal form, 5 the seat. `null` when the answer is
 * not the record of that number.
 */
export function parseRegisterDeed(deed: unknown, eik: string): BgCompany | null {
  const d = deed as Deed | null
  if (!d || typeof d !== 'object' || d.uic !== eik || !d.companyName) return null
  const fields = (d.sections ?? []).flatMap(s => s.subDeeds ?? []).flatMap(s => s.groups ?? []).flatMap(g => g.fields ?? [])
  // The first is the company's own; a branch has its own section further down.
  const field = (code: string) => fields.find(f => f.nameCode === code)?.htmlData ?? ''
  const address = addressFromRegister(field('CR_F_5_L'))
  return {
    companyName: withLegalForm(textOf(d.companyName), textOf(field('CR_F_3_L'))),
    ...(address ? { address } : {}),
  }
}
