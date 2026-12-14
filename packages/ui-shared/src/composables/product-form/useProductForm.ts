import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { PRICE_TIER_NAMES, type PRODUCT_TYPES } from 'config/constants'
import { capOfTier } from 'config/access'
import { useAccess } from '../../access/useAccess'
import { useContactSearch } from '../useContactSearch'
import { inactiveContactItemProps } from '../inactive-contact'
import { useProductTypes } from '../useProductTypes'
import { useProductUnits } from '../useProductUnits'
import { tierSlotsToAdd } from '../product-price-columns'
import { cascadeTiers, marginOver, markFollowers, priceAtMargin } from '../price-precision'
import { listFormCategories, orgDefaultVatRate, type ProductFormCategory } from './product-form-api'
import { useNextSku } from './useNextSku'

/**
 * The product form: the article's fields (Edit), its prices and price tiers (Price) and its inventory settings
 * (Settings), with the rules that tie the prices together. ONE form for the Products page (`ProductFormView`) and for
 * the New Product dialog of every document line (`components/product-form/NewProductDialog.vue`, owner 2026-12-14:
 * "the same tabs … with same form and fields"). `components/product-form/ProductFormTabs.vue` draws it; each host
 * keeps its own frame, its tab bar, its loading and its save.
 */

/** What an article is: the schemas' `PRODUCT_TYPE`, the list `config/constants#PRODUCT_TYPES`. */
export type ProductType = (typeof PRODUCT_TYPES)[number]
export type CostingMethod = 'wac' | 'fifo' | 'lifo' | 'fefo' | 'standard'

export interface PriceTier {
  name: string
  percent: number
  finalPrice: number
  manualOverride: boolean
  contactIds: string[]
  tags: string[]
  minQuantity: number | null
  validFrom: string
  validTo: string
  /** The form's own note, never sent: this tier moves with the purchase price (`markFollowers`, `cascadeTiers`). */
  followsPurchase?: boolean
}

export const FILTER_KEYS = ['contact', 'tags', 'minQty', 'validity'] as const
export type FilterKey = typeof FILTER_KEYS[number]

/** A tier as a save sends it. */
export interface ProductFormTierBody {
  name: string
  percent?: number
  finalPrice: number
  manualOverride: boolean
  contactIds: string[]
  tags: string[]
  minQuantity?: number
  validFrom?: string
  validTo?: string
}

/** What a save sends: every field of the form, and the tiers. Without the cost figures or the selling price, not those. */
export interface ProductFormBody {
  sku: string
  name: string
  tariffCode: string
  code: string
  type: ProductType
  category: string
  categoryId: string | null
  unit: string
  barcode: string
  description: string
  isActive: boolean
  purchasePrice?: number
  sellingPrice?: number
  taxRate: number
  trackInventory: boolean
  minStockLevel: number
  maxStockLevel: number
  costingMethod: CostingMethod | null
  standardCost?: number
  tags: string[]
  priceTiers: ProductFormTierBody[]
}

export interface ProductFormOptions {
  /** `/org/<id>` of the tab's org: the categories, the next SKU, the default VAT rate, the tier contacts, the tags. */
  orgUrl: () => string
  /** An article that exists, being edited; false for a new one. */
  isEdit: () => boolean
}

