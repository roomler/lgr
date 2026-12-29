/**
 * Strings for the printed invoicing document (ФАКТУРА and its siblings).
 *
 * Same server-side constraint as `i18n.ts` — no Vue/i18n available, so the label set ships
 * inline. The Bulgarian wording reproduces the legacy PlusMinus invoice form, including the
 * two statutory notices at the foot; those cite ЗДДС/ДОПК/ЗСч and must not be reworded.
 */

export type InvoiceDocLocale = 'en' | 'bg' | 'de' | 'mk'

export interface InvoiceDocI18n {
  /** Document titles keyed by `type` (+ `bill` for an incoming invoice). */
  title: {
    invoice: string
    bill: string
    proforma: string
    /** An offer („оферта"): a quote, printed on the proforma's form. */
    offer: string
    credit_note: string
    debit_note: string
    cash_sale: string
    cash_storno: string
    payment_receipt: string
    payment_storno: string
  }
  /** Why a cash sale was reversed (the fiscal storno's reason). */
  stornoReason: { operator_error: string; customer_return: string; price_reduction: string; tax_base_reduction: string }
  /**
   * Печатен маркер under the title. `draft` marks a document printed before it is issued
   * (FR-22.18): it has no number yet, and is not anybody's original.
   */
  copyMark: { original: string; copy: string; draft: string }
  label: {
    number: string
    date: string
    unp: string
    /** The cash sale an invoice was issued for (#171). */
    forCashSale: string
    /** The invoice a credit or debit note corrects. */
    forInvoice: string
    /** A fiscal receipt's number (FR-21 §3.9). */
    receiptNo: string
    /** A fiscal receipt that paid this invoice (FR-23). */
    paidByReceipt: string
    /** The cash sale a storno reverses, and why. */
    stornoOf: string
    reason: string
    /** A document's terms, printed under its notes (#1253). */
    terms: string
    recipient: string
    supplier: string
    city: string
    address: string
    taxId: string
    vatId: string
    /** The totals of a document with a discount (`discountRowsOf`, #1784). */
    discountTotal: string
    taxBase: string
    subtotal: string
    taxTotal: string
    total: string
    taxEventDate: string
    placeOfTransaction: string
    payment: string
    bank: string
    bic: string
    iban: string
    receivedBy: string
    preparedBy: string
    signature: string
  }
  header: {
    lineNo: string
    description: string
    unit: string
    quantity: string
    unitPrice: string
    discount: string
    taxRate: string
    lineTotal: string
    /** The grid's columns a print takes (`lineColumns`, 2026-12-10): the article's two codes, the line's warehouse. */
    code: string
    tariffCode: string
    warehouse: string
    /**
     * The line's NET value as the grid's `lineSubtotal` prints (#1351): the word its column dialog ticks, „Subtotal".
     * Bulgarian keeps „Стойност", the invoice's own word for it. `lineTotal` above heads the legacy table's NET column.
     */
    subtotal: string
    /** The line's GROSS value, the grid's „Общо". */
    grossTotal: string
  }
  /**
   * A bill's product columns (`gr:`): the article's current fields, headed as the grid heads them, except the unit,
   * which takes the abbreviation every export's unit column takes (`header.unit`, owner 2026-12-10).
   */
  article: {
    type: string
    category: string
    unit: string
    purchasePrice: string
    sellingPrice: string
    taxRate: string
    /** A product type as the forms name it. */
    types: { goods: string; service: string; raw_material: string; finished_product: string }
  }
  paymentMethod: {
    cash: string
    bank_transfer: string
    card: string
    cash_on_delivery: string
    other: string
  }
  /** Statutory notices printed above and below the signature block. */
  notice: { gdpr: string; stamp: string }
}

