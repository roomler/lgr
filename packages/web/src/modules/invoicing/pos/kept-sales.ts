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
/** Beside a sale that ended and that LGR Desktop could not take off its disk: this address never shows it again. */
const ENDED_PREFIX = 'lgr_ended_sale:'
/** One that cannot be read, after a person looked for its sale: kept, and asked about no more. */
const ASIDE_PREFIX = 'lgr_unread_sale:'
const SHELL = '/__lgr/kept-sale'
/** The shell answers from this computer. ⚠ No longer for a sale about to be sent: a press waits for it. */
const SHELL_WITHIN_MS = 2000
/** For what no press waits for: an antivirus or a tired disk may hold the shell up. */
const SHELL_AT_LAST_MS = 15_000
/** When a removal the shell refused is asked for again. */
const DROP_AGAIN_MS = [1000, 5000]

export interface KeptSalesEnv {
  /** The page's storage, or null where there is none. */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> | null
  /** Asks the shell. Null: this page does not come through its proxy. */
  shell: ((path: string, init?: RequestInit, withinMs?: number) => Promise<Response>) | null
  /** The wait before a removal is asked for again; a test has none. */
  sleep?: (ms: number) => Promise<unknown>
}

/** What is kept here, as far as it can be told. */
export interface Kept {
  /** The oldest first. */
  sales: KeptSale[]
  /** The keys of what is there and cannot be read: a sale that may have no answer. */
  unreadable: string[]
  /** False: the shell has not answered, so nobody knows what it keeps. */
  heard: boolean
}

