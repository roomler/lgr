# Contact

## Entity Interface

**Source:** `packages/db/src/models/contact.model.ts`

```typescript
interface IContactAddress {
  type: string            // 'billing' | 'shipping' | 'office'
  street: string
  street2?: string
  city: string
  state?: string
  postalCode: string
  country: string
  isDefault: boolean
}

interface IContactBankDetail {
  bankName: string
  accountNumber: string
  iban?: string
  swift?: string
  currency: string        // default: 'EUR'
  isDefault: boolean
}

interface IContact extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  type: string            // 'customer' | 'supplier' | 'both'
  companyName?: string
  firstName?: string
  lastName?: string
  email?: string
  phone?: string
  mobile?: string
  website?: string
  taxNumber?: string      // the ЕИК
  vatNumber?: string
  registrationNumber?: string
  addresses: IContactAddress[]
  bankDetails: IContactBankDetail[]
  currency?: string
  paymentTermsDays: number  // default: 30
  creditLimit?: number
  discount?: number
  notes?: string
  representative?: string   // the МОЛ, the person legally responsible (FR-25a); was a notes line `МОЛ: <name>`
  tags?: string[]
  aliases?: string[]        // other names it is written under on documents ("Also known as", FR-28.12)
  accountReceivableId?: Types.ObjectId  // ref: Account
  accountPayableId?: Types.ObjectId     // ref: Account
  isActive: boolean         // default: true
  createdAt: Date
  updatedAt: Date
}
```

## Field Reference

### contacts

| Field | Mongo Type | SQLite Type | Required | Default | Notes |
|-------|-----------|-------------|----------|---------|-------|
| id / _id | ObjectId | TEXT PK | Yes | auto | Primary key |
| orgId / org_id | ObjectId | TEXT | Yes | - | Tenant ID (via tenantPlugin) |
| type | String | TEXT | Yes | - | `customer`, `supplier`, `both` |
| companyName / company_name | String | TEXT | No | - | |
| firstName / first_name | String | TEXT | No | - | |
| lastName / last_name | String | TEXT | No | - | |
| email | String | TEXT | No | - | |
| phone | String | TEXT | No | - | |
| mobile | String | TEXT | No | - | |
| website | String | TEXT | No | - | |
| taxNumber / tax_number | String | TEXT | No | - | the ЕИК |
| vatNumber / vat_number | String | TEXT | No | - | |
| registrationNumber / registration_number | String | TEXT | No | - | |
| currency | String | TEXT | No | - | |
| paymentTermsDays / payment_terms_days | Number | INTEGER | Yes | 30 | |
| creditLimit / credit_limit | Number | REAL | No | - | |
| discount | Number | REAL | No | - | |
| notes | String | TEXT | No | - | |
| representative | String | - | No | absent | FR-25a. The МОЛ: the person legally responsible for the company. The importers (books, partner directory, `seed-contacts`) write it here; before FR-25a they wrote a notes line `МОЛ: <name>`, which still counts as one when an import fills blanks (`config/contact-representative`), and which `scripts/backfill-contact-representative.ts` moves (the contact form offers "move to the field" for one such line among other notes). At most 200 characters, stored trimmed (`config/party-identity`). Shown on the contact's block of the document forms; no document prints it (owner, 2026-12-12). Mirrored lowered in `representativeLower` for the contact search (no index; `scripts/backfill-contact-representative-lower.ts` writes it for a МОЛ stored before the mirror) |
| tags | [String] | TEXT (JSON) | No | `[]` | JSON array in SQLite |
| aliases | [String] | - | No | absent | "Also known as": other names the company is written under on documents. Stored cleaned (`config/contact-aliases`), at most 50, each up to 200 characters. Mirrored lowered in `aliasesLower` for the contact search. An import that looks a contact up by name takes one of these for this contact when nobody is named so |
| accountReceivableId / account_receivable_id | ObjectId | TEXT | No | - | Ref: Account |
| accountPayableId / account_payable_id | ObjectId | TEXT | No | - | Ref: Account |
| isActive / is_active | Boolean | INTEGER | Yes | true / 1 | |
| createdAt / created_at | Date | TEXT | Yes | auto | |
| updatedAt / updated_at | Date | TEXT | Yes | auto | |

### contact_addresses

| Field | Mongo Type | SQLite Type | Required | Default | Notes |
|-------|-----------|-------------|----------|---------|-------|
| id | (subdoc _id) | TEXT PK | Yes | auto | |
| contact_id | (parent ref) | TEXT FK | Yes | - | CASCADE delete |
| type | String | TEXT | Yes | - | `billing`, `shipping`, `office` |
| street | String | TEXT | Yes | - | |
| street2 | String | TEXT | No | - | |
| city | String | TEXT | Yes | - | |
| state | String | TEXT | No | - | |
| postalCode / postal_code | String | TEXT | Yes | - | |
| country | String | TEXT | Yes | - | |
| isDefault / is_default | Boolean | INTEGER | Yes | false / 0 | |
| sort_order | - | INTEGER | No | 0 | SQLite only |

