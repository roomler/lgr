import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mayBeLong } from '../../../api/src/lib/long-request'

/**
 * #1765: a route that is allowed longer than Bun's 30 s is ended through an organisation's address too, by lgrai.app's
 * tunnel, which knows it by its path alone. So each one that calls `allowLongRequest` is in the list the tunnel reads.
 */
const API = join(import.meta.dir, '../../../api/src')
/** Answered on lgrai.app alone: no organisation's address leads there (#1766). */
const ONLY_ON_LGRAI = ['/fenced-exports/:exportId/left-out']

function longRoutes(): string[] {
  const found: string[] = []
  for (const file of new Bun.Glob('**/*.controller.ts').scanSync(API)) {
    const text = readFileSync(join(API, file), 'utf8')
    for (const call of text.matchAll(/allowLongRequest\(server, request\)/g)) {
      const before = text.slice(0, call.index)
      const prefix = [...before.matchAll(/prefix: '([^']+)'/g)].at(-1)?.[1] ?? ''
      const route = [...before.matchAll(/^ *\.(?:get|post|put|patch|delete)\(\s*'([^']+)'/gm)].at(-1)?.[1]
      found.push(`/api${prefix}${route}`)
    }
  }
  return found
}

describe('a route that may work for longer than 30 s', () => {
  it('is known to the tunnel, each of them', () => {
    const routes = longRoutes()
    expect(routes.length).toBeGreaterThanOrEqual(5)
    expect(routes.filter(r => !ONLY_ON_LGRAI.some(o => r.endsWith(o)) && !mayBeLong(r.replace(/:\w+/g, 'a1')))).toEqual([])
  })

  it('the last numbers, read as well as recorded: each open page waits its ten seconds at a drive that is slow and alive (#1891)', () => {
    expect(longRoutes().filter(r => r.endsWith('/numbering/last-numbers'))).toHaveLength(2)
  })

  it('and no other is', () => {
    for (const path of ['/api/org/a1/warehouse/product', '/api/org/a1/warehouse/product/a1', '/api/org/a1/warehouse/product/import/x', '/api/org/a1/files/upload', '/api/org/a1/backup', '/']) expect([path, mayBeLong(path)]).toEqual([path, false])
  })
})
