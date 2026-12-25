import { describe, it, expect } from 'bun:test'
import { createIdempotentAction, isOutcomeUnknown } from 'ui-shared/composables/idempotency'
import { receiptRefusalKey } from 'ui-shared/cash-register/receipt-refusal'

/**
 * The client half of #155: when a POS screen reuses its `Idempotency-Key`, and when it starts
 * a new attempt. Reusing it wrongly sends a new sale as a replay (the server answers 422 or
 * returns the old sale); dropping it wrongly lets a retry ring the basket up twice.
 */

const body = { type: 'sale', total: 24 }
const key = (a: ReturnType<typeof createIdempotentAction>, b: unknown = body) => a.headers(b)['Idempotency-Key']
const err = (status?: number, data?: unknown) => (status === undefined ? { message: 'Network Error' } : { response: { status, data } })

describe('Idempotency-Key on the client', () => {
  it('keeps the key while the outcome is unknown: no answer, a proxy timeout, the printer\'s pod gone, still in progress', () => {
    for (const e of [err(), err(408), err(502), err(504), err(503, { code: 'fiscal_holder_unreachable' }), err(409, { code: 'idempotency_in_progress' })]) {
      const a = createIdempotentAction()
      const first = key(a)
      a.settle(e)
      expect(key(a)).toBe(first)
      expect(isOutcomeUnknown(e)).toBe(true)
    }
  })

  it('starts a new attempt after a definitive answer: success or the server\'s own refusal', () => {
    for (const e of [undefined, err(400, { message: 'Session is closed' }), err(503, { code: 'fiscal_error' }), err(409, { code: 'storno_in_progress' }), err(422)]) {
      const a = createIdempotentAction()
      const first = key(a)
      a.settle(e)
      expect(key(a)).not.toBe(first)
    }
  })

  it('a different body is a new attempt, even mid-retry — an edited cart is not a replay', () => {
    const a = createIdempotentAction()
    const first = key(a)
    a.settle(err())
    expect(key(a, { ...body, total: 36 })).not.toBe(first)
  })

  it('run() sends the key, keeps it across an unanswered attempt and drops it after an answer', async () => {
    const a = createIdempotentAction()
    const sent: string[] = []
    const send = (fail?: unknown) => async (h: Record<string, string>) => {
      sent.push(h['Idempotency-Key'])
      if (fail) throw fail
      return 'ok'
    }
    await a.run(body, send(err())).catch(() => {})
    await a.run(body, send())
    await a.run(body, send())
    expect(sent[1]).toBe(sent[0])     // the retry of the unanswered attempt
    expect(sent[2]).not.toBe(sent[1]) // a new attempt after success
  })

  it('keys are long, random and accepted by the server\'s pattern', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 100; i++) seen.add(key(createIdempotentAction()))
    expect(seen.size).toBe(100)
    for (const k of seen) expect(k).toMatch(/^[A-Za-z0-9._:-]{8,128}$/)
  })
})

describe('a sale recorded whose receipt is still to be sent (#1553)', () => {
  const refused = (data: Record<string, unknown>) => ({ response: { status: 409, data } })

  it('keeps the key, so that the next press prints that sale and does not make a second one', () => {
    const attempt = createIdempotentAction()
    const body = { lines: [1] }
    const key = attempt.headers(body)
    attempt.settle(refused({ code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'fiscal_device_not_connected' }))
    expect(attempt.headers(body)).toEqual(key)
  })

  it('is said in the org\'s language, and any other request in progress in words of its own', () => {
    expect(receiptRefusalKey({ code: 'idempotency_in_progress', reason: 'receipt_not_sent' })).toBe('cashRegister.receipt.notSentYet')
    // #1566: past its till's update's time, the way out is an administrator's, and the words say so.
    expect(receiptRefusalKey({ code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'till_updating', waits: true })).toBe('cashRegister.receipt.notSentTillWaits')
    expect(receiptRefusalKey({ code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'till_updating', waits: false })).toBe('cashRegister.receipt.notSentYet')
    // #1617: a sale with a УНП stays, and hears what went before it.
    expect(receiptRefusalKey({ code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'device_busy', zOwed: { code: 'z_owed' } })).toBe('cashRegister.receipt.notSentZOwed')
    expect(receiptRefusalKey({ code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'session_closing' })).toBe('cashRegister.receipt.notSentClosing')
    // #1566: a storno, a payment, an issue: nothing is known of it but that the same press is safe.
    expect(receiptRefusalKey({ code: 'idempotency_in_progress' })).toBe('cashRegister.receipt.stillAtWork')
  })
})