export function useProductForm(opts: ProductFormOptions) {
  const { t } = useI18n()
  // FR-27.6: a role without the cost figures reads the product without them (the server sends none) and edits it
  // without them: no buying price, no margins, no buying-price slot. The server keeps the stored ones.
  const access = useAccess()
  const seesCosts = computed(() => access.can('products.costs'))
  // FR-27.11.D: the selling price and each price slot are levels a role sees or does not.
  const seesSelling = computed(() => access.can('products.price:selling'))

  const loadingCategories = ref(false)
  const categories = ref<ProductFormCategory[]>([])
  const skuField = useNextSku(() => !opts.isEdit(), opts.orgUrl) // a new article's SKU left empty: the next of the org's series

  // Every field the form holds is sent on a save (`payload`), and the update route names each one
  // (`integration/product-form-fields.flow.test.ts` reads this block).
  const form = reactive({
    sku: '', name: '', tariffCode: '', code: '', type: 'goods' as ProductType, category: '', categoryId: null as string | null, unit: 'pcs', barcode: '',
    description: '', isActive: true,
    purchasePrice: 0, sellingPrice: 0, taxRate: 0,
    trackInventory: true, minStockLevel: 0, maxStockLevel: 0,
    costingMethod: null as CostingMethod | null,
    standardCost: 0,
    tags: [] as string[],
  })

  const costingMethodItems = [
    { title: t('warehouse.costingWAC'), value: 'wac' },
    { title: 'FIFO', value: 'fifo' },
    { title: 'LIFO', value: 'lifo' },
    { title: 'FEFO', value: 'fefo' },
    { title: t('warehouse.costingStandard'), value: 'standard' },
  ]

  const { uomOptions } = useProductUnits()
  const { productTypeItems } = useProductTypes()

  const priceTiers = ref<PriceTier[]>([])
  const visibleFilters = reactive<Record<FilterKey, boolean>>({ contact: false, tags: false, minQty: false, validity: false })
  /**
   * The tiers table gives each figure a width of its own (`th` widths, and the fields' minimums in the styles of
   * `ProductFormTabs`). In a table whose every column names a width the browser shares the rest out among them, in
   * proportion: `#` stood 200 px wide and the prices a third of the page from their names. So one more column, with no
   * width, takes the rest, unless a filter column without a width (contacts, tags) is there to take it.
   */
  const spareColumn = computed(() => !visibleFilters.contact && !visibleFilters.tags)
  /** The columns after the price (validity is two): what a base-price row spans with one empty cell. */
  const trailingColumns = computed(() =>
    (visibleFilters.contact ? 1 : 0) + (visibleFilters.tags ? 1 : 0) + (visibleFilters.minQty ? 1 : 0)
    + (visibleFilters.validity ? 2 : 0) + (spareColumn.value ? 1 : 0))

  /**
   * The contacts a tier can be limited to. Loaded unpaged until FR-22.6 — the API's 10 newest
   * contacts — so an older one could not be chosen, and a tier that already named one showed its
   * id. One list serves every tier row; the contacts any tier names stay in it.
   */
  const tierContacts = useContactSearch({ orgUrl: opts.orgUrl, selected: () => priceTiers.value.flatMap(tier => tier.contactIds || []) })
  const tierContactItemProps = (tier: { contactIds?: string[] }) => inactiveContactItemProps(() => t('common.inactive'), () => tier.contactIds || [])
  const sellingPricePercent = ref(0)
  let updatingFromPercent = false

  // Canonical price-tier slots. Extended 2026-08-06 from 10 → 13 (added Цена 8/9/10):
  // the storeAvailability export carries Цена0..Цена9 (the old 10-slot model truncated
  // Цена8/Цена9), and Цена 10 is headroom for the full PlusMinus price-level range.
  const CANONICAL_TIER_NAMES: readonly string[] = PRICE_TIER_NAMES
  /** The slots this role edits: the levels it sees (FR-27.11), the buying-price one only with the cost figures. */
  const tierNames = (): readonly string[] => CANONICAL_TIER_NAMES.filter(n => access.can(capOfTier(n)))

  function makeDefaultTier(i: number, sellingPrice: number): PriceTier {
    return { name: tierNames()[i] || `Цена ${i}`, percent: 0, finalPrice: sellingPrice || 0, manualOverride: false, contactIds: [], tags: [], minQuantity: null, validFrom: '', validTo: '' }
  }

  /**
   * A slot for every level the role sees, added by name where the article has none; never one taken away.
   *
   * ⚠ FR-27.11.D: the server sends only the slots the role sees, so the form trims nothing. It used to cut the list to
   * the grant's count, and in an org on `roles` the grant is the token's claims until `/auth/me` answers: a role whose
   * legacy projection holds no price level lost every slot it was sent, and its Save then dropped them on the server.
   *
   * ⚠ Only into a free place (`tierSlotsToAdd`): an article holds `MAX_PRICE_TIERS` slots at most and the update route
   * stores what it is sent, so one whose slots carry other names („Price 1..10") must not get a second set here.
   */
  function ensureTierSlots() {
    for (const name of tierSlotsToAdd(priceTiers.value.map(tier => tier.name), tierNames())) {
      priceTiers.value.push({ ...makeDefaultTier(0, form.sellingPrice), name })
    }
  }

  /**
   * The purchase price moved: a tier that follows it goes to the new price plus its margin, and a tier fixed by hand
   * keeps its price, so its margin is what moves (it was left showing the margin over the OLD purchase price).
   * Prices to four decimals, margins to three: `price-precision.ts`.
   *
   * ⚠ A tier that is neither keeps both: a slot the backfill filled with the selling price at 0 %, a price an import
   * wrote. Every tier not fixed by hand used to be moved, and such a slot then took the purchase price itself, which
   * nobody chose. The goods receipt's cascade has always told them apart; this reads the same rule (`cascadeTiers`).
   */
  function recomputeTiersFromPurchase() {
    cascadeTiers(priceTiers.value, form.purchasePrice)
  }

  function onTierPercentChange(i: number) {
    const tier = priceTiers.value[i]
    tier.manualOverride = false
    // A margin typed here is a margin over the purchase price: from now on the tier follows it.
    tier.followsPurchase = true
    if (form.purchasePrice) tier.finalPrice = priceAtMargin(form.purchasePrice, tier.percent)
  }

  function onTierFinalPriceChange(i: number) {
    const tier = priceTiers.value[i]
    tier.manualOverride = true
    tier.followsPurchase = false
    if (form.purchasePrice) tier.percent = marginOver(form.purchasePrice, tier.finalPrice)
  }

  /** The stored tiers as the table edits them. */
  function tiersOf(product: any): PriceTier[] {
    return (product?.priceTiers || []).map((x: any) => ({
      name: x.name || '',
      percent: Number(x.percent) || 0,
      finalPrice: Number(x.finalPrice) || 0,
      manualOverride: !!x.manualOverride,
      contactIds: (x.contactIds || []).map((id: any) => String(id)),
      tags: x.tags || [],
      minQuantity: x.minQuantity ?? null,
      validFrom: x.validFrom ? String(x.validFrom).split('T')[0] : '',
      validTo: x.validTo ? String(x.validTo).split('T')[0] : '',
    }))
  }

  /** The article's tiers into the table: its own, a slot for every level it lacks, and which of them follow the purchase price. */
  function showTiers(product: any) {
    priceTiers.value = tiersOf(product)
    ensureTierSlots()
    markFollowers(priceTiers.value, product?.purchasePrice)
    void tierContacts.ensureSelected()
    // Turn on filter columns if any tier has a value in that filter, for nicer reveal UX.
    for (const tier of priceTiers.value) {
      if (tier.contactIds.length) visibleFilters.contact = true
      if (tier.tags.length) visibleFilters.tags = true
      if (tier.minQuantity != null) visibleFilters.minQty = true
      if (tier.validFrom || tier.validTo) visibleFilters.validity = true
    }
  }

  const rules = { required: (v: string) => !!v || t('validation.required') }
  const margin = computed(() => (form.purchasePrice > 0 ? marginOver(form.purchasePrice, form.sellingPrice) : 0))

  /**
   * A category is stored twice: `categoryId`, which the field edits, and the `category` name that
   * lists, reports and imports read. Some articles carry only the name (on 2026-10-26: every
   * product of the `regal` org, and the acme seed), and the field cannot show it. Saving
   * such an article used to write `category: ''`, erasing it. Now:
   *   - on load, a name exactly one category carries is linked to that category;
   *   - any other name is the field's placeholder, and saving keeps it;
   *   - the name changes only when the user changes the field: a pick takes the category's name,
   *     a clear drops it.
   */
  const unlinkedCategory = computed(() => (form.categoryId ? '' : form.category))

  /**
   * A NEW article has a category: the route that makes one refuses it without, and a new article saved with the
   * field empty got that refusal back as the save's error, with nothing on the field to say what was missing.
   * An article that exists may be saved with the field cleared: that drops its category, as it always did.
   */
  const categoryGiven = (picked: string | null) => opts.isEdit() || !!picked || !!form.category || t('validation.required')
  /** Whether a field of the Edit tab that must be filled is not. */
  const editTabIncomplete = () => (opts.isEdit() && !form.sku) || !form.name || !form.type || categoryGiven(form.categoryId) !== true

  function linkCategoryByName() {
    if (form.categoryId || !form.category) return
    const key = (s: string) => (s || '').trim().toLocaleLowerCase('bg')
    const hits = categories.value.filter(c => key(c.name) === key(form.category))
    if (hits.length === 1) form.categoryId = hits[0]._id
  }

  watch(() => form.categoryId, (id, old) => {
    if (id) {
      const cat = categories.value.find(c => c._id === id)
      if (cat) form.category = cat.name
    } else if (old) {
      form.category = ''
    }
  })

  // ── Percentage ↔ Price sync ──

  function calcPercent(price: number): number {
    return marginOver(form.purchasePrice, price)
  }

  function calcPrice(percent: number): number {
    return priceAtMargin(form.purchasePrice, percent)
  }

  function onSellingPriceChange() {
    if (updatingFromPercent) return
    sellingPricePercent.value = calcPercent(form.sellingPrice)
  }

  function onSellingPercentChange() {
    updatingFromPercent = true
    form.sellingPrice = calcPrice(sellingPricePercent.value)
    updatingFromPercent = false
  }

  function onPurchasePriceChange() {
    // Recalculate selling-price margin from current absolute prices
    sellingPricePercent.value = calcPercent(form.sellingPrice)
    // Cascade: each tier that follows the purchase price from its margin, each fixed one's margin from its price
    recomputeTiersFromPurchase()
  }

  // ── Loading and saving ──

  /** The org's categories, for the field. A helper the form offers: a role that reads none still opens the form. */
  async function fetchCategories() {
    loadingCategories.value = true
    try {
      categories.value = await listFormCategories(opts.orgUrl())
    } finally {
      loadingCategories.value = false
    }
  }

  /** A stored article into the form: its fields, its category linked where only the name is stored, its tiers. */
  function fillFrom(p: any) {
    Object.assign(form, {
      sku: p.sku || '', name: p.name || '', tariffCode: p.tariffCode || '', code: p.code || '', type: p.type || 'goods', category: p.category || '',
      categoryId: p.categoryId || null,
      unit: p.unit || 'pcs', barcode: p.barcode || '', description: p.description || '',
      isActive: p.isActive ?? true, purchasePrice: p.purchasePrice || 0, sellingPrice: p.sellingPrice || 0, taxRate: p.taxRate || 0,
      trackInventory: p.trackInventory ?? true, minStockLevel: p.minStockLevel || 0,
      maxStockLevel: p.maxStockLevel || 0,
      costingMethod: p.costingMethod || null,
      standardCost: p.standardCost || 0,
      tags: p.tags || [],
    })
    linkCategoryByName()
    sellingPricePercent.value = calcPercent(form.sellingPrice)
    // The article's price tiers; a slot with base-price defaults for every level it lacks.
    showTiers(p)
  }

  /** A new article: a slot for every level the role sees, each following the purchase price typed first. */
  function startNew() {
    // New product: seed the default slots client-side so the table is always full. (This called
    // `ensureTenTiers`, gone since the 10 → 13 rename, and threw on every new article — FR-22 B-2.)
    ensureTierSlots()
    // Empty slots at no purchase price yet: they follow the one typed, as they always did.
    markFollowers(priceTiers.value, 0)
  }

  /**
   * A new article starts at the org's default VAT rate, the one documents preselect, instead of
   * 0 % (FR-22 B-3). A rate the user has already typed is kept; a failed fetch keeps the field as is.
   */
  async function applyOrgDefaultVat() {
    try {
      const rate = await orgDefaultVatRate(opts.orgUrl())
      if (typeof rate === 'number' && form.taxRate === 0) form.taxRate = rate
    } catch { /* keep the field as is */ }
  }

  /**
   * What a save sends, to the create or the update route, or to the line's create (`/quick`): every field of the form
   * and the tiers. A role sends no figure it does not see, and the server keeps the stored ones.
   */
  function payload(): ProductFormBody {
    // Set category name from selected category for backward compat. No category selected leaves
    // the name alone: clearing the field already dropped it, and a name no category carries is kept.
    if (form.categoryId) {
      const cat = categories.value.find(c => c._id === form.categoryId)
      if (cat) form.category = cat.name
    }
    // As they are stored (the model trims them): the fields show what the article now holds.
    form.tariffCode = (form.tariffCode || '').trim()
    form.code = (form.code || '').trim()

    // Legacy customPrices/tagPrices UI was retired in Phase 7 (2026-04-21).
    // The server preserves the existing arrays when the field is omitted.
    const tiersPayload: ProductFormTierBody[] = priceTiers.value.map(tier => ({
      name: tier.name,
      percent: Number(tier.percent) || 0,
      finalPrice: Number(tier.finalPrice) || 0,
      manualOverride: !!tier.manualOverride,
      contactIds: (tier.contactIds || []).filter(Boolean),
      tags: (tier.tags || []).filter(Boolean),
      minQuantity: tier.minQuantity != null && tier.minQuantity !== ('' as any) ? Number(tier.minQuantity) : undefined,
      validFrom: tier.validFrom || undefined,
      validTo: tier.validTo || undefined,
    }))
    const body: ProductFormBody = { ...form, priceTiers: tiersPayload }
    if (!seesCosts.value) {
      // Nothing it cannot see: the server keeps the stored costs and margins.
      delete body.purchasePrice
      delete body.standardCost
      for (const tier of tiersPayload) delete tier.percent
    }
    // FR-27.11.C.4: nor a price of a level it does not see; the server merges the slots by name.
    if (!seesSelling.value) delete body.sellingPrice
    return body
  }

  return {
    orgUrl: opts.orgUrl,
    isEdit: opts.isEdit,
    seesCosts,
    seesSelling,
    form,
    categories,
    loadingCategories,
    skuField,
    costingMethodItems,
    uomOptions,
    productTypeItems,
    priceTiers,
    visibleFilters,
    spareColumn,
    trailingColumns,
    tierContacts,
    tierContactItemProps,
    sellingPricePercent,
    rules,
    margin,
    unlinkedCategory,
    categoryGiven,
    editTabIncomplete,
    linkCategoryByName,
    ensureTierSlots,
    showTiers,
    onTierPercentChange,
    onTierFinalPriceChange,
    onSellingPriceChange,
    onSellingPercentChange,
    onPurchasePriceChange,
    fetchCategories,
    fillFrom,
    startNew,
    applyOrgDefaultVat,
    payload,
  }
}

export type ProductFormApi = ReturnType<typeof useProductForm>
