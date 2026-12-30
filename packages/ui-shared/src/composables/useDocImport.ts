/**
 * Client for `/org/:orgId/doc-import/*` — upload → analyze → review → commit.
 *
 * Analysis and commit are background jobs (drafting runs a model at ~30s/document), so both
 * return a taskId that this composable follows. It polls rather than using the `/ws/tasks`
 * socket: nothing in the app connects that socket today, and at one update per document a
 * 1.5s poll is already finer-grained than the work being reported.
 */
import { askedBelowZero, type BelowZeroLine } from './price-below-zero'
import { computed, ref } from 'vue'
import { httpClient } from './useHttpClient'
import { warningKey } from './docWarningText'

export type ImportTarget = 'sales_invoice' | 'bill' | 'cash_sale' | 'movement'

export interface ExtractedFile {
  fileId: string
  filename: string
  kind: 'pdf' | 'xlsx' | 'unsupported'
  method?: string
  pages?: number
  chars: number
  text: string
  /** A spreadsheet's parse (salesAnalysis / storeOperations), which `analyze` reads instead of the text. */
  parsed?: unknown
  error?: string
}

/** #1530: a scan, the PDF's own text layer, or read before that was recorded. */
export type ReadFrom = 'scan' | 'text' | 'unknown'

/** What to compare with the paper: the prices too, only where the screen shows the document's own. */
export const readFromHint = (from: ReadFrom, prices: boolean) => `docImport.readFrom.${from}Hint${prices ? '' : 'Quantities'}`

/**
 * A figure that does not fit the others (`doc-import/arithmetic.ts`): `expected` from them, `stated` by the document.
 * `unchecked` (it could not be judged) and `withheld` (the role sees no costs) hold no figure.
 */
export interface ArithmeticMismatch {
  figure: 'line' | 'net' | 'vat' | 'total' | 'noVat' | 'guessedDiscount' | 'unchecked' | 'withheld'
  expected?: number
  stated?: number
  line?: number
  text?: string
  quantity?: number
  unitPrice?: number
  /** `noVat`: the rate the lines were read at. `guessedDiscount`: the percent taken off them, which the document does not state. */
  rate?: number
}

export interface LineDiagnostic {
  sourceText: string
  matched: boolean
  productId?: string
  matchedBy: 'alias' | 'exact' | 'ws' | 'token' | 'ai' | null
  candidateNew?: { name: string; unit: string; cost: number; selling?: number; tiers: Record<string, number> }
}

export interface AnalyzedDoc {
  fileId: string
  filename: string
  docKind: string
  direction?: 'outgoing' | 'incoming'
  uncertain?: boolean
  validation?: { status: 'valid' | 'needs_review'; checks: any[] }
  arithmetic?: ArithmeticMismatch[]
  /** Its lines were compared with a total it prints (`doc-import/arithmetic.ts`). */
  summed?: boolean
  /** Set by the dialog, from the extraction step. */
  readFrom?: ReadFrom
  /** Without a number where the role does not read documents of that kind (#1551). */
  duplicate?: { id?: string; number?: string; status?: string; reason: string; /** #1763: deliveries entered by hand that may be this one. */ hand?: unknown[] }
  mapped?: any
  /** A correction books two movements from one document: the second ones (`doc-import/types.ts`). Sent back as read. */
  extraMovements?: unknown[]
  diagnostics: {
    perLine: LineDiagnostic[]
    contactSuggestion?: { name: string; eik?: string; vat?: string; address?: string; city?: string }
    warnings: string[]
  }
  error?: string
}

export interface CommitResult {
  fileId?: string
  ok: boolean
  id?: string
  number?: string
  issuedNumber?: string
  /** #1551: what of it the role may not import, and the document's own number (`refusedText`). */
  refused?: string
  reference?: string
  error?: string
  code?: string
  /** #1841: with `price_below_zero`: the goods it asks about. */
  belowZero?: BelowZeroLine[]
  /** #1602: booked, and this has to be seen of it: goods at a cost far from their average. */
  warnings?: string[]
  /** #1763: refused, and these deliveries entered by hand may be this one. */
  hand?: unknown[]
}

/** The kinds that move stock: the server's `MOVEMENT_KINDS` (`doc-import/detect.ts`), which this package cannot import. */
const STOCK_KINDS = ['goods_receipt', 'correction', 'transfer_note', 'issue_note', 'store_operations']

/** Is this a stock document? What it prints as price and value is then a cost (FR-27.11.D). */
export const isStockDocument = (d: { target?: string | null; docKind?: string } | null | undefined): boolean =>
  d?.target === 'movement' || STOCK_KINDS.includes(d?.docKind ?? '')

