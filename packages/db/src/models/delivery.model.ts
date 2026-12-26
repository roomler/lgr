import { Schema, model, type Document, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { replicate } from '../replication/declare.js'

/**
 * FR-35: a delivery of a sales document (`DEL-YYYY-NNNNN`), and its one handover protocol (`pppNumber`,
 * `PPP-YYYY-NNNNN`), issued with it: one to one, never one without the other (R3).
 *
 * Paperwork only (R1): it moves no stock and touches no ledger. It holds any subset of the document's lines, each with
 * a quantity up to what is still undelivered (R4, `services/biz/deliveries`). Never deleted: a storno keeps its numbers
 * and frees its quantities (R5). `certificateId` names the ACTIVE certificate that covers it, if any: at most one.
 *
 * `migrated`: made by R7 from the numbers the document carried before deliveries existed (`ppProtocolNumber`,
 * `certificateNumber`); at most one per document.
 */
export interface IDeliveryLine {
  /** The document line's id, or its index when its lines carry none (`config/deliveries#lineKeyOf`). */
  lineId: string
  productId?: Types.ObjectId
  name: string
  unit: string
  quantity: number
}

export interface IDelivery extends Document {
  orgId: Types.ObjectId
  number: string
  pppNumber: string
  invoiceId: Types.ObjectId
  /** The document's number and type when the delivery was made, for the list and its search. */
  invoiceNumber: string
  invoiceType: string
  contactId?: Types.ObjectId
  date: Date
  lines: IDeliveryLine[]
  receivedBy?: string
  /** Prints in the PPP's „Допълнителна информация". */
  note?: string
  status: 'active' | 'storno'
  certificateId?: Types.ObjectId | null
  stornoAt?: Date
  stornoBy?: Types.ObjectId
  stornoReason?: string
  migrated?: boolean
  createdBy?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const deliverySchema = new Schema<IDelivery>(
  {
    number: { type: String, required: true },
    pppNumber: { type: String, required: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true },
    invoiceNumber: { type: String, required: true },
    invoiceType: { type: String, required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    date: { type: Date, required: true },
    lines: {
      type: [
        new Schema(
          {
            lineId: { type: String, required: true },
            productId: { type: Schema.Types.ObjectId, ref: 'Product' },
            name: { type: String, default: '' },
            unit: { type: String, default: '' },
            quantity: { type: Number, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    receivedBy: { type: String, maxlength: 200 },
    note: { type: String, maxlength: 1000 },
    status: { type: String, required: true, enum: ['active', 'storno'], default: 'active' },
    certificateId: { type: Schema.Types.ObjectId, ref: 'DeliveryCertificate' },
    stornoAt: Date,
    stornoBy: { type: Schema.Types.ObjectId, ref: 'User' },
    stornoReason: { type: String, maxlength: 500 },
    migrated: Boolean,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
)

deliverySchema.plugin(tenantPlugin)
deliverySchema.index({ orgId: 1, number: 1 }, { unique: true })
deliverySchema.index({ orgId: 1, pppNumber: 1 }, { unique: true })
deliverySchema.index({ orgId: 1, invoiceId: 1 })
deliverySchema.index({ orgId: 1, contactId: 1 })
deliverySchema.index({ orgId: 1, date: -1 })
// R7: one migrated delivery per document, whoever makes it first (the migration, or the first write on the document).
deliverySchema.index({ orgId: 1, invoiceId: 1, migrated: 1 }, { unique: true, partialFilterExpression: { migrated: true }, name: 'one_migrated_delivery' })

replicate(deliverySchema, { class: 'R' })

export const Delivery = model<IDelivery>('Delivery', deliverySchema)