const bg: InvoiceDocI18n = {
  title: {
    invoice: 'ФАКТУРА',
    bill: 'ФАКТУРА',
    proforma: 'ПРОФОРМА ФАКТУРА',
    offer: 'ОФЕРТА',
    credit_note: 'КРЕДИТНО ИЗВЕСТИЕ',
    debit_note: 'ДЕБИТНО ИЗВЕСТИЕ',
    cash_sale: 'КАСОВА ПРОДАЖБА',
    cash_storno: 'СТОРНО НА КАСОВА ПРОДАЖБА',
    payment_receipt: 'ПЛАЩАНЕ ПО ФАКТУРА',
    payment_storno: 'ВРЪЩАНЕ ПО КРЕДИТНО ИЗВЕСТИЕ',
  },
  stornoReason: {
    operator_error: 'Операторска грешка',
    customer_return: 'Връщане / рекламация',
    price_reduction: 'Намаление на цената',
    tax_base_reduction: 'Намаление на данъчната основа',
  },
  copyMark: { original: 'ОРИГИНАЛ', copy: 'КОПИЕ', draft: 'ЧЕРНОВА' },
  label: {
    number: 'Номер',
    date: 'Дата',
    unp: 'УНП',
    forCashSale: 'Към касова продажба',
    forInvoice: 'Към фактура',
    paidByReceipt: 'Платена с касов бон',
    receiptNo: 'ФБ №',
    stornoOf: 'Сторно на',
    reason: 'Основание',
    terms: 'Условия',
    recipient: 'ПОЛУЧАТЕЛ',
    supplier: 'ДОСТАВЧИК',
    city: 'Град',
    address: 'Адрес',
    taxId: 'ЕИК',
    vatId: 'ИН по ДДС',
    subtotal: 'Междинна сума',
    discountTotal: 'Отстъпка',
    taxBase: 'Данъчна основа',
    taxTotal: 'Общо ДДС',
    total: 'Общо',
    taxEventDate: 'Дата на данъчното събитие',
    placeOfTransaction: 'Място на сделката',
    payment: 'Плащане',
    bank: 'Банка',
    bic: 'BIC',
    iban: 'IBAN',
    receivedBy: 'Получател',
    preparedBy: 'Съставил',
    signature: 'подпис',
  },
  header: {
    lineNo: 'No',
    description: 'Име',
    // Abbreviated in every export and every language (owner, 2026-12-10). #127 had spelled them out.
    unit: 'Мяр.',
    quantity: 'Кол.',
    unitPrice: 'Цена',
    discount: 'ТО',
    taxRate: 'ДДС %',
    lineTotal: 'Стойност',
    code: 'Код',
    tariffCode: 'Тарифен код',
    warehouse: 'Склад',
    subtotal: 'Стойност',
    grossTotal: 'Общо',
  },
  article: {
    type: 'Тип',
    category: 'Категория',
    unit: 'Мяр.',
    purchasePrice: 'Покупна цена',
    sellingPrice: 'Продажна цена',
    taxRate: 'ДДС %',
    types: { goods: 'Стока', service: 'Услуга', raw_material: 'Суровина', finished_product: 'Готов продукт' },
  },
  paymentMethod: {
    cash: 'В брой',
    bank_transfer: 'По сметка',
    card: 'С карта',
    cash_on_delivery: 'Наложен платеж',
    other: 'Друго',
  },
  notice: {
    gdpr:
      'Получателят е дал съгласие горепосочените лични данни да бъдат използвани от администратора на лични данни '
      + 'във връзка с изпълнението на чл. 114, ал. 1, т. 7 и т. 8 от ЗДДС и чл. 84, ал. 2 от ДОПК',
    stamp: 'Съгласно чл.6, ал.1 от ЗСч., ЗДДС и ППЗДДС печат и подпис не са задължителни реквизити на фактурата.',
  },
}

