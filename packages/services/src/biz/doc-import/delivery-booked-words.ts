import { Org } from 'db/models'

/**
 * #1770: the refusal of a receipt whose paper is booked, for a page loaded before that question existed (#1763): it shows the
 * answer's own words, and has no way to answer. A page of today words the code itself (`warehouse.refusals.delivery_booked`).
 *
 * The language a person picked in LGR stays in their browser. What the server can know is the browser's own language, which
 * a page opens in, and the organisation's. Where the two differ, nobody can tell which of them the person reads: both are said.
 */
const WORDS = {
  en: (numbers: string) => `Nothing was booked: a delivery with this number is booked from Files already${numbers}. Reload the page, confirm again and say whether it is the same one.`,
  bg: (numbers: string) => `Нищо не е осчетоводено: от „Файлове“ вече има доставка с този номер${numbers}. Презаредете страницата, потвърдете отново и изберете дали е същата.`,
  de: (numbers: string) => `Es wurde nichts gebucht: Eine Lieferung mit dieser Nummer ist unter „Dateien“ schon gebucht${numbers}. Laden Sie die Seite neu, bestätigen Sie erneut und geben Sie an, ob es dieselbe ist.`,
  mk: (numbers: string) => `Ништо не е прокнижено: од „Датотеки“ веќе има испорака со овој број${numbers}. Вчитајте ја страницата повторно, потврдете повторно и изберете дали е истата.`,
}
type Language = keyof typeof WORDS
const known = (tag: unknown): Language | undefined => {
  const language = String(tag ?? '').trim().toLowerCase().split(/[-;]/)[0]!
  return Object.hasOwn(WORDS, language) ? language as Language : undefined
}

/** `accept`: the request's `Accept-Language`. `numbers`: only those the role may read. */
export async function deliveryBookedMessage(orgId: string, numbers: string[], accept: string | null | undefined): Promise<string> {
  const org = await Org.findById(orgId, { 'settings.locale': 1 }).lean<{ settings?: { locale?: string } }>()
  // A page reads the first language of its browser, and no other (`plugins/i18n#getInitialLocale`).
  const said = [known(String(accept ?? '').split(',')[0]), known(org?.settings?.locale)].filter((l): l is Language => !!l)
  return [...new Set(said.length ? said : ['en' as const])].map(l => WORDS[l](numbers.length ? ` (${numbers.join(', ')})` : '')).join(' / ')
}
