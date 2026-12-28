import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

export interface IOrgAddress {
  type: string
  street: string
  city: string
  state?: string
  postalCode: string
  country: string
  isDefault?: boolean
}

export interface IOrgBankDetail {
  bankName: string
  accountNumber?: string
  iban?: string
  swift?: string
  currency?: string
  isDefault?: boolean
}

export interface IOrgBooksBranch {
  orgId: Types.ObjectId
  /** Tags what the branch posts: `PZ`, `SF`. */
  code: string
  label: string
  /**
   * What its sales documents' numbers start with. The accountant's journal names no store, and a
   * sales document's number is the one thing in it that says whose it is.
   */
  docSeries?: string[]
  /**
   * On a split: the HOME keeps this store's share, and the store no books (#1718), so that it can move to a server of
   * its own (FR-25 §3.11). It stays a branch: the comparisons read its documents.
   */
  shareAtHome?: boolean
}

/**
 * A store of the same legal entity that sells outside LGR, in its own program. It has no org and posts
 * nothing: the books carry its documents only as the accountant keys them. Its series is named so the
 * register's rows of it are told apart from what is missing.
 */
export interface IOrgBooksExternalBranch {
  code: string
  label?: string
  docSeries: string[]
}

/**
 * FR-25 R7: one legal entity's books spread over its store orgs, each holding its own share. Every
 * org of the group carries it, with the same `branches` (the group, itself included) and the same
 * home. A sales document in a store's series is that store's; everything else is the home's, which
 * also holds the opening and the VAT files. The home may be no store, and then none of the `branches`; and it may keep a
 * store's share (`shareAtHome`): that store is `mode: 'branch'` and names no split (#1718).
 */
export interface IOrgBooksSplit {
  homeOrgId: Types.ObjectId
}

export interface IOrgBooks {
  mode: 'own' | 'books' | 'branch'
  /** On a branch. */
  booksOrgId?: Types.ObjectId
  /** On a branch. */
  branchCode?: string
  /** On the books org. */
  branches?: IOrgBooksBranch[]
  /** On the books org. */
  externalBranches?: IOrgBooksExternalBranch[]
  /** On every org of a split (FR-25 R7). Unset: one books org holds the whole of the books. */
  split?: IOrgBooksSplit
}