const en: InvoiceDocI18n = {
  title: {
    invoice: 'INVOICE',
    bill: 'PURCHASE INVOICE',
    proforma: 'PROFORMA INVOICE',
    offer: 'OFFER',
    credit_note: 'CREDIT NOTE',
    debit_note: 'DEBIT NOTE',
    cash_sale: 'CASH SALE',
    cash_storno: 'CASH SALE STORNO',
    payment_receipt: 'PAYMENT RECEIPT',
    payment_storno: 'REFUND STORNO',
  },
  stornoReason: {
    operator_error: 'Operator error',
    customer_return: 'Return / complaint',
    price_reduction: 'Price reduction',
    tax_base_reduction: 'Tax base reduction',
  },
  copyMark: { original: 'ORIGINAL', copy: 'COPY', draft: 'DRAFT' },
  label: {
    number: 'Number',
    date: 'Date',
    unp: 'USN',
    forCashSale: 'For cash sale',
    forInvoice: 'For invoice',
    paidByReceipt: 'Paid by receipt',
    receiptNo: 'Receipt No.',
    stornoOf: 'Storno of',
    reason: 'Reason',
    terms: 'Terms',
    recipient: 'RECIPIENT',
    supplier: 'SUPPLIER',
    city: 'City',
    address: 'Address',
    taxId: 'Reg. No',
    vatId: 'VAT No',
    subtotal: 'Subtotal',
    discountTotal: 'Discount',
    taxBase: 'Tax base',
    taxTotal: 'Tax Total',
    total: 'Total',
    taxEventDate: 'Tax event date',
    placeOfTransaction: 'Place of transaction',
    payment: 'Payment',
    bank: 'Bank',
    bic: 'BIC',
    iban: 'IBAN',
    receivedBy: 'Received by',
    preparedBy: 'Prepared by',
    signature: 'signature',
  },
  header: {
    lineNo: 'No',
    description: 'Description',
    unit: 'UoM',
    quantity: 'Qty',
    unitPrice: 'Price',
    discount: 'Disc.',
    taxRate: 'VAT %',
    lineTotal: 'Amount',
    code: 'Code',
    tariffCode: 'Tariff code',
    warehouse: 'Warehouse',
    subtotal: 'Subtotal',
    grossTotal: 'Total',
  },
  article: {
    type: 'Type',
    category: 'Category',
    unit: 'UoM',
    purchasePrice: 'Buying price',
    sellingPrice: 'Selling price',
    taxRate: 'Tax %',
    types: { goods: 'Goods', service: 'Service', raw_material: 'Raw material', finished_product: 'Finished product' },
  },
  paymentMethod: {
    cash: 'Cash',
    bank_transfer: 'Bank transfer',
    card: 'Card',
    cash_on_delivery: 'Cash on delivery',
    other: 'Other',
  },
  notice: {
    gdpr:
      'The recipient has consented to the above personal data being processed by the data controller in connection '
      + 'with Art. 114(1)(7) and (8) of the VAT Act and Art. 84(2) of the Tax and Social Insurance Procedure Code.',
    stamp: 'Under Art. 6(1) of the Accountancy Act, the VAT Act and its regulations, a stamp and signature are not mandatory invoice requisites.',
  },
}

