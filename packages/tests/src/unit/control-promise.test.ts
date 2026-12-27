import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'

/**
 * FR-20.54, #1681: at the Control level no business data leaves the building, with one exception. A server that lgrai.app's
 * copy replaced sends lgrai.app all it holds of the organisation when it comes back (FR-20.84). The promise is made nowhere
 * without that exception, and the person who promotes the copy reads it before deciding.
 */
const ROOT = join(import.meta.dir, '../../../..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

/** The promise, across the line breaks and comment marks of code and prose. */
const GAP = String.raw`[\s/*>-]+`
const PROMISE = new RegExp([
  ['no', 'business', 'data', '(?:leaves|anywhere|is|goes)'].join(GAP),
  ['sends', 'no', 'business', 'data'].join(GAP),
  ['Търговски', 'данни', 'не', 'напускат'].join(GAP),
].join('|'), 'gi')
/** The exception, said within these characters after it. */
const NEAR = 420
const EXCEPTION = /replaced|заменен/i

function promises(text: string): Array<{ at: number; excepted: boolean }> {
  return [...text.matchAll(PROMISE)].map(m => ({ at: text.slice(0, m.index).split('\n').length, excepted: EXCEPTION.test(text.slice(m.index, m.index + NEAR)) }))
}

const WHERE = [
  'packages/*/src/**/*.{ts,vue,rs,html,json}', 'packages/server/packaging/**/*', 'docs/guides/**/*.md', 'docs/architecture/**/*.md', '.claude/rules/**/*.md', 'README.md',
]

describe('what Control promises (FR-20.54, #1681)', () => {
  it('is said nowhere without its one exception', () => {
    const files = new Set(WHERE.flatMap(g => [...new Glob(g).scanSync({ cwd: ROOT, dot: true })]).map(f => f.replaceAll('\\', '/')).filter(f => !f.includes('node_modules/') && !f.startsWith('packages/tests/')))
    const said = [...files].flatMap(f => promises(read(f)).map(p => ({ f, ...p })))
    expect(said.filter(p => !p.excepted).map(p => `${p.f}:${p.at}`)).toEqual([])
    // Where a person chooses the level: the setup page in its two languages, and the command's help.
    const count = (f: string) => said.filter(p => p.f === f).length
    expect([count('packages/server/src/setup_page.html'), count('packages/server/src/main.rs')]).toEqual([2, 1])
  })

  it('a promise without it is found, on one line or over two of a comment', () => {
    expect(promises('No business data leaves the building.')).toEqual([{ at: 1, excepted: false }])
    expect(promises('a\n * a master at Control sends no\n * business data anywhere.')).toEqual([{ at: 2, excepted: false }])
    expect(promises('No business data leaves the building, except when it is replaced')).toEqual([{ at: 1, excepted: true }])
  })

  it('the promotion says it at Control, in the four languages', () => {
    const page = read('packages/web/src/modules/portal/views/settings/ServersView.vue')
    const dialog = page.slice(page.indexOf('<v-dialog v-model="promoteOpen"'), page.indexOf('data-test="start-promote"'))
    expect(dialog).toMatch(/<v-alert v-if="moveTarget\?\.linkLevel !== 'full'"[^>]*data-test="promote-sends-all"[^>]*>\{\{ \$t\('servers\.promote\.sendsAll'\) \}\}/)
    const words = ['en', 'bg', 'de', 'mk'].map(l => JSON.parse(read(`packages/ui-shared/src/locales/${l}.json`)).servers.promote.sendsAll as string)
    expect(new Set(words).size).toBe(4)
    for (const w of words) expect(w).toContain('Control')
  })
})