export interface IOrg extends Document {
  _id: Types.ObjectId
  name: string
  slug: string
  description?: string
  logo?: string
  /**
   * FR-20.3 — global's own record of the highest home epoch it has seen for this org, beside the
   * `org_homes` row. A row that disagrees with it (or a missing row once it is set) puts the org
   * in `hold`: read-only until a sys-admin resolves it. Unset for every org that never moved.
   */
  homeEpochHighWater?: number
  ownerId: Types.ObjectId
  taxNumber?: string
  vatNumber?: string
  email?: string
  phone?: string
  website?: string
  // FR-25a: what a Bulgarian document prints of its issuer beside the numbers above.
  /** The person legally responsible for the company (МОЛ / управител). */
  representative?: string
  /** Where the company's documents are issued (`Място на сделката`): a town. */
  placeOfIssue?: string
  /** The company's economic activity code (КИД/НКИД). */
  activityCode?: string
  addresses?: IOrgAddress[]
  bankDetails?: IOrgBankDetail[]
  settings: {
    baseCurrency: string
    fiscalYearStart: number
    dateFormat: string
    timezone: string
    locale: string
    /**
     * Which kind of deployment of the company this org is, shown as a PROD / DEV badge beside its
     * name in the org menu so nobody keys real work into a test copy, or the other way round.
     * Unset reads as "no badge": every org that never asked for one.
     *
     * ⚠ Written only by `scripts/org-clone.ts`, never by an org admin: the `PUT /org/:orgId` body
     * does not list it. A test copy (`dev`) is also the only kind of org the clone engine will
     * ever write into (`services/biz/org-clone`), so a mislabelled production org cannot be
     * overwritten by a sync that was pointed at the wrong slug.
     */
    environment?: 'prod' | 'dev'
    taxConfig: {
      vatEnabled: boolean
      defaultVatRate: number
      vatRates: { name: string; rate: number }[]
      taxIdLabel: string
    }
    payroll: {
      payFrequency: string
      socialSecurityRate: number
      healthInsuranceRate: number
      pensionRate: number
      /** FR-25 §6.4: `bg` is the Bulgarian calculation. Unset keeps the generic behaviour exactly. */
      engine?: 'bg'
    }
    inventory?: {
      defaultCostingMethod?: string
      /**
       * „Allow Negative Stock" (#1240): an invoice's issue, and a received bill's void, may take more than the
       * warehouse holds (`orgAllowsNegativeStock`). Default false. The till has its own, `cashRegister.allowNegativeStock`.
       */
      allowNegativeStock?: boolean
      autoPostJournalEntries?: boolean
      defaultInventoryAccountId?: string
      defaultCOGSAccountId?: string
      useLocations?: boolean
    }
    /** FR-21: the cash register (the till and every cash-register document). */
    cashRegister?: {
      /**
       * Whether the till may sell what the warehouse does not hold (FR-21.16). Unset means YES,
       * which is what the till always did: it never checked. `false` checks the stock before a
       * receipt can print, and refuses the sale. Not `inventory.allowNegativeStock`, which
       * defaults to false: following it would have made every till that never touched it refuse
       * sales. That one is the invoices' (#1240).
       */
      allowNegativeStock?: boolean
      /**
       * Whether a sale needs a connected printer (2026-10-31). Unset means YES: a till sale, and a
       * back-office sale that asks for a receipt, is refused when its warehouse's device is not
       * connected. `false` is for an org with no device at all — a demo or a test org.
       */
      requireConnectedDevice?: boolean
      /**
       * FR-9.11 (#1349): a session somebody forgot to close closes by itself at `time` (`HH:MM`, the org's own
       * `timezone`), on the org's home. Off unless the org turns it on. People close their own sessions as before:
       * this touches only one still open at that time, opened before it.
       */
      autoClose?: { enabled?: boolean; time?: string }
    }
    /** The invoicing app's own settings. */
    invoicing?: {
      /**
       * FR-35 R6: the payment methods (`IInvoice.paymentMethod` keys) whose documents must be delivered. Shown, never
       * blocking: such a document not fully delivered is marked on the lists and the form. UNSET reads as
       * `['bank_transfer']` (`config/deliveries#deliveryRequiredMethodsOf`); an empty list names none.
       */
      deliveryRequiredPaymentMethods?: string[]
      /**
       * #1485 (owner, 2026-12-21): whether a sales document (an invoice, an offer, a proforma, a credit or a debit
       * note, a cash sale) may carry a line without an article, a description typed in. UNSET reads as YES, what every
       * org did before (`config/zero-lines#typedLinesAllowedOf`); `false` refuses such a line for every role, the
       * Administrator's too (regal-pz and regal-sf, migration 0036). Where it is allowed, a typed line's price is still
       * `sales-docs.manual-price`'s to give.
       */
      allowTypedLines?: boolean
      /**
       * #1537 (owner, 2026-12-22): whether a new document (an invoice, a quote, a note, a cash sale, a bill, a stock
       * note) rounds each line's quantity × price to the cent before it sums them. UNSET reads as NO
       * (`config/line-rounding#lineRoundingOf`). On at regal-pz and regal-sf (migration 0037). A document keeps the rule
       * it was made with (`Invoice.roundsLines`).
       */
      roundLines?: boolean
    }
    /**
     * FR-27 (#529): which model decided access, as last switched (`legacy`, `shadow`, `roles`). Read by nothing since
     * P3-2: every org is decided by its people's roles, and P3-6 removed the legacy model and shadow mode.
     */
    access?: {
      model?: 'legacy' | 'shadow' | 'roles'
      /** FR-27.3: the role an invite that names none starts a person with; replaces a set's `isDefault`. */
      defaultRoleId?: Types.ObjectId
    }
    accounting?: {
      defaultReceivableAccountId?: string
      defaultPayableAccountId?: string
      defaultRevenueAccountId?: string
      defaultExpenseAccountId?: string
      /**
       * #362: output VAT (e.g. 4532) and input VAT (e.g. 4531). Unset, an entry's tax line goes to
       * the revenue / expense account, as it did before.
       */
      defaultOutputVatAccountId?: string
      defaultInputVatAccountId?: string
      defaultSaleJournalId?: string
      defaultPurchaseJournalId?: string
      defaultCashJournalId?: string
      defaultBankJournalId?: string
      /**
       * FR-21.2: where a POS session's counted-versus-expected cash difference is posted. Unset,
       * the session journal entry posts no over/short line and the difference stays on the session.
       */
      cashOverShortAccountId?: string
      autoPostInvoiceEntries?: boolean
      autoPostPaymentEntries?: boolean
      /**
       * FR-25 §3.1: one legal entity's books in one org, with its stores as branches. Unset is
       * `own`: the org keeps its own books, as every org did before this (FR-25 D2).
       *
       * ⚠ The one place an org knows about another. Only `scripts/link-books.ts` writes it, never an
       * org admin's API, and it refuses two orgs whose `taxNumber` differ. No request-scoped read
       * crosses orgs: the tenant guard is untouched, so a branch's user still gets 403 on the books.
       */
      books?: IOrgBooks
    }
    /**
     * FR-11 (#21) — the daily digest email. `hour` is ORG-LOCAL, read through
     * `settings.timezone`, which this feature is the first consumer of.
     */
    dailyDigest?: {
      enabled?: boolean
      /** 0–23, in `settings.timezone`. */
      hour?: number
      recipients?: { userId: string }[]
      sections?: Record<string, boolean>
      /** Overrides `settings.locale` for the digest only. */
      locale?: string
    }
    /**
     * FR-13.10 (#24) — the per-org backup bundle. `enabled` defaults FALSE and gates the
     * SCHEDULER only: an admin can always take a manual backup of their own org. 73 of the 80
     * orgs in production are `e2e-*` test tenants, and nightly-bundling all of them would put
     * artifacts nobody wants on the PV that is already the tightest resource in the system.
     */
    backup?: {
      enabled?: boolean
      /** 0–23, in `settings.timezone`. Falls back to `config.backup.hour`. */
      hour?: number
    }
    /**
     * FR-14.19 (#57) — LGR Desktop clients.
     *
     * ⚠ `ephemeralKeysEnabled` defaults FALSE and is checked on USE, not only when a key is
     * minted, so turning it off revokes the whole class of reusable enrollment keys at once. They
     * exist for the field-test lanes' throwaway VMs; a normal org should never have one.
     */
    desktop?: {
      ephemeralKeysEnabled?: boolean
    }
    /**
     * FR-20.2 (P2-1) — masters registered with global. `ephemeralKeysEnabled` is the desktops'
     * rule again: off by default, checked on USE, for the field lanes' throwaway masters only.
     */
    node?: {
      ephemeralKeysEnabled?: boolean
      /**
       * FR-20.69 (P3-3): whether this org's files travel to global's mirror while its home is a
       * master. Unset is yes; `false` is the metadata-only option: the records are mirrored, the
       * files stay on the master. Global's own, like the rest of `settings.node`.
       */
      mirrorFiles?: boolean
    }
    modules: string[]
    integrations?: {
      googleDrive?: { accessToken: string; refreshToken: string; expiresAt: Date; email: string }
      onedrive?: { accessToken: string; refreshToken: string; expiresAt: Date; email: string }
      dropbox?: { accessToken: string; refreshToken: string; expiresAt: Date; email: string }
      roomler?: boolean
      tickytack?: boolean
      purestat?: boolean
    }
  }
  subscription: {
    plan: string
    maxUsers: number
    expiresAt?: Date
    stripeCustomerId?: string
    stripeSubscriptionId?: string
    status: string
    currentPeriodEnd?: Date
    cancelAtPeriodEnd: boolean
  }
  createdAt: Date
  updatedAt: Date
}