### contact_bank_details

| Field | Mongo Type | SQLite Type | Required | Default | Notes |
|-------|-----------|-------------|----------|---------|-------|
| id | (subdoc _id) | TEXT PK | Yes | auto | |
| contact_id | (parent ref) | TEXT FK | Yes | - | CASCADE delete |
| bankName / bank_name | String | TEXT | Yes | - | |
| accountNumber / account_number | String | TEXT | Yes | - | |
| iban | String | TEXT | No | - | |
| swift | String | TEXT | No | - | |
| currency | String | TEXT | Yes | `EUR` | |
| isDefault / is_default | Boolean | INTEGER | Yes | false / 0 | |
| sort_order | - | INTEGER | No | 0 | SQLite only |

## Relationships

| Relation | Target Model | Field | Type |
|----------|-------------|-------|------|
| Belongs to | Org | orgId | Many-to-one |
| References | Account | accountReceivableId | Many-to-one (optional) |
| References | Account | accountPayableId | Many-to-one (optional) |
| Has many | ContactAddress | addresses (embedded) / contact_addresses (child table) | One-to-many |
| Has many | ContactBankDetail | bankDetails (embedded) / contact_bank_details (child table) | One-to-many |
| Referenced by | Invoice | contactId | One-to-many |
| Referenced by | PaymentOrder | contactId | One-to-many |
| Referenced by | CashOrder | contactId | One-to-many |
| Referenced by | StockMovement | contactId | One-to-many |
| Referenced by | ProductCustomPrice | contactId | One-to-many |

## API Endpoints

**Base URL:** `/api/org/:orgId/invoicing/contact`

**Controller:** `packages/api/src/invoicing/controllers/contact.controller.ts`

| Method | Path | Description | Auth | Query Params |
|--------|------|-------------|------|-------------|
| GET | `/` | List contacts (paginated) | Yes | `type`, `tags`, `page`, `size`, `sortBy`, `sortOrder` |
| POST | `/` | Create contact | Yes | - |
| GET | `/:id` | Get contact by ID | Yes | - |
| PUT | `/:id` | Update contact | Yes | - |
| GET | `/:id/usage` | What names the contact, kind by kind: `{ usage: { rows: [{kind, count, model?}], total, deletable } }` (`contacts.delete`) | Yes | - |
| DELETE | `/:id` | Delete contact: a soft delete, `isActive: false` + `deactivatedAt`. With `permanent=true`, deleted for good, only while nothing names it (else 409 `contact_in_use` with the usage) | Yes | `permanent` |

**List response key:** `contacts`

### A deleted (deactivated) contact

Since 2026-12-08 ((regal-pz deleted a customer and could still pick it on new invoices)):

- Every party picker still LISTS it, so a search for it says why it cannot be had: marked „Inactive" in the error
  colour, last in a partner picker's `prefer=` order, and disabled, except the contact the field already holds
  (`ui-shared/composables/inactive-contact.ts`). The „Search Contact" dialog tints its row and explains instead of
  choosing.
- The server refuses it as the party of a NEW document, reservation or supplier order: 422 `contact_inactive`, with
  `name` and `contactIds` (`services/biz/inactive-contact.ts`; orders from products answer `client_inactive` /
  `supplier_inactive`). A document already made out to it keeps it: edits, the form's whole re-save and issuing go
  through, and a credit or debit note may name the customer of the invoice it corrects.
- No supplier hint or order prefill names it (`getDefaultSuppliers` reads on past it).
- Report and ledger filters, an accounting analytic's link and a payment order still take it, marked: those name
  history or settle business already done (a deleted supplier's open bill is still paid), not new business.

Reactivating it (`PUT /:id` with `isActive: true`) makes it a party again.

### Deleting it for good (owner, 2026-12-08)

The Contacts page's delete first asks what names the contact (`GET /:id/usage`,
`services/biz/contact-usage.service.ts`), and shows a count per kind, each opening its list filtered to the contact:
sales and purchase documents by type, cash-register documents, stock movements, customer and supplier orders,
reservations, payment and cash orders, POS transactions, journal entries, analytic accounts, product prices and
suppliers, supplier article names. The kinds come from the schemas (every `ref: 'Contact'` path), so a model added
later is counted the day it is added (as `other` until it gets a name).

- Nothing names it: delete it for good (`DELETE /:id?permanent=true`) or deactivate it.
- Anything names it: deactivate only. The server takes the count again before a delete for good and answers 409
  `contact_in_use` with the usage, whatever the dialog showed.
- A caller is not told of what its role does not see (FR-27.6): bills without `bills.view`, orders and reservations
  without the order capabilities. Those still count, in one `hidden` row.

**MongoDB indexes:**
- `{ orgId: 1, type: 1 }`
- `{ orgId: 1, email: 1 }`
- `{ orgId: 1, companyName: 1 }`
- `{ orgId: 1, taxNumber: 1 }`
- `{ orgId: 1, vatNumber: 1 }`
