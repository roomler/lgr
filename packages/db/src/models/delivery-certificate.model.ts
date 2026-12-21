import { Schema, model, type Document, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { replicate } from '../replication/declare.js'

/**
 * FR-35: a „Декларация за съответствие" (`CERT-YYYY-NNNNN`) over one or more deliveries of ONE document (R3): one,
 * several or all. Each delivery it covers was active when it was made, and names it (`Delivery.certificateId`) while
 * both stay active. Never deleted: a storno keeps its number and frees its deliveries for another certificate (R5).
 */
export interface IDeliveryCertificate extends Document {
  orgId: Types.ObjectId
  number: string
  invoiceId: Types.ObjectId
  invoiceNumber: string
  invoiceType: string
  contactId?: Types.ObjectId
  date: Date
  deliveryIds: Types.ObjectId[]
  status: 'active' | 'storno'
  stornoAt?: Date
  stornoBy?: Types.ObjectId
  stornoReason?: string
  /** Made by R7 from the document's `certificateNumber`. */
  migrated?: boolean
  createdBy?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const deliveryCertificateSchema = new Schema<IDeliveryCertificate>(
  {
    number: { type: String, required: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true },
    invoiceNumber: { type: String, required: true },
    invoiceType: { type: String, required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    date: { type: Date, required: true },
    deliveryIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Delivery' }], required: true },
    status: { type: String, required: true, enum: ['active', 'storno'], default: 'active' },
    stornoAt: Date,
    stornoBy: { type: Schema.Types.ObjectId, ref: 'User' },
    stornoReason: { type: String, maxlength: 500 },
    migrated: Boolean,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
)

deliveryCertificateSchema.plugin(tenantPlugin)
deliveryCertificateSchema.index({ orgId: 1, number: 1 }, { unique: true })
deliveryCertificateSchema.index({ orgId: 1, invoiceId: 1 })

replicate(deliveryCertificateSchema, { class: 'R' })

export const DeliveryCertificate = model<IDeliveryCertificate>('DeliveryCertificate', deliveryCertificateSchema)