/** The VAT rate an org has until it stores its own. */
export const MODEL_DEFAULT_VAT_RATE = 20

const orgSchema = new Schema<IOrg>(
  {
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    description: String,
    logo: String,
    homeEpochHighWater: Number,
    ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
    taxNumber: String,
    vatNumber: String,
    email: String,
    phone: String,
    website: String,
    // FR-25a. No defaults, so no org needs a backfill.
    representative: String,
    placeOfIssue: String,
    activityCode: String,
    addresses: [
      {
        type: { type: String, required: true, enum: ['billing', 'shipping', 'office'] },
        street: { type: String, required: true },
        city: { type: String, required: true },
        state: String,
        postalCode: { type: String, required: true },
        country: { type: String, required: true },
        isDefault: { type: Boolean, default: false },
      },
    ],
    bankDetails: [
      {
        bankName: { type: String, required: true },
        accountNumber: String,
        iban: String,
        swift: String,
        currency: { type: String, default: 'EUR' },
        isDefault: { type: Boolean, default: false },
      },
    ],
    settings: {
      baseCurrency: { type: String, default: 'EUR' },
      fiscalYearStart: { type: Number, default: 1 },
      dateFormat: { type: String, default: 'DD.MM.YYYY' },
      // #1402: Bulgarian time, the zone LGR's orgs keep and the one every reader falls back to (`orgTimeZone`). It was
      // Europe/Berlin, an hour behind: from 00:00 to 01:00 Sofia time such an org's day was still the day before.
      timezone: { type: String, default: 'Europe/Sofia' },
      locale: { type: String, default: 'en' },
      // No default: unset is "no badge", so no org needs a backfill.
      environment: { type: String, enum: ['prod', 'dev'] },
      taxConfig: {
        vatEnabled: { type: Boolean, default: true },
        defaultVatRate: { type: Number, default: MODEL_DEFAULT_VAT_RATE },
        vatRates: [{ name: String, rate: Number }],
        taxIdLabel: { type: String, default: 'VAT ID' },
      },
      payroll: {
        payFrequency: { type: String, default: 'monthly' },
        socialSecurityRate: { type: Number, default: 0 },
        healthInsuranceRate: { type: Number, default: 0 },
        pensionRate: { type: Number, default: 0 },
        engine: { type: String, enum: ['bg'] },
      },
      inventory: {
        defaultCostingMethod: { type: String, enum: ['wac', 'fifo', 'lifo', 'fefo', 'standard'], default: 'wac' },
        allowNegativeStock: { type: Boolean, default: false },
        autoPostJournalEntries: { type: Boolean, default: false },
        defaultInventoryAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultCOGSAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        useLocations: { type: Boolean, default: false },
      },
      // No default: an org that never set it reads as "allowed" (see the interface).
      cashRegister: {
        allowNegativeStock: Boolean,
        requireConnectedDevice: Boolean,
        autoClose: {
          enabled: Boolean,
          time: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
        },
      },
      // FR-35 R6. ⚠ `default: undefined`: an array path defaults to `[]`, which would read as "none required" on every
      // org that never chose, where unset means the default (`['bank_transfer']`).
      invoicing: {
        deliveryRequiredPaymentMethods: { type: [String], default: undefined },
        // #1485. No default: unset is "allowed", so no org needs a backfill and a lean read sees what was chosen.
        allowTypedLines: Boolean,
        // #1537. No default: unset is "no", what every org did before.
        roundLines: Boolean,
      },
      // FR-27: unset is `legacy`.
      access: {
        model: { type: String, enum: ['legacy', 'shadow', 'roles'] },
        defaultRoleId: { type: Schema.Types.ObjectId, ref: 'Role' },
      },
      accounting: {
        defaultReceivableAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultPayableAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultRevenueAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultExpenseAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultOutputVatAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultInputVatAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        defaultSaleJournalId: { type: Schema.Types.ObjectId, ref: 'Journal' },
        defaultPurchaseJournalId: { type: Schema.Types.ObjectId, ref: 'Journal' },
        defaultCashJournalId: { type: Schema.Types.ObjectId, ref: 'Journal' },
        defaultBankJournalId: { type: Schema.Types.ObjectId, ref: 'Journal' },
        cashOverShortAccountId: { type: Schema.Types.ObjectId, ref: 'Account' },
        autoPostInvoiceEntries: { type: Boolean, default: false },
        autoPostPaymentEntries: { type: Boolean, default: false },
        // FR-25 §3.1. No defaults, so no org needs a backfill: unset is `own`.
        books: {
          mode: { type: String, enum: ['own', 'books', 'branch'] },
          booksOrgId: { type: Schema.Types.ObjectId, ref: 'Org' },
          branchCode: String,
          branches: {
            type: [new Schema({
              orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
              code: { type: String, required: true },
              label: { type: String, required: true },
              docSeries: { type: [String], default: undefined },
              shareAtHome: Boolean,
            }, { _id: false })],
            default: undefined,
          },
          externalBranches: {
            type: [new Schema({
              code: { type: String, required: true },
              label: String,
              docSeries: { type: [String], required: true },
            }, { _id: false })],
            default: undefined,
          },
          // FR-25 R7. A nested path with no default: unset stays absent, so no org needs a backfill.
          split: {
            homeOrgId: { type: Schema.Types.ObjectId, ref: 'Org' },
          },
        },
      },
      // FR-11 (#21). Every section defaults ON: a digest nobody configured in detail
      // should still be the full picture — switching parts OFF is the deliberate act.
      dailyDigest: {
        enabled: { type: Boolean, default: false },
        hour: { type: Number, default: 7, min: 0, max: 23 },
        recipients: [{ userId: { type: Schema.Types.ObjectId, ref: 'User' } }],
        sections: {
          kpis: { type: Boolean, default: true },
          documents: { type: Boolean, default: true },
          materials: { type: Boolean, default: true },
          stock: { type: Boolean, default: true },
          corrections: { type: Boolean, default: true },
          undocumentedSales: { type: Boolean, default: true },
          duplicates: { type: Boolean, default: true },
          editedAfterIssue: { type: Boolean, default: true },
          ops: { type: Boolean, default: true },
          // FR-13.6 (#24) — the ONE section that defaults OFF. Backup status is
          // infrastructure state for whoever operates the deployment, not tenant data; every
          // org sees the same cluster-wide figures. Turning it on is the deliberate act here,
          // and it is the last step of the Layer-1 install (docs/BACKUP-RUNBOOK.md §3).
          backups: { type: Boolean, default: false },
          // FR-20.100 — the org's own server; built only there, so on lgrai.app it is never present.
          server: { type: Boolean, default: true },
        },
        locale: String,
      },
      // FR-13.10 (#24). Gates the SCHEDULER only — a manual backup is always available to an
      // org admin. Defaults off for the same reason the digest's Backups section does: it
      // must be a deliberate act, not something 73 e2e tenants inherit.
      backup: {
        enabled: { type: Boolean, default: false },
        hour: { type: Number, min: 0, max: 23 },
      },
      // FR-14.19 — reusable enrollment keys for throwaway field-test VMs. Off unless asked for.
      desktop: {
        ephemeralKeysEnabled: { type: Boolean, default: false },
      },
      // FR-20.2 — reusable registration keys for the field lanes' throwaway masters. Off unless asked for.
      node: {
        ephemeralKeysEnabled: { type: Boolean, default: false },
        // FR-20.69: unset means "mirror the files too". No default, so no org needs a backfill.
        mirrorFiles: { type: Boolean },
      },
      modules: [{ type: String }],
      integrations: {
        googleDrive: { accessToken: String, refreshToken: String, expiresAt: Date, email: String },
        onedrive: { accessToken: String, refreshToken: String, expiresAt: Date, email: String },
        dropbox: { accessToken: String, refreshToken: String, expiresAt: Date, email: String },
        roomler: { type: Boolean, default: false },
        tickytack: { type: Boolean, default: false },
        purestat: { type: Boolean, default: false },
      },
    },
    subscription: {
      plan: { type: String, default: 'free' },
      maxUsers: { type: Number, default: 3 },
      expiresAt: Date,
      stripeCustomerId: String,
      stripeSubscriptionId: String,
      status: { type: String, default: 'active' },
      currentPeriodEnd: Date,
      cancelAtPeriodEnd: { type: Boolean, default: false },
    },
  },
  { timestamps: true },
)

