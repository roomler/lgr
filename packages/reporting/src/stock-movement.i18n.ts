/**
 * Strings for a printed stock movement (`pdf/stock-movement.pdf.ts`): the sheet that goes with the
 * goods, or to the people on the other side of a transfer, and since 2026-12-10 the one stock
 * document a bill prints too, with the prices the person printing chose.
 *
 * Same server-side constraint as `i18n.ts`: no Vue/i18n available, so the label set ships inline.
 * The Bulgarian wording is authoritative; the other three locales translate it. The names of the
 * movement types are the screens' own (`warehouse.movementTypes.*` in the web catalogue);
 * `unit/stock-movement-document.test.ts` holds the two together.
 */

export type StockMovementLocale = 'en' | 'bg' | 'de' | 'mk'

/** The movement types that have a title of their own. Every other type prints `title.other`. */
export type StockMovementTitleKind = 'receipt' | 'transfer' | 'other'

/** The document that booked a movement (`invoiceId`), as its row names it (`stockMovementDocumentKind`). */
export type StockMovementDocumentKind = 'bill' | 'invoice' | 'credit_note' | 'debit_note' | 'cash_sale' | 'other'

export interface StockMovementI18n {
  title: Record<StockMovementTitleKind, string>
  /** A movement type as the screens name it; a type not listed prints as it is stored. */
  type: Record<string, string>
  /** The document that booked the movement, named in front of its number („Входяща фактура: № … от …"). */
  document: Record<StockMovementDocumentKind, string>
  /**
   * The prices that are no slot of the catalogue: the selling price, as the screens name it, and the line's own price
   * (`booked`), by the word the movement takes for it (`config/stock-receipt-price#bookedPriceWord`): the price goods
   * that came in were booked at, or (`discharged`) the one they left a warehouse at. A slot prints its own label
   * (`config/price-tiers#tierLabel`).
   *
   * Each heads a price column, which is never narrower than the longest word it has to keep whole. A compound that
   * long carries a soft hyphen (U+00AD) where it may break („Ausbuchungs-/preis"), and Chrome shows it only where it
   * breaks: in DejaVu Sans, the font the server prints in, five German prices without one ran off the page and left
   * the article's name 6 mm (`unit/pdf-page-layout.test.ts`).
   */
  price: { selling: string; booked: string; discharged: string }
  label: {
    number: string
    date: string
    /** In front of the type's name, on a sheet whose title does not say it. */
    type: string
    fromWarehouse: string
    toWarehouse: string
    /** After the name of a warehouse that is another site's: its stock is not kept here. */
    external: string
    partner: string
    reference: string
    note: string
    /** After the number of a movement that is not booked yet, and of a document not issued yet. */
    draft: string
    /** Between the document's number and its date. */
    of: string
    /** In front of the name of the one price the sheet shows („Цена: Цена на едро"). */
    price: string
    /** In front of the names of the several prices a sheet shows, in order („Цени: Цена на едро, Цена 1"). */
    prices: string
    /**
     * In front of the day the selling and slot prices are of, printed when that is not the movement's own day: a
     * movement whose prices were taken again later, or read from the catalogue at print time (a draft).
     */
    pricesAsOf: string
    handedOverBy: string
    receivedBy: string
    signature: string
  }
  header: {
    lineNo: string
    name: string
    unit: string
    quantity: string
    /** One price's columns: the price, and the line's value at it. */
    unitPrice: string
    amount: string
  }
}

const bg: StockMovementI18n = {
  title: {
    receipt: 'СТОКОВА РАЗПИСКА',
    transfer: 'СКЛАДОВА РАЗПИСКА',
    other: 'ДОКУМЕНТ ЗА ДВИЖЕНИЕ НА СТОКИ',
  },
  type: {
    receipt: 'Заприходяване',
    dispatch: 'Експедиция',
    transfer: 'Прехвърляне',
    adjustment: 'Корекция',
    return: 'Връщане',
    production_in: 'Производство вход',
    production_out: 'Производство изход',
  },
  document: {
    bill: 'Входяща фактура',
    invoice: 'Фактура',
    credit_note: 'Кредитно известие',
    debit_note: 'Дебитно известие',
    cash_sale: 'Касова продажба',
    other: 'Документ',
  },
  price: { selling: 'Продажна цена', booked: 'Цена на заприходяване', discharged: 'Цена на изписване' },
  label: {
    number: 'Номер',
    date: 'Дата',
    type: 'Вид',
    fromWarehouse: 'От склад',
    toWarehouse: 'Към склад',
    external: 'външен',
    partner: 'Контрагент',
    reference: 'Основание',
    note: 'Забележка',
    draft: 'чернова',
    of: 'от',
    price: 'Цена',
    prices: 'Цени',
    pricesAsOf: 'Цени към',
    handedOverBy: 'Предал',
    receivedBy: 'Приел',
    signature: 'подпис',
  },
  header: { lineNo: '№', name: 'Наименование', unit: 'Мярка', quantity: 'Количество', unitPrice: 'Цена', amount: 'Стойност' },
}

