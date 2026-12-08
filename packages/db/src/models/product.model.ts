import { Schema, model, type Document, type Types } from 'mongoose'
import { MAX_PRICE_TIERS } from 'config/constants'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { loweredFieldsPlugin } from '../plugins/lowered-fields.plugin.js'
import { replicate } from '../replication/declare.js'

export interface IProductDimensions {
  length: number
  width: number
  height: number
  unit: string
}

export interface IProductCustomPrice {
  name: string
  contactId: Types.ObjectId
  price: number
  minQuantity?: number
  validFrom?: Date
  validTo?: Date
}

export interface IProductTagPrice {
  name: string
  tag: string
  price: number
  minQuantity?: number
  validFrom?: Date
  validTo?: Date
}

export interface IProductCategoryPrice {
  name: string
  categoryId: Types.ObjectId
  price: number
  minQuantity?: number
  validFrom?: Date
  validTo?: Date
}

export interface IProductVariant {
  name: string
  options: string[]
}

export interface IProductPriceTier {
  name: string
  percent: number
  finalPrice: number
  manualOverride: boolean
  contactIds?: Types.ObjectId[]
  tags?: string[]
  minQuantity?: number
  validFrom?: Date
  validTo?: Date
}

export interface IProduct extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  sku: string
  barcode?: string
  name: string
  /**
   * The customs tariff number of the goods (HS / CN / TARIC), as the org writes it. Free text; empty when not kept.
   * Searched since 2026-12-08 (owner), FROM ITS START only (same day, owner): „7318" finds 73181552, „1000" does not
   * find 82051000. The `fromStart` part of `searchLower`, after its own mark.
   */
  tariffCode?: string
  /**
   * The article's code from the org's previous system (an internal number, an EAN, a customs number). Text, so its
   * leading zeros stay; not unique (two articles may carry one). Searched like the SKU; empty when not kept.
   */
  code?: string
  description?: string
  category: string
  categoryId?: Types.ObjectId
  type: string
  unit: string
  purchasePrice: number
  sellingPrice: number
  currency: string
  taxRate: number
  revenueAccountId?: Types.ObjectId
  expenseAccountId?: Types.ObjectId
  inventoryAccountId?: Types.ObjectId
  trackInventory: boolean
  minStockLevel?: number
  maxStockLevel?: number
  weight?: number
  dimensions?: IProductDimensions
  images?: string[]
  customPrices: IProductCustomPrice[]
  tagPrices: IProductTagPrice[]
  categoryPrices: IProductCategoryPrice[]
  priceTiers: IProductPriceTier[]
  variants?: IProductVariant[]
  tags?: string[]
  costingMethod?: string
  standardCost?: number
  isActive: boolean
  deactivatedAt?: Date
  nameLower?: string
  skuLower?: string
  barcodeLower?: string
  descriptionLower?: string
  categoryLower?: string
  codeLower?: string
  tariffCodeLower?: string
  /**
   * FR-30.11: the name, SKU, barcode and description mirrors joined (`plugins/search-field.ts`; no category since
   * migration 0028), the one field the product search reads, then the code's mirror and, after its own mark, the tariff
   * code's, each only when the article has one (an article without them keeps its value).
   */
  searchLower?: string
  createdAt: Date
  updatedAt: Date
}