replicate(orgSchema, {
  class: 'S',
  // The org is the document itself: no `orgId`, its `_id` is the org (applied by `{_id}`).
  orgPath: '_id',
  // The company's own data and its settings are the home's (FR-20.63).
  home: ['name', 'description', 'logo', 'ownerId', 'taxNumber', 'vatNumber', 'email', 'phone', 'website', 'representative', 'placeOfIssue', 'activityCode', 'addresses', 'bankDetails', 'settings', 'createdAt', 'updatedAt'],
  // ⚠ Global's: the address label, the billing, the cloud integrations' tokens, the masters' enrolment
  // switch, the link to a legal entity's books (a sys-admin's, on global: FR-25 §3.1), and the second
  // home record. A page never overwrites them (acceptance 33).
  global: ['slug', 'subscription', 'settings.integrations', 'settings.node', 'settings.accounting.books', 'homeEpochHighWater'],
  node: [],
})

export const Org = model<IOrg>('Org', orgSchema)

/**
 * An org's default VAT rate: the one it stores, else the model's.
 *
 * For a reader that holds the org as it is stored (`.lean()`). A document holds only the settings somebody saved,
 * so a key the schema gained later is absent there and no default fills it in. Read as a plain number, such an
 * org's rate is 0: a new article is then exempt, a line made for it carries no VAT, and nothing says so.
 */
