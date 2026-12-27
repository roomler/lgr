import type { PosSaleBody } from '../api/pos'
import type { TillCartLine } from './till-sale'

/**
 * FR-20.135 (#1281, B50 step 2): a sale whose answer has not come outlives its page. From the press until a final answer it is kept
 * outside the page: behind a shop's server by LGR Desktop, on its disk (`desktop/src-tauri/src/kept_sale.rs`), since the page's
 * address can change between two starts; anywhere else in the browser's storage of this address.
 *
 * ⚠ Nothing here throws a sale away for its age, a sign-out or another person: one that is lost is rung up a second time.
 * What lies there is what the sale sends (articles, quantities, prices, the method) with the ids of its org, session and
 * cashier. No name of a person, and no customer: the till has none.
 */
export interface KeptSale {
  v: 1
  /** The sale's `Idempotency-Key`. */
  key: string
  /** When it was pressed first, in ms. */
  at: number
  orgId: string
  cashierId: string
  sessionId: string
  /** What was sent, to the letter: the server knows the sale by its key and this. */
  body: PosSaleBody
}

export const KEPT_PREFIX = 'lgr_kept_sale:'
const SHELL = '/__lgr/kept-sale'
/** The shell answers from this computer. ⚠ No longer: a press waits for it. */
const SHELL_WITHIN_MS = 2000

export interface KeptSalesEnv {
  /** The page's storage, or null where there is none. */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> | null
  /** Asks the shell. Null: this page does not come through its proxy. */
  shell: ((path: string, init?: RequestInit) => Promise<Response>) | null
}

/** LGR Desktop's proxy serves a shop's page at this address alone (`proxy.rs#origin_for`). */
export function browserEnv(): KeptSalesEnv {
  let storage: Storage | null = null
  try { storage = window.localStorage } catch { /* a browser that allows none */ }
  const proxied = location.protocol === 'http:' && location.hostname === '127.0.0.1'
  return {
    storage,
    shell: proxied ? (path, init) => fetch(path, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' }, signal: AbortSignal.timeout(SHELL_WITHIN_MS) }) : null,
  }
}

const isKept = (s: any): s is KeptSale => s?.v === 1 && typeof s.key === 'string' && !!s.sessionId && !!s.orgId && Array.isArray(s.body?.lines) && s.body.lines.length > 0 && Array.isArray(s.body.payments)

export function createKeptSales(env: KeptSalesEnv) {
  /** Whether the shell keeps sales. An older one sends the question on to the server, whose answer is a page or a 404. */
  let shellKeeps = false

  function inStorage(): unknown[] {
    const found: unknown[] = []
    try {
      for (let i = 0; i < (env.storage?.length ?? 0); i++) {
        const name = env.storage!.key(i)
        if (!name?.startsWith(KEPT_PREFIX)) continue
        try { found.push(JSON.parse(env.storage!.getItem(name) ?? 'null')) } catch { /* not ours to read, nor to remove */ }
      }
    } catch { /* no storage */ }
    return found
  }
  async function inShell(): Promise<unknown[]> {
    if (!env.shell) return []
    try {
      const res = await env.shell(SHELL)
      const said = await res.json()
      shellKeeps = (res.ok && Array.isArray(said?.kept)) || said?.code === 'not_kept'
      return Array.isArray(said?.kept) ? said.kept : []
    } catch {
      return []
    }
  }

  return {
    /** Every sale kept here, the oldest first. Both places: an older shell left them in the page's storage. */
    async all(): Promise<KeptSale[]> {
      const byKey = new Map<string, KeptSale>()
      for (const sale of [...inStorage(), ...await inShell()]) if (isKept(sale)) byKey.set(sale.key, sale)
      return [...byKey.values()].sort((a, b) => a.at - b.at)
    },
    /** Kept before it is sent. False: neither place took it (a full disk). The sale goes all the same, as it did before this. */
    async keep(sale: KeptSale): Promise<boolean> {
      const said = JSON.stringify(sale)
      if (env.shell && shellKeeps) {
        try {
          if ((await env.shell(`${SHELL}/${sale.key}`, { method: 'PUT', body: said })).ok) return true
        } catch { /* the page's storage, then */ }
      }
      try {
        env.storage?.setItem(KEPT_PREFIX + sale.key, said)
        return !!env.storage
      } catch {
        return false
      }
    },
    /** ⚠ Only once the answer is known. One that could not be taken away is asked about again, and answered with the sale it made. */
    async drop(key: string): Promise<void> {
      try { env.storage?.removeItem(KEPT_PREFIX + key) } catch { /* no storage */ }
      if (env.shell && shellKeeps) await env.shell(`${SHELL}/${key}`, { method: 'DELETE' }).catch(() => { /* still there: the next page asks for it again, and has the same sale back */ })
    },
  }
}

/** The basket the sale was sent from. The price's name is not in it. */
export const cartOf = (sale: KeptSale): TillCartLine[] => sale.body.lines.map((l: any) => ({
  productId: l.productId, name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate ?? 0, ...(l.discount ? { discount: l.discount } : {}),
}))

export interface Till { orgId?: string; cashierId?: string | null; sessionId?: string }

/**
 * What a page does with each. `here`: this cashier's in the session that is open: its basket, held. `mine`: this cashier's in
 * another session, or none is shown (the server could not be asked): said, with a button. `others`: another person's in this
 * organisation: said, no more, for the server lets nobody else finish it. Another organisation's is not told at all.
 */
export function sortKept(all: KeptSale[], till: Till): { here: KeptSale | null; mine: KeptSale[]; others: KeptSale[] } {
  const ours = all.filter(s => s.orgId === till.orgId)
  const mine = ours.filter(s => !!till.cashierId && s.cashierId === till.cashierId)
  const here = mine.find(s => s.sessionId === till.sessionId) ?? null
  return { here, mine: mine.filter(s => s !== here), others: ours.filter(s => !mine.includes(s)) }
}