const de: InvoiceDocI18n = {
  title: {
    invoice: 'RECHNUNG',
    bill: 'EINGANGSRECHNUNG',
    proforma: 'PROFORMARECHNUNG',
    offer: 'ANGEBOT',
    credit_note: 'GUTSCHRIFT',
    debit_note: 'LASTSCHRIFT',
    cash_sale: 'BARVERKAUF',
    cash_storno: 'STORNO BARVERKAUF',
    payment_receipt: 'ZAHLUNGSBELEG',
    payment_storno: 'ERSTATTUNGSSTORNO',
  },
  stornoReason: {
    operator_error: 'Bedienerfehler',
    customer_return: 'Rückgabe / Reklamation',
    price_reduction: 'Preisminderung',
    tax_base_reduction: 'Minderung der Bemessungsgrundlage',
  },
  copyMark: { original: 'ORIGINAL', copy: 'KOPIE', draft: 'ENTWURF' },
  label: {
    number: 'Nummer',
    date: 'Datum',
    unp: 'USN',
    forCashSale: 'Zum Barverkauf',
    forInvoice: 'Zur Rechnung',
    paidByReceipt: 'Bezahlt mit Beleg',
    receiptNo: 'Beleg-Nr.',
    stornoOf: 'Storno zu',
    reason: 'Grund',
    terms: 'Bedingungen',
    recipient: 'EMPFÄNGER',
    supplier: 'LIEFERANT',
    city: 'Stadt',
    address: 'Adresse',
    taxId: 'Reg.-Nr.',
    vatId: 'USt-IdNr.',
    subtotal: 'Zwischensumme',
    discountTotal: 'Rabatt',
    taxBase: 'Bemessungsgrundlage',
    taxTotal: 'Steuer gesamt',
    total: 'Gesamt',
    taxEventDate: 'Steuerdatum',
    placeOfTransaction: 'Ort der Leistung',
    payment: 'Zahlung',
    bank: 'Bank',
    bic: 'BIC',
    iban: 'IBAN',
    receivedBy: 'Empfänger',
    preparedBy: 'Erstellt von',
    signature: 'Unterschrift',
  },
  header: {
    lineNo: 'Nr',
    description: 'Bezeichnung',
    unit: 'ME',
    quantity: 'Mge.',
    unitPrice: 'Preis',
    discount: 'Rabatt',
    taxRate: 'MwSt %',
    lineTotal: 'Betrag',
    code: 'Code',
    tariffCode: 'Zolltarifnummer',
    warehouse: 'Lager',
    subtotal: 'Zwischensumme',
    grossTotal: 'Gesamt',
  },
  article: {
    type: 'Typ',
    category: 'Kategorie',
    unit: 'ME',
    purchasePrice: 'Einkaufspreis',
    sellingPrice: 'Verkaufspreis',
    taxRate: 'MwSt. %',
    types: { goods: 'Ware', service: 'Dienstleistung', raw_material: 'Rohstoff', finished_product: 'Fertigerzeugnis' },
  },
  paymentMethod: {
    cash: 'Bar',
    bank_transfer: 'Überweisung',
    card: 'Karte',
    cash_on_delivery: 'Nachnahme',
    other: 'Sonstige',
  },
  notice: {
    gdpr:
      'Der Empfänger hat der Verarbeitung der oben genannten personenbezogenen Daten durch den Verantwortlichen im '
      + 'Zusammenhang mit Art. 114 Abs. 1 Nr. 7 und 8 UStG (BG) und Art. 84 Abs. 2 DOPK zugestimmt.',
    stamp: 'Gemäß Art. 6 Abs. 1 des Rechnungslegungsgesetzes sind Stempel und Unterschrift keine Pflichtangaben der Rechnung.',
  },
}