/** What a role reads of a document's mismatches: of a stock document without costs, that there are some. */
export function shownMismatches(found: ArithmeticMismatch[] | null | undefined, stock: boolean, seesCosts: boolean): ArithmeticMismatch[] {
  if (!found?.length || !stock || seesCosts) return found ?? []
  return found.every(m => m.figure === 'unchecked') ? found : [{ figure: 'withheld' }]
}

interface PricedLine { unitPrice?: number | null; printedPrice?: number | null }

/** The document's own price of a mapped line: what it prints, else what its value gives. A stock document has only the
 *  printed one, and that is a cost; `unitCost` is never it (#1530). */
export const documentPrice = (l: PricedLine, seesCosts: boolean): number | null =>
  l.unitPrice != null ? l.printedPrice ?? l.unitPrice : (seesCosts ? l.printedPrice : null) ?? null

/** The price the commit stores, where it is not the one the document prints, to the four decimals a screen shows. */
export const storedPrice = (stored: number | null | undefined, printed: number | null | undefined): number | null =>
  stored != null && printed != null && stored.toFixed(4) !== printed.toFixed(4) ? stored : null

/** The reader's own arithmetic: `doc.arithmetic` says it, with an allowance for rounding. */
const ARITHMETIC = /^(line_\d+_arithmetic|lines_sum_net|totals_net_vat_gross)$/

/** A guessed discount is said once: by the figures where they were judged, by its warning where they were not. */
export const shownWarnings = (warnings: string[] | null | undefined, found: ArithmeticMismatch[] | null | undefined): string[] =>
  (warnings ?? []).filter(w => !(found?.some(m => m.figure === 'guessedDiscount') && warningKey(w)?.key === 'guessedDiscount'))

/** What the review says of a document in words, besides its arithmetic: a duplicate, the mapper's warnings, failed checks. */
export function docWarnings(d: AnalyzedDoc): Array<{ text: string; severity: 'warning' | 'error' }> {
  const out: Array<{ text: string; severity: 'warning' | 'error' }> = []
  if (d.duplicate) out.push({ text: d.duplicate.number ? `${d.duplicate.reason} (${d.duplicate.number})` : d.duplicate.reason, severity: 'warning' })
  for (const w of shownWarnings(d.diagnostics?.warnings, d.arithmetic)) out.push({ text: w, severity: 'warning' })
  const judged = d.arithmetic && !d.arithmetic.some(m => m.figure === 'unchecked')
  for (const c of d.validation?.checks || []) {
    if (c.status === 'fail' && !(judged && ARITHMETIC.test(c.check))) out.push({ text: `${c.check}: ${c.details}`, severity: 'error' })
  }
  return out
}

/**
 * A scan, or what may be one, with no total to check its lines against: a misread line that still multiplies is
 * contradicted by nothing. The Files routes answer it (`noTotal`); the import dialog alone knows what was a scan.
 */
export function scanWithoutTotal(d: { readFrom?: ReadFrom | null; noTotal?: boolean; summed?: boolean; mapped?: unknown } | null | undefined): 'scan' | 'unknown' | null {
  if (d?.readFrom !== 'scan' && d?.readFrom !== 'unknown') return null
  return (d.noTotal ?? (!!d.mapped && d.summed === false)) ? d.readFrom : null
}

/** „Needs review" stands only beside words that say why: 3000 × 0.0213 = 64.00 is a rounded price, and nothing is said of it. */
export const needsReview = (d: AnalyzedDoc): boolean => !!d.arithmetic?.length || !!scanWithoutTotal(d) || docWarnings(d).length > 0

/** Selected when the review opens: what can be committed. A duplicate, an error figures that do not add up and a scan without a total are left to a person. */
export const preselectedDocs = (docs: AnalyzedDoc[]): string[] =>
  docs.filter(d => !d.error && !d.duplicate && !d.arithmetic?.length && !scanWithoutTotal(d) && !otherDirection(d) && !costToConfirm(d)).map(d => d.fileId)

/** A sale among purchases, or the other way round (#1550): it is saved as what it is, from a page that shows the other kind. */
const otherDirection = (d: AnalyzedDoc): boolean => !!d.diagnostics?.warnings?.some(w => warningKey(w)?.key === 'direction')

/**
 * Goods that would come in at a cost a person has to look at (#1571): 0, one of figures that do not agree, one in a currency
 * that is not certain. A free sample does cost 0, and a person says so by selecting the document.
 */
const COST_TO_CONFIRM = new Set(['noCost', 'noCostWithheld', 'freeLine', 'freeLineWithheld', 'value', 'valueWithheld', 'foreignPrice', 'currencyUnsure', 'foreignPrices', 'currencyUnsureAll', 'vatUnsure', 'saleCost'])
const costToConfirm = (d: AnalyzedDoc): boolean => !!d.diagnostics?.warnings?.some(w => COST_TO_CONFIRM.has(warningKey(w)?.key ?? ''))

