import { ref } from 'vue'
import { confirmMovement as book, deleteMovement, getMovement } from '../api/movements'

/** #1763: a delivery booked from a paper of Files (`doc-import/types.ts#HandDelivery`). */
export interface BookedDelivery { id: string; number: string; date: string; supplier: string | null; warehouse: string | null; quantity: number; articles: number }
export type DeliveryAnswer = 'same' | 'another' | null
/** What the draft being confirmed brings, beside what was booked: `differs` where the two are not the same goods. */
export interface DraftGoods { quantity: number; articles: number; differs: boolean }

/** The question of `PaperBookedQuestion.vue`, which stands once in the app: two pages confirm a movement. */
export const paperBooked = ref<{ deliveries: BookedDelivery[]; draft: DraftGoods | null; answer: (says: DeliveryAnswer) => void } | null>(null)

/** The draft's goods for the question; none where it cannot be read, and the question is asked all the same. */
export async function draftGoods(id: string, booked: BookedDelivery[]): Promise<DraftGoods | null> {
  const lines = await getMovement(id).then(r => r.stockMovement.lines, () => null)
  if (!lines) return null
  const quantity = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0)
  const articles = new Set(lines.map(l => l.productId)).size
  return { quantity, articles, differs: !booked.some(b => b.articles === articles && Math.abs(b.quantity - quantity) < 1e-6) }
}

/**
 * Confirms a movement. A receipt whose paper Files has booked is asked about first: another delivery is booked; of the same
 * one the draft goes, since its goods are in stock. Closed without an answer it stays a draft, and the refusal is thrown.
 * Answers what happened, as a key of the words to say it with.
 */
export async function confirmMovement(id: string, body: { createCount?: boolean }): Promise<'common.completedSuccessfully' | 'warehouse.paperBooked.deleted'> {
  try {
    await book(id, body)
  } catch (e: any) {
    const said = e?.response?.data
    if (said?.code !== 'delivery_booked') throw e
    const draft = await draftGoods(id, said.deliveries)
    const says = await new Promise<DeliveryAnswer>((resolve) => { paperBooked.value = { deliveries: said.deliveries, draft, answer: resolve } })
    paperBooked.value = null
    if (says === 'another') await book(id, { ...body, anotherDelivery: true })
    else if (says === 'same') { await deleteMovement(id); return 'warehouse.paperBooked.deleted' }
    else throw e
  }
  return 'common.completedSuccessfully'
}
