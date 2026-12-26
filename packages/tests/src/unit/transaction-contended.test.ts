import { afterEach, expect, it } from 'bun:test'
import { mongoose } from 'db/connection'
import { inTransaction } from 'services/biz/transaction'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1602: a removal of 300 lines while the till sold one of their articles every 50 ms. The driver runs the transaction again
 * for two minutes and then throws what the server said last, and a person read "Caused by :: Write conflict …".
 */
const real = mongoose.startSession
afterEach(() => { (mongoose as any).startSession = real })

const thrown = async (e: Record<string, unknown>, labels: string[]) => {
  const error = Object.assign(new Error('Caused by :: Write conflict during plan execution'), e, { errorLabels: labels, hasErrorLabel: (l: string) => labels.includes(l) })
  ;(mongoose as any).startSession = async () => ({ withTransaction: async () => { throw error }, endSession: async () => {} })
  const said = await captureRejection(inTransaction(async () => 1)) as any
  return { said, error }
}

it('goods changed by others until the driver gave up: said in our words, with the cause for the log', async () => {
  for (const code of [112, 251, 24]) {
    const { said, error } = await thrown({ code }, ['TransientTransactionError'])
    expect([code, said.message, said.cause === error, said.code]).toEqual([code, 'The same records were changed by others all the while. Nothing was saved: try again', true, 'transaction_contended'])
  }
})

it('a commit nobody knows the end of, a connection that broke, and any other error stay what they are', async () => {
  for (const [e, labels] of [[{ code: 112 }, ['TransientTransactionError', 'UnknownTransactionCommitResult']], [{ name: 'MongoNetworkError' }, ['TransientTransactionError']], [{ code: 112 }, []]] as const) {
    const { said, error } = await thrown(e, [...labels])
    expect(said).toBe(error)
  }
})