const en: StockMovementI18n = {
  title: {
    receipt: 'GOODS RECEIPT',
    transfer: 'STOCK TRANSFER NOTE',
    other: 'STOCK MOVEMENT',
  },
  type: {
    receipt: 'Receipt',
    dispatch: 'Dispatch',
    transfer: 'Transfer',
    adjustment: 'Adjustment',
    return: 'Return',
    production_in: 'Production in',
    production_out: 'Production out',
  },
  document: {
    bill: 'Purchase invoice',
    invoice: 'Invoice',
    credit_note: 'Credit Note',
    debit_note: 'Debit Note',
    cash_sale: 'Cash Sale',
    other: 'Document',
  },
  price: { selling: 'Selling price', booked: 'Booked price', discharged: 'Discharge price' },
  label: {
    number: 'Number',
    date: 'Date',
    type: 'Type',
    fromWarehouse: 'From warehouse',
    toWarehouse: 'To warehouse',
    external: 'external',
    partner: 'Partner',
    reference: 'Reference',
    note: 'Note',
    draft: 'draft',
    of: 'of',
    price: 'Price',
    prices: 'Prices',
    pricesAsOf: 'Prices as of',
    handedOverBy: 'Handed over by',
    receivedBy: 'Received by',
    signature: 'signature',
  },
  header: { lineNo: 'No', name: 'Name', unit: 'Unit', quantity: 'Quantity', unitPrice: 'Price', amount: 'Amount' },
}

const de: StockMovementI18n = {
  title: {
    receipt: 'WARENEINGANGSSCHEIN',
    transfer: 'UMLAGERUNGSSCHEIN',
    other: 'WARENBEWEGUNG',
  },
  type: {
    receipt: 'Zugang',
    dispatch: 'Abgang',
    transfer: 'Umlagerung',
    adjustment: 'Korrektur',
    return: 'Rückgabe',
    production_in: 'Produktionszugang',
    production_out: 'Produktionsabgang',
  },
  document: {
    bill: 'Eingangsrechnung',
    invoice: 'Rechnung',
    credit_note: 'Gutschrift',
    debit_note: 'Lastschrift',
    cash_sale: 'Barverkauf',
    other: 'Dokument',
  },
  price: { selling: 'Verkaufs­preis', booked: 'Gebuchter Preis', discharged: 'Ausbuchungs­preis' },
  label: {
    number: 'Nummer',
    date: 'Datum',
    type: 'Art',
    fromWarehouse: 'Von Lager',
    toWarehouse: 'Zu Lager',
    external: 'extern',
    partner: 'Geschäftspartner',
    reference: 'Bezug',
    note: 'Bemerkung',
    draft: 'Entwurf',
    of: 'vom',
    price: 'Preis',
    prices: 'Preise',
    pricesAsOf: 'Preisstand',
    handedOverBy: 'Übergeben von',
    receivedBy: 'Empfangen von',
    signature: 'Unterschrift',
  },
  header: { lineNo: 'Nr', name: 'Bezeichnung', unit: 'Einheit', quantity: 'Menge', unitPrice: 'Preis', amount: 'Betrag' },
}

const mk: StockMovementI18n = {
  title: {
    receipt: 'ПРИЕМНИЦА',
    transfer: 'ПРЕНОСНИЦА',
    other: 'ДОКУМЕНТ ЗА ДВИЖЕЊЕ НА СТОКИ',
  },
  type: {
    receipt: 'Прием',
    dispatch: 'Испорака',
    transfer: 'Пренос',
    adjustment: 'Корекција',
    return: 'Враќање',
    production_in: 'Производство влез',
    production_out: 'Производство излез',
  },
  document: {
    bill: 'Влезна фактура',
    invoice: 'Фактура',
    credit_note: 'Кредитна белешка',
    debit_note: 'Дебитна белешка',
    cash_sale: 'Касова продажба',
    other: 'Документ',
  },
  price: { selling: 'Продажна цена', booked: 'Цена при прием', discharged: 'Цена на излез' },
  label: {
    number: 'Број',
    date: 'Датум',
    type: 'Вид',
    fromWarehouse: 'Од магацин',
    toWarehouse: 'До магацин',
    external: 'надворешен',
    partner: 'Партнер',
    reference: 'Основ',
    note: 'Забелешка',
    draft: 'нацрт',
    of: 'од',
    price: 'Цена',
    prices: 'Цени',
    pricesAsOf: 'Цени на ден',
    handedOverBy: 'Предал',
    receivedBy: 'Примил',
    signature: 'потпис',
  },
  header: { lineNo: 'Бр', name: 'Назив', unit: 'Мерка', quantity: 'Количество', unitPrice: 'Цена', amount: 'Вредност' },
}

const TABLE: Record<StockMovementLocale, StockMovementI18n> = { en, bg, de, mk }

export function stockMovementI18n(locale?: string): StockMovementI18n {
  const key = (locale || 'en').toLowerCase().split('-')[0] as StockMovementLocale
  return TABLE[key] || en
}

/** Which title a movement of this type prints under. */
export function stockMovementTitleKind(type: string | null | undefined): StockMovementTitleKind {
  return type === 'receipt' || type === 'transfer' ? type : 'other'
}

const DOCUMENT_TYPES: ReadonlySet<string> = new Set(['invoice', 'credit_note', 'debit_note', 'cash_sale'])

/**
 * How the row of the document that booked a movement names it: a supplier's invoice is our „Входяща фактура" (a
 * bill), any other type the screens name prints under that name, and anything else as „Документ".
 */
export function stockMovementDocumentKind(doc: { type?: string | null; direction?: string | null } | null | undefined): StockMovementDocumentKind {
  if (doc?.type === 'invoice' && doc?.direction === 'incoming') return 'bill'
  return doc?.type && DOCUMENT_TYPES.has(doc.type) ? (doc.type as StockMovementDocumentKind) : 'other'
}
