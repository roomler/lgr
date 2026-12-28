/**
 * What a storno brings back into the stock (D-7). The till's storno books it (`register.service#runStornoSteps`), and the
 * import of a replaced server's sales, in the sale's own transaction (FR-20.84).
 */
import type { ClientSession } from 'mongoose'
import type { IStockMovement } from 'dal/entities'
import { StockMovement } from 'db/models'
import { getRepos } from '../../context.js'
import { returnedUnitCost } from '../invoicing.service.js'
import { movementLineValue } from '../line-rounding.js'
import { createNumberedMovement } from '../movement-number.js'
import { confirmMovement } from '../warehouse.service.js'

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
/** A line of a storno's return: what it sold for, as FR-07 and the digest read `totalCost`, and what it cost apart. */
interface ReturnedLine { productId: unknown; quantity: number; unitCost: number; totalCost: number; resolvedUnitCost: number }

/**
 * The storno's return (D-7): the goods go back where they left from, at the cost they left at.
 *
 * The till restocked at the SALE price, which pulled `avgCost` towards the selling price. The
 * original dispatch recorded what each line cost when it left; the return brings it back at that
 * (`returnedUnitCost`), through `confirmMovement` like every movement. If the sale moved no stock,
 * neither does its storno. A crash after the return was created finds it again by the storno's id.
 * A part brings back what its own lines name, and nothing else (`partReturned`).
 *
 * ⚠ The cost goes in `resolvedUnitCost`, which stock, the layers and the valuation entry read, and
 * `unitCost` stays the price, as on every invoice-born line (#467). At cost there, FR-07 showed a
 * returned line's cost as its value, and the period's profit kept what the customer took back.
 *
 * `join`: a caller's transaction to book in (the import of a replaced server's sales). What it books is then added to
 * `booked`, which the caller announces after its commit (`confirmMovement`'s `session`).
 */
export async function returnStornoStock(userId: string, storno: any, original: any, join?: { session: ClientSession; booked: IStockMovement[] }): Promise<string | undefined> {
  const r = getRepos()
  const session = join?.session
  const confirm = async (id: string) => {
    const m = await confirmMovement(id, r, session ? { session } : undefined)
    join?.booked.push(m)
  }
  const existing: any[] = await StockMovement.find({ orgId: storno.orgId, invoiceId: storno._id, type: 'return' }, null, session ? { session } : {}).lean().exec()
  if (existing.length) {
    for (const m of existing) if (m.status === 'draft') await confirm(String(m._id))
    return String(existing[0]._id)
  }
  const dispatches: any[] = await StockMovement.find({
    orgId: original.orgId, invoiceId: original._id, type: 'dispatch', status: 'completed',
  }, null, session ? { session } : {}).lean().exec()
  const orgId = String(storno.orgId)
  let first: string | undefined
  for (const d of dispatches) {
    const lines: ReturnedLine[] = storno.register?.storno?.partial
      ? await partReturned(orgId, d, storno, original.roundsLines === true)
      : await Promise.all((d.lines || []).map(async (l: any) => {
        const price = Number(l.unitCost) || 0
        return {
          productId: l.productId, quantity: l.quantity, unitCost: price, totalCost: movementLineValue(l.quantity, price, original.roundsLines === true),
          resolvedUnitCost: await returnedUnitCost(orgId, String(l.productId), String(d.fromWarehouseId), [l], r),
        }
      }))
    if (!lines.length) continue
    const movement = await createNumberedMovement(r, String(storno.orgId), {
      type: 'return',
      status: 'draft',
      date: new Date(),
      toWarehouseId: d.fromWarehouseId,
      ...(storno.contactId ? { contactId: storno.contactId } : {}),
      invoiceId: storno._id,
      lines,
      totalAmount: round2(lines.reduce((s: number, l: any) => s + l.totalCost, 0)),
      notes: `Storno ${storno.invoiceNumber} of ${original.invoiceNumber}`,
      createdBy: userId,
    }, session ? { session } : undefined)
    await confirm(movement.id)
    first ??= movement.id
  }
  return first
}

/**
 * What a part brings back of one dispatch: the lines it names that left from there, at the cost that product left at.
 * A product the sale's dispatch does not carry (no stock kept on it) moved nothing, and comes back as nothing. Several
 * lines of one product are one cost, weighted, because which of them a part returns is not something the shelf knows.
 * Its price is its own line's, which is the sale's.
 */
async function partReturned(orgId: string, dispatch: any, storno: any, rounds: boolean): Promise<ReturnedLine[]> {
  const out: ReturnedLine[] = []
  for (const l of storno.lines || []) {
    if (!l.productId || (l.warehouseId && String(l.warehouseId) !== String(dispatch.fromWarehouseId))) continue
    const left = (dispatch.lines || []).filter((x: any) => String(x.productId) === String(l.productId))
    const quantity = left.reduce((s: number, x: any) => s + (Number(x.quantity) || 0), 0)
    if (!(quantity > 0)) continue
    const price = Number(l.unitPrice) || 0
    out.push({
      productId: l.productId, quantity: l.quantity, unitCost: price, totalCost: movementLineValue(l.quantity, price, rounds),
      resolvedUnitCost: await returnedUnitCost(orgId, String(l.productId), String(dispatch.fromWarehouseId), left, getRepos()),
    })
  }
  return out
}