/** LGR Desktop's proxy serves a shop's page at this address alone (`proxy.rs#origin_for`). */
export function browserEnv(): KeptSalesEnv {
  let storage: Storage | null = null
  try { storage = window.localStorage } catch { /* a browser that allows none */ }
  const proxied = location.protocol === 'http:' && location.hostname === '127.0.0.1'
  return {
    storage,
    shell: proxied ? (path, init, withinMs = SHELL_WITHIN_MS) => fetch(path, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' }, signal: AbortSignal.timeout(withinMs) }) : null,
  }
}

const isKept = (s: any): s is KeptSale => s?.v === 1 && typeof s.key === 'string' && !!s.sessionId && !!s.orgId && Array.isArray(s.body?.lines) && s.body.lines.length > 0 && Array.isArray(s.body.payments)

export function createKeptSales(env: KeptSalesEnv) {
  /** Whether the shell keeps sales. An older one sends the question on to the server, whose answer is a page or a 404. */
  let shellKeeps = false
  /** The sales it may have on its disk. ⚠ One it refused is not there, and nothing of it is left to take away (#1721). */
  const onItsDisk = new Set<string>()

  /** The sales whose end this page was told. ⚠ Never offered again, whatever became of their files. */
  const ended = new Set<string>()
  const sleep = env.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))

  function hasEnded(key: string): boolean {
    try { return ended.has(key) || !!env.storage?.getItem(ENDED_PREFIX + key) } catch { return ended.has(key) }
  }
  function inStorage(): Array<[string, unknown]> {
    const found: Array<[string, unknown]> = []
    try {
      for (let i = 0; i < (env.storage?.length ?? 0); i++) {
        const name = env.storage!.key(i)
        if (!name?.startsWith(KEPT_PREFIX)) continue
        let sale: unknown = null
        try { sale = JSON.parse(env.storage!.getItem(name) ?? 'null') } catch { /* named as unreadable */ }
        found.push([name.slice(KEPT_PREFIX.length), sale])
      }
    } catch { /* no storage */ }
    return found
  }
  async function inShell(withinMs: number): Promise<{ found: Array<[string, unknown]>; heard: boolean }> {
    if (!env.shell) return { found: [], heard: true }
    let said: any = null
    try {
      const res = await env.shell(SHELL, undefined, withinMs)
      said = await res.json().catch((e: any) => { if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw e }) // a page is no JSON
    } catch {
      return { found: [], heard: false }
    }
    shellKeeps = Array.isArray(said?.kept) || said?.code === 'not_kept'
    // It keeps sales and cannot read its own directory: whatever is there, it is not nothing.
    if (said?.code === 'not_kept') return { found: [['', null]], heard: true }
    if (!shellKeeps) return { found: [], heard: true }
    for (const key of [...said.kept.map((s: any) => String(s?.key ?? '')), ...(said.unreadable ?? [])]) onItsDisk.add(key)
    return { found: [...said.kept.map((s: any) => [String(s?.key ?? ''), s]), ...(said.unreadable ?? []).map((key: string) => [key, null])], heard: true }
  }
  /** Off the shell's disk, asked for again when it is refused. */
  async function offTheShell(key: string): Promise<boolean> {
    for (const wait of [0, ...DROP_AGAIN_MS]) {
      if (wait) await sleep(wait)
      try {
        if ((await env.shell!(`${SHELL}/${key}`, { method: 'DELETE' }, SHELL_AT_LAST_MS)).ok) return true
      } catch { /* again */ }
      try { env.storage?.setItem(ENDED_PREFIX + key, '1') } catch { /* asked again, then said */ }
    }
    return false
  }

  const store = {
    /** Every sale kept here. Both places: an older shell left them in the page's storage. */
    async all(patient = false): Promise<Kept> {
      const byKey = new Map<string, KeptSale>()
      const unreadable = new Set<string>()
      const shell = await inShell(patient ? SHELL_AT_LAST_MS : SHELL_WITHIN_MS)
      for (const [key, sale] of [...inStorage(), ...shell.found]) {
        if (hasEnded(key)) { if (!ended.has(key)) void store.drop(key) } // an earlier page's: its file may let go by now
        else if (isKept(sale)) byKey.set(sale.key, sale)
        else unreadable.add(key)
      }
      for (const key of byKey.keys()) unreadable.delete(key) // the other place has it whole
      return { sales: [...byKey.values()].sort((a, b) => a.at - b.at), unreadable: [...unreadable], heard: shell.heard }
    },
    /** Kept before it is sent. False: neither place took it (a full disk). The sale goes all the same, as it did before this. */
    async keep(sale: KeptSale): Promise<boolean> {
      const said = JSON.stringify(sale)
      if (env.shell && shellKeeps) {
        try {
          const taken = (await env.shell(`${SHELL}/${sale.key}`, { method: 'PUT', body: said })).ok
          if (taken) onItsDisk.add(sale.key)
          if (taken) return true
        } catch {
          onItsDisk.add(sale.key) // it did not say: the page's storage too
        }
      }
      try {
        env.storage?.setItem(KEPT_PREFIX + sale.key, said)
        return !!env.storage
      } catch {
        return false
      }
    },
    /**
     * ⚠ Only once the answer is known. From here on this page never offers it, and neither does the next, by the mark that the
     * shell writes beside it or this address keeps. False: none of that could be done, so the next page may offer it.
     */
    async drop(key: string): Promise<boolean> {
      ended.add(key)
      let gone = true
      try { env.storage?.removeItem(KEPT_PREFIX + key) } catch { gone = false }
      if (env.shell && shellKeeps && onItsDisk.has(key)) {
        if (await offTheShell(key)) {
          try { env.storage?.removeItem(ENDED_PREFIX + key) } catch { /* it names a sale that is gone */ }
        } else {
          try { gone = !!env.storage?.getItem(ENDED_PREFIX + key) } catch { gone = false }
        }
      }
      return gone
    },
    /** One that cannot be read, once a person has looked for its sale. Put aside where it lies, never deleted. */
    async putAside(key: string): Promise<void> {
      try {
        const said = env.storage?.getItem(KEPT_PREFIX + key)
        if (said != null) {
          env.storage!.setItem(ASIDE_PREFIX + key, said)
          env.storage!.removeItem(KEPT_PREFIX + key)
        }
      } catch { /* the next page asks again */ }
      if (key && env.shell && shellKeeps) await env.shell(`${SHELL}/${key}/aside`, { method: 'POST' }, SHELL_AT_LAST_MS).catch(() => { /* the same */ })
    },
  }
  return store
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
