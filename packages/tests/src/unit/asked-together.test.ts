import { describe, it, expect } from 'bun:test'
import { askedTogether, pricedLineText } from 'ui-shared/composables/asked-together'

// #1833: the lines of a document asked for their prices one request each.
describe('questions asked in one moment', () => {
  const asker = (sent: string[][], most = 100) => askedTogether<string, string>({
    key: q => q[0], most, send: async (qs) => { sent.push(qs); if (qs.includes('a!')) throw new Error('refused'); return qs.map(q => `${q}?`) },
  })

  it('go as one request for each key, each with its own answer; a later one goes by itself', async () => {
    const sent: string[][] = []
    const ask = asker(sent)
    expect(await Promise.all(['a1', 'b1', 'a2', 'a3'].map(ask))).toEqual(['a1?', 'b1?', 'a2?', 'a3?'])
    expect(sent).toEqual([['a1', 'a2', 'a3'], ['b1']])
    expect(await ask('a4')).toBe('a4?')
    expect(sent).toHaveLength(3)
  })

  it('go in pieces past the most one request takes', async () => {
    const sent: string[][] = []
    expect(await Promise.all(['a1', 'a2', 'a3', 'a4', 'a5'].map(asker(sent, 2)))).toHaveLength(5)
    expect(sent.map(s => s.length)).toEqual([2, 2, 1])
  })

  it('a refused request is every one of its questions\' refusal, and of no other', async () => {
    const said = await Promise.allSettled(['a!', 'a1', 'b1'].map(asker([])))
    expect(said.map(s => s.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
  })

  it('a line is asked for with others only as the route reads it', () => {
    const id = 'a'.repeat(24)
    expect([pricedLineText(id), pricedLineText(id, 0), pricedLineText(id, 2.5)]).toEqual([id, id, `${id}:2.5`])
    expect([pricedLineText(id, -1), pricedLineText(id, 1e-9), pricedLineText('x', 1)]).toEqual([null, null, null])
  })
})