export function defaultVatRateOf(org: { settings?: { taxConfig?: { defaultVatRate?: unknown } | null } | null } | null | undefined): number {
  const rate = org?.settings?.taxConfig?.defaultVatRate
  return typeof rate === 'number' && Number.isFinite(rate) ? rate : MODEL_DEFAULT_VAT_RATE
}

/**
 * An org's settings as a client may see them (S-29). `settings.integrations` reserves an access and
 * a refresh token per cloud provider. Nothing writes them today, but the routes that return the
 * org answer every member of it, so a token stored there would reach every browser.
 */
export function settingsForClient<T>(settings: T): T {
  if (!settings || typeof settings !== 'object') return settings
  const s: any = typeof (settings as any).toObject === 'function' ? (settings as any).toObject() : { ...(settings as any) }
  if (s.integrations && typeof s.integrations === 'object') {
    s.integrations = Object.fromEntries(Object.entries(s.integrations).map(([provider, value]) => {
      if (!value || typeof value !== 'object') return [provider, value]
      const { accessToken: _a, refreshToken: _r, ...rest } = value as Record<string, unknown>
      return [provider, rest]
    }))
  }
  return s
}

/** `settingsForClient`, applied to a whole serialised org. */
export function orgForClient<T extends { settings?: unknown }>(org: T): T {
  return org?.settings ? { ...org, settings: settingsForClient(org.settings) } : org
}
