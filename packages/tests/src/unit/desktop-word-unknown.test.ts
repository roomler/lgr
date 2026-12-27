import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Elysia, t } from 'elysia'
import { spaErrorHandler } from '../../../api/src/spa-fallback'

/**
 * #1671: the shell drops a word of its turn that its server refuses as unknown: a server that went back to a version
 * from before that word. It knows such a refusal by the answer's words alone (`enroll.rs#report_refusal`).
 * ⚠ They are what servers in the shops answer already: a change here leaves the shell saying that word without end.
 */
const NAMES_THE_STEP = 'Invalid field "turn.step":'

/** `turnWordBody` as 0.1.17 has it, before `back_not_made`. */
const hub = new Elysia().onError(spaErrorHandler({}) as any).put('/self', () => ({ ok: true }), {
  body: t.Object({
    appVersion: t.String({ maxLength: 40 }),
    turn: t.Optional(t.Object({
      step: t.Union([t.Literal('installing'), t.Literal('started'), t.Literal('verdict'), t.Literal('give_back')]),
      turn: t.String({ minLength: 1, maxLength: 64 }),
      reason: t.Optional(t.String({ maxLength: 64 })),
    })),
  }),
})

async function report(turn: Record<string, unknown>) {
  const res = await hub.handle(new Request('http://localhost/self', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appVersion: '0.1.19', turn }),
  }))
  return { status: res.status, message: String((await res.json() as any).message ?? '') }
}

describe('a word of the turn the server does not know', () => {
  it('is refused with 422 and by the name of its step', async () => {
    const answer = await report({ step: 'back_not_made', turn: 'T1', reason: 'called_off' })
    expect(answer.status).toBe(422)
    expect(answer.message.startsWith(NAMES_THE_STEP)).toBe(true)
  })

  it('no other refusal reads so, and a word it knows is taken', async () => {
    for (const turn of [{ step: 'give_back', turn: '' }, { step: 'give_back', turn: 'T1', reason: 'x'.repeat(65) }]) {
      const answer = await report(turn)
      expect(answer.status).toBe(422)
      expect(answer.message).not.toContain('turn.step')
    }
    expect((await report({ step: 'give_back', turn: 'T1' })).status).toBe(200)
  })

  it('the shell looks for those very words', () => {
    const rust = readFileSync(join(import.meta.dir, '../../../desktop/src-tauri/src/enroll.rs'), 'utf8')
    expect(rust).toContain(`status == 422 && m.starts_with("${NAMES_THE_STEP.replaceAll('"', '\\"')}")`)
  })
})