const productSchema = new Schema<IProduct>(
  {
    sku: { type: String, required: true },
    barcode: String,
    name: { type: String, required: true },
    tariffCode: { type: String, trim: true },
    code: { type: String, trim: true },
    description: String,
    category: { type: String, required: true },
    categoryId: { type: Schema.Types.ObjectId, ref: 'ProductCategory' },
    type: { type: String, required: true, enum: ['goods', 'service', 'raw_material', 'finished_product'] },
    unit: { type: String, required: true },
    purchasePrice: { type: Number, default: 0 },
    sellingPrice: { type: Number, default: 0 },
    currency: { type: String, default: 'EUR' },
    taxRate: { type: Number, default: 0 },
    revenueAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
    expenseAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
    inventoryAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
    trackInventory: { type: Boolean, default: true },
    minStockLevel: Number,
    maxStockLevel: Number,
    weight: Number,
    dimensions: {
      length: Number,
      width: Number,
      height: Number,
      unit: String,
    },
    images: [String],
    customPrices: [
      {
        name: { type: String, required: true },
        contactId: { type: Schema.Types.ObjectId, ref: 'Contact', required: true },
        price: { type: Number, required: true },
        minQuantity: Number,
        validFrom: Date,
        validTo: Date,
      },
    ],
    tagPrices: [
      {
        name: { type: String, required: true },
        tag: { type: String, required: true },
        price: { type: Number, required: true },
        minQuantity: Number,
        validFrom: Date,
        validTo: Date,
      },
    ],
    categoryPrices: [
      {
        name: { type: String, required: true },
        categoryId: { type: Schema.Types.ObjectId, ref: 'ProductCategory', required: true },
        price: { type: Number, required: true },
        minQuantity: Number,
        validFrom: Date,
        validTo: Date,
      },
    ],
    priceTiers: {
      type: [
        {
          _id: false,
          name: { type: String, required: true },
          percent: { type: Number, default: 0 },
          finalPrice: { type: Number, required: true, min: 0 },
          manualOverride: { type: Boolean, default: false },
          contactIds: [{ type: Schema.Types.ObjectId, ref: 'Contact' }],
          tags: [String],
          minQuantity: Number,
          validFrom: Date,
          validTo: Date,
        },
      ],
      default: [],
      validate: {
        validator: (arr: unknown[]) => !arr || arr.length <= MAX_PRICE_TIERS,
        message: `priceTiers exceeds maximum of ${MAX_PRICE_TIERS} slots`,
      },
    },
    variants: [
      {
        name: { type: String, required: true },
        options: [String],
      },
    ],
    tags: [String],
    costingMethod: { type: String, enum: ['wac', 'fifo', 'lifo', 'fefo', 'standard'] },
    standardCost: Number,
    isActive: { type: Boolean, default: true },
    deactivatedAt: Date,
    nameLower: { type: String, index: true },
    skuLower: { type: String, index: true },
    barcodeLower: { type: String, index: true },
    descriptionLower: String,
    categoryLower: { type: String },
    // Trimmed like its source: an update's mirror is written from the text as sent, before the source's own trim.
    codeLower: { type: String, trim: true },
    tariffCodeLower: { type: String, trim: true },
    // FR-30.11: the name, SKU, barcode and description mirrors joined, the one field the product search reads
    // (`plugins/search-field.ts`; no category since migration 0028), then the code's mirror and, after its mark, the
    // tariff code's, when the article has them.
    searchLower: String,
  },
  { timestamps: true },
)

productSchema.plugin(tenantPlugin)
productSchema.plugin(loweredFieldsPlugin, {
  fields: {
    name: 'nameLower',
    sku: 'skuLower',
    barcode: 'barcodeLower',
    description: 'descriptionLower',
    category: 'categoryLower',
    code: 'codeLower',
    tariffCode: 'tariffCodeLower',
  },
  // The code (2026-12-07) is an optional part, the tariff code (2026-12-08, owner) a `fromStart` one, matched only from
  // its start: an article without them keeps the value it had. `scripts/backfill-product-search-field.ts` (which
  // declares the same parts) fills a mirror stored without one, and the field after it.
  // ⚠ No category (owner, 2026-12-08): typed text never finds an article by its category, the category filter does.
  // Migration 0028 took it out of the articles written before.
  joined: {
    field: 'searchLower',
    parts: ['nameLower', 'skuLower', 'barcodeLower', 'descriptionLower'],
    optional: ['codeLower'],
    fromStart: ['tariffCodeLower'],
  },
})
productSchema.index({ orgId: 1, sku: 1 }, { unique: true })
productSchema.index({ orgId: 1, barcode: 1 })
productSchema.index({ orgId: 1, category: 1 })
productSchema.index({ orgId: 1, categoryId: 1 })
// FR-30.4: no text index. Nothing ran a `$text` query, and every write kept one up; migration 0016 drops it.
// FR-30.1: the Products list's sorts (`config/list-sorts`): the newest first (the grid's default) and by name
// (the API's), each a page read off the index instead of the organization's every article sorted in memory.
productSchema.index({ orgId: 1, createdAt: -1 })
productSchema.index({ orgId: 1, name: 1 })
// FR-30.11: the search. Its unanchored pattern is tested on these keys, so a search's matches ("active" included) and
// their ids are read from the keys alone, and only the page is fetched.
productSchema.index({ orgId: 1, searchLower: 1, isActive: 1, _id: 1 })
productSchema.index({ orgId: 1, tags: 1 })
productSchema.index({ orgId: 1, 'priceTiers.contactIds': 1 })

replicate(productSchema, { class: 'R' })

export const Product = model<IProduct>('Product', productSchema)