/**
 * What the review says of an article's average cost (#1602): the document moves it far, or leaves it. Nothing is asked: the
 * document stays selected, and opens with its lines in sight.
 */
const COST_TO_SEE = new Set(['costJump', 'costJumpWithheld', 'keptFree', 'keptForeign', 'keptCurrency', 'keptVat', 'keptFigures', 'keptExport', 'costKeptWithheld'])
const costToSee = (d: AnalyzedDoc): boolean => !!d.diagnostics?.warnings?.some(w => COST_TO_SEE.has(warningKey(w)?.key ?? ''))

/** How many of a stock document's lines state a cost that is not certain, beside the average they keep (#1602). A person may take it. */
export const statedCosts = (d: { mapped?: any; extraMovements?: any[] } | null | undefined): number =>
  [d?.mapped, ...(d?.extraMovements ?? [])].flatMap(m => m?.lines ?? []).filter((l: any) => l?.statedCost > 0).length

/** The extraction step knows which texts came from an image; the analysis is given only the text. */
export function markScans(docs: AnalyzedDoc[], extracted: Array<Pick<ExtractedFile, 'fileId' | 'method'>>): void {
  const scans = new Set(extracted.filter(e => e.method === 'tesseract').map(e => e.fileId))
  for (const d of docs) if (scans.has(d.fileId)) d.readFrom = 'scan'
}

/** In the Files review: opened with the lines in sight, because a person has to look at them. A scan's quantities and
 *  prices are what is compared before the commit, and so are those of what may be one. */
export const opensExpanded = (r: { hasBlocking?: boolean; unmatched?: number; readFrom?: ReadFrom | null }): boolean =>
  !!r.hasBlocking || !!r.unmatched || r.readFrom === 'scan' || r.readFrom === 'unknown'

/** Opened with the lines in sight: a scan, figures that do not add up, a line whose cost a person has to confirm or see, and a delivery that somebody may have entered by hand (#1763). */
export const expandedDocs = (docs: AnalyzedDoc[]): string[] =>
  docs.filter(d => d.mapped && (d.readFrom === 'scan' || d.arithmetic?.length || d.duplicate?.hand?.length || costToConfirm(d) || costToSee(d))).map(d => d.fileId)

/**
 * Filename prefix → the `kind` hint `analyzeOne` falls back to when the content-based detector
 * (`detectDocKind`) can't place a document — e.g. a landscape стокова разписка whose native PDF
 * text extraction interleaves "СТОКОВА" and "РАЗПИСКА" around the title's Номер:/Дата: box
 * (confirmed live 2026-10-29 on 6 freshly remote-desktop-exported stokrazp PDFs, all refused
 * with "this does not look like a стокова/складова разписка" through this wizard). The Files
 * app already derives this same hint from `DocFile.docType`, itself set from the filename at
 * upload time (`doc-store.service.ts`'s `PREFIX_TYPE`) — this mirrors ONLY the PDF-kind half of
 * that table (ui-shared cannot import the server-side, Mongoose-coupled original), since the
 * xlsx types take a different path (`sheet.kind`, set by the parsed-spreadsheet upload) and
 * never consult this hint. It is a hint, not a verdict: `2000 КОРЕКЦИЯ` content still upgrades a
 * `stokrazp_*` file from `goods_receipt` to `correction` — the hint only rescues a document the
 * content check would otherwise refuse outright.
 */
const PREFIX_KIND: Record<string, string> = {
  invoicem: 'invoice',
  stokrazp: 'goods_receipt',
  sklrazp: 'transfer_note',
  sklisk: 'issue_note',
}

/** `"stokrazp_3000619596.pdf"` → `"goods_receipt"`; unrecognised/absent prefix → undefined. */
export function kindFromFilename(filename: string | undefined): string | undefined {
  const base = (filename || '').replace(/\.[^.]+$/, '')
  const prefix = base.match(/^([A-Za-z]+)_/)?.[1] ?? ''
  return PREFIX_KIND[prefix]
}

/** Largest batch the server accepts — mirrors MAX_BATCH_FILES. */
export const MAX_IMPORT_FILES = 40

const POLL_MS = 1500
/** Generous: a 40-document batch drafts serially at roughly half a minute each. */
const POLL_MAX_MS = 45 * 60 * 1000

