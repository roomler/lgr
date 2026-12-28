import { ref } from 'vue'
import { confirmMovement as confirm, deleteMovement } from '../api/movements'

/** #1763: a delivery booked from a paper of Files (`doc-import/types.ts#HandDelivery`). */
export interface BookedDelivery { id: string; number: string; date: string; supplier: string | null; warehouse: string | null; quantity: number; articles: number }
export type DeliveryAnswer = 'same' | 'another' | null

/** The question of `PaperBookedQuestion.vue`, which stands once in the app: two pages confirm a movement. */
export const paperBooked = ref<{ deliveries: BookedDelivery[]; answer: (says: DeliveryAnswer) => void } | null>(null)

/**
 * Confirms a movement. A receipt whose paper Files has booked is asked about first: another delivery is booked; of the same
 * one the draft goes, since its goods are in stock. Closed without an answer it stays a draft, and the refusal is thrown.
 */
export async function confirmMovement(id: string, body: { createCount?: boolean }): Promise<void> {
  try {
    await confirm(id, body)
  } catch (e: any) {
    const said = e?.response?.data
    if (said?.code !== 'delivery_booked') throw e
    const says = await new Promise<DeliveryAnswer>((resolve) => { paperBooked.value = { deliveries: said.deliveries, answer: resolve } })
    paperBooked.value = null
    if (says === 'another') await confirm(id, { ...body, anotherDelivery: true })
    else if (says === 'same') await deleteMovement(id)
    else throw e
  }
}