const mk: InvoiceDocI18n = {
  title: {
    invoice: 'ФАКТУРА',
    bill: 'ВЛЕЗНА ФАКТУРА',
    proforma: 'ПРОФОРМА ФАКТУРА',
    offer: 'ПОНУДА',
    credit_note: 'КРЕДИТНА БЕЛЕШКА',
    debit_note: 'ДЕБИТНА БЕЛЕШКА',
    cash_sale: 'КАСОВА ПРОДАЖБА',
    cash_storno: 'СТОРНО НА КАСОВА ПРОДАЖБА',
    payment_receipt: 'УПЛАТА ПО ФАКТУРА',
    payment_storno: 'ВРАЌАЊЕ ПО КРЕДИТНО ИЗВЕСТУВАЊЕ',
  },
  stornoReason: {
    operator_error: 'Грешка на операторот',
    customer_return: 'Враќање / рекламација',
    price_reduction: 'Намалување на цената',
    tax_base_reduction: 'Намалување на даночната основа',
  },
  copyMark: { original: 'ОРИГИНАЛ', copy: 'КОПИЈА', draft: 'НАЦРТ' },
  label: {
    number: 'Број',
    date: 'Датум',
    unp: 'УНП',
    forCashSale: 'Кон готовинска продажба',
    forInvoice: 'Кон фактура',
    paidByReceipt: 'Платена со сметка',
    receiptNo: 'Фиск. сметка бр.',
    stornoOf: 'Сторно на',
    reason: 'Основ',
    terms: 'Услови',
    recipient: 'ПРИМАЧ',
    supplier: 'ДОСТАВУВАЧ',
    city: 'Град',
    address: 'Адреса',
    taxId: 'ЕМБС',
    vatId: 'ЕДБ',
    subtotal: 'Меѓузбир',
    discountTotal: 'Попуст',
    taxBase: 'Даночна основа',
    taxTotal: 'Вкупен ДДВ',
    total: 'Вкупно',
    taxEventDate: 'Датум на даночен настан',
    placeOfTransaction: 'Место на прометот',
    payment: 'Плаќање',
    bank: 'Банка',
    bic: 'BIC',
    iban: 'IBAN',
    receivedBy: 'Примач',
    preparedBy: 'Составил',
    signature: 'потпис',
  },
  header: {
    lineNo: 'Бр',
    description: 'Име',
    // Abbreviated, as in bg (owner, 2026-12-10).
    unit: 'Мер.',
    quantity: 'Кол.',
    unitPrice: 'Цена',
    discount: 'Попуст',
    taxRate: 'ДДВ %',
    lineTotal: 'Вредност',
    code: 'Код',
    tariffCode: 'Тарифен код',
    warehouse: 'Магацин',
    subtotal: 'Меѓузбир',
    grossTotal: 'Вкупно',
  },
  article: {
    type: 'Тип',
    category: 'Категорија',
    unit: 'Мер.',
    purchasePrice: 'Набавна цена',
    sellingPrice: 'Продажна цена',
    taxRate: 'ДДВ %',
    types: { goods: 'Стока', service: 'Услуга', raw_material: 'Суровина', finished_product: 'Готов производ' },
  },
  paymentMethod: {
    cash: 'Во готово',
    bank_transfer: 'На сметка',
    card: 'Со картичка',
    cash_on_delivery: 'Плаќање при достава',
    other: 'Друго',
  },
  notice: {
    gdpr:
      'Примачот е согласен горенаведените лични податоци да бидат користени од администраторот на лични податоци '
      + 'во врска со извршувањето на чл. 114, ст. 1, т. 7 и т. 8 од ЗДДВ и чл. 84, ст. 2 од ДОПК',
    stamp: 'Согласно чл.6, ст.1 од ЗСм., ЗДДВ и ПЗДДВ печат и потпис не се задолжителни реквизити на фактурата.',
  },
}

const TABLE: Record<InvoiceDocLocale, InvoiceDocI18n> = { en, bg, de, mk }

export function invoiceDocI18n(locale?: string): InvoiceDocI18n {
  const key = (locale || 'en').toLowerCase().split('-')[0] as InvoiceDocLocale
  return TABLE[key] || en
}

/** Title for a document, resolving an incoming `invoice` to the purchase-invoice wording. */
export function invoiceDocTitle(type: string | undefined, direction: string | undefined, locale?: string): string {
  const t = invoiceDocI18n(locale).title
  if ((type || 'invoice') === 'invoice' && direction === 'incoming') return t.bill
  return (t as Record<string, string>)[type || 'invoice'] || t.invoice
}

/** Matches the "Словом :" prefix written into notes by `config/amount-in-words`, in any locale. */
/**
 * The documents handed out in two copies: the ОРИГИНАЛ for the customer and an unmarked copy for the issuer, each on a
 * page of its own. One rule for the PDF (`pdf/invoice.pdf.ts`) and the Excel (`excel/invoicing-single.excel.ts`), so the
 * two never disagree; a draft is neither, and prints once as ЧЕРНОВА. #1251 (goran, 2026-12-15): a credit note and a
 * debit note too, "consistent with other invoices"; until then only a sales invoice printed twice, and the Excel of none.
 * A received document is the supplier's paper, printed once.
 */
const IN_TWO_COPIES = new Set(['invoice', 'credit_note', 'debit_note'])
export function printsOriginalAndCopy(doc: { type?: string | null; direction?: string | null }): boolean {
  return IN_TWO_COPIES.has(doc.type || 'invoice') && doc.direction !== 'incoming'
}

export const AMOUNT_IN_WORDS_RE = /^\s*(Словом|In words|In Worten|Со зборови)\s*:/i