export function useDocImport(orgUrl: () => string) {
  const extracting = ref(false)
  const analyzing = ref(false)
  const committing = ref(false)
  const progress = ref(0)
  const statusText = ref('')
  const error = ref('')

  const extracted = ref<ExtractedFile[]>([])
  const analyzed = ref<AnalyzedDoc[]>([])
  const committed = ref<CommitResult[]>([])

  const busy = computed(() => extracting.value || analyzing.value || committing.value)
  const extractedOk = computed(() => extracted.value.filter(e => !e.error && e.text))

  function reset() {
    extracted.value = []
    analyzed.value = []
    committed.value = []
    progress.value = 0
    statusText.value = ''
    error.value = ''
  }

  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  const message = (e: any) => e?.response?.data?.message || String(e?.message || e)

  /** Upload files and pull their text out. Synchronous server-side — extraction is fast. */
  async function extract(files: File[], opts: { forceOcr?: boolean } = {}): Promise<ExtractedFile[]> {
    extracting.value = true
    error.value = ''
    try {
      const fd = new FormData()
      for (const f of files) fd.append('files', f)
      if (opts.forceOcr) fd.append('forceOcr', 'true')
      // Override the client's default application/json so the browser sets
      // multipart/form-data + boundary (otherwise the server can't parse the files).
      const { data } = await httpClient.post(`${orgUrl()}/doc-import/extract`, fd, {
        headers: { 'Content-Type': undefined },
      })
      extracted.value = data.files || []
      return extracted.value
    } catch (e: any) {
      error.value = message(e)
      throw e
    } finally {
      extracting.value = false
    }
  }

  /** Follow a background job to completion, mirroring its progress onto the refs. */
  async function waitForTask(taskId: string): Promise<any> {
    const deadline = Date.now() + POLL_MAX_MS
    for (;;) {
      await sleep(POLL_MS)
      const { data } = await httpClient.get(`${orgUrl()}/doc-import/task/${taskId}`)
      progress.value = data.progress ?? 0
      const lastLog = (data.logs || []).slice(-1)[0]
      if (lastLog) statusText.value = lastLog
      if (data.status === 'completed') return data.result
      if (data.status === 'failed') throw new Error(data.error || 'import job failed')
      if (Date.now() > deadline) throw new Error('import job timed out')
    }
  }

  /** Map the extracted text onto documents. Persists nothing — safe to run and walk away. */
  async function analyze(
    target: ImportTarget,
    items: Array<{ fileId: string; filename?: string; text?: string; parsed?: any; profile?: string; kind?: string }>,
    context: Record<string, any> = {},
    options: Record<string, any> = {},
  ): Promise<AnalyzedDoc[]> {
    analyzing.value = true
    error.value = ''
    progress.value = 0
    try {
      // kind is a HINT (see kindFromFilename) — a caller's own kind, or content the detector
      // already placed, always takes precedence; this only fills in what's still missing.
      const withKindHint = items.map(it => (it.kind ? it : { ...it, kind: kindFromFilename(it.filename) }))
      const { data } = await httpClient.post(`${orgUrl()}/doc-import/analyze`, { target, items: withKindHint, context, options })
      const result = await waitForTask(data.taskId)
      analyzed.value = result?.results || []
      return analyzed.value
    } catch (e: any) {
      error.value = message(e)
      throw e
    } finally {
      analyzing.value = false
    }
  }

  /** Write the reviewed mappings. */
  async function commit(
    target: ImportTarget,
    items: Array<{ fileId?: string; mapped: any; options?: Record<string, any> }>,
  ): Promise<CommitResult[]> {
    committing.value = true
    error.value = ''
    progress.value = 0
    try {
      const book = async (sent: typeof items): Promise<CommitResult[]> => {
        const { data } = await httpClient.post(`${orgUrl()}/doc-import/commit`, { target, items: sent })
        return (await waitForTask(data.taskId))?.results || []
      }
      // #1841: those whose goods have a price below zero are asked about, and sent again with the answer.
      committed.value = await askedBelowZero(await book(items), r => r.fileId, asked => book(
        items.filter(i => asked.some(r => r.fileId === i.fileId)).map(i => ({ ...i, options: { ...i.options, takeBelowZero: true } })),
      ))
      return committed.value
    } catch (e: any) {
      error.value = message(e)
      throw e
    } finally {
      committing.value = false
    }
  }

  /** Issue committed drafts (or confirm movements). */
  async function convert(target: ImportTarget, ids: string[], adjustStock = true): Promise<CommitResult[]> {
    const { data } = await httpClient.post(`${orgUrl()}/doc-import/convert`, { target, ids, adjustStock })
    return data.results || []
  }

  return {
    extracting, analyzing, committing, busy, progress, statusText, error,
    extracted, extractedOk, analyzed, committed,
    reset, extract, analyze, commit, convert,
  }
}
