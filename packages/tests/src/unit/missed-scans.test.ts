import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { COUNTS_MS, GOING_KEY, MISSED_KEY, createMissedScans, isScanKey } from '../../../web/src/modules/invoicing/pos/missed-scans'

/**
 * FR-20.129 (#1293): what is scanned while the sale page loads the build served is in no cart, and the cashier is told. Two pages
 * notice it: the one that goes (`pos/missed-scans.ts`) and the one that comes, from its first line (`web/index.html`), whose script
 * runs here as it stands in the file. The browser half is `e2e/tests/till-takes-build.spec.ts`.
 */
const HTML = readFileSync(join(import.meta.dirname, '..', '..', '..', 'web', 'index.html'), 'utf8')
const SCRIPT = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!).find(s => s.includes('lgrMissedScan'))!

type Listener = (e: any) => void
const key = (k: string, more: object = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, target: { tagName: 'BODY' }, ...more })

/** One tab: its storage and clock outlive its pages. */
function tab() {
  const kept = new Map<string, string>()
  const world = { now: 1_000_000_000 }
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { kept.set(k, v) },
    removeItem: (k: string) => { kept.delete(k) },
  }
  const page = () => {
    const on = new Set<Listener>()
    const scans = createMissedScans({ storage, wall: () => world.now, listen: f => on.add(f), unlisten: f => on.delete(f) })
    return { scans, press: (e: any) => on.forEach(f => f(e)), listening: () => on.size }
  }
  /** A page that comes, its `index.html` run. */
  const comes = () => {
    const p = page()
    const early = new Set<Listener>()
    const window: any = { addEventListener: (name: string, f: Listener, capture: boolean) => { if (name === 'keydown' && capture) early.add(f) } }
    new Function('window', 'sessionStorage', 'Date', SCRIPT)(window, storage, { now: () => world.now })
    return { ...p, press: (e: any) => early.forEach(f => f(e)), listening: () => early.size }
  }
  return { kept, world, page, comes }
}

describe('what is scanned while the sale page loads by itself', () => {
  it('is noticed by the page that goes, and said by the page that comes, once', () => {
    const t = tab()
    const old = t.page()
    old.press(key('4'))
    expect(t.kept.size).toBe(0) // before the load it is typed into the search
    old.scans.begin(false)
    old.press(key('4'))
    t.world.now += 3_000
    const next = t.comes()
    expect(next.scans.end()).toEqual({ loaded: true, missed: true })
    expect(next.scans.end()).toEqual({ loaded: false, missed: false })
  })

  it('is noticed by the page that comes, from its first line until it takes scans', () => {
    const t = tab()
    t.page().scans.begin(false)
    const next = t.comes()
    expect(next.listening()).toBe(1)
    next.press(key('Enter'))
    expect(next.scans.end()).toEqual({ loaded: true, missed: true })
  })

  it('is nothing when nothing was scanned, and a load a person pressed is not watched', () => {
    const t = tab()
    t.page().scans.begin(false)
    expect(t.comes().scans.end()).toEqual({ loaded: true, missed: false })
    const pressed = t.comes()
    expect(pressed.listening()).toBe(0)
    expect(pressed.scans.end()).toEqual({ loaded: false, missed: false })
  })

  it('is said by the same page when the load is called off, and it listens no more', () => {
    const t = tab()
    const p = t.page()
    p.scans.begin(false)
    p.press(key('Enter'))
    expect(p.scans.end()).toEqual({ loaded: true, missed: true })
    expect(p.listening()).toBe(0)
  })

  it('is still said after another load when nobody has read it', () => {
    const t = tab()
    t.page().scans.begin(true)
    expect(t.comes().scans.end().missed).toBe(true)
  })

  it('counts an article whose answer came as the page goes', () => {
    const t = tab()
    const p = t.page()
    p.scans.begin(false)
    p.scans.note()
    expect(t.comes().scans.end().missed).toBe(true)
  })

  it('of another load, long ago, is not said', () => {
    const t = tab()
    const p = t.page()
    p.scans.begin(false)
    p.press(key('1'))
    t.world.now += COUNTS_MS
    const next = t.comes()
    expect(next.listening()).toBe(0)
    expect(next.scans.end()).toEqual({ loaded: false, missed: false })
  })

  it('both pages take the same keys for a scan, and the one that comes passes over a sign-in', () => {
    const cases: Array<[object, boolean]> = [
      [key('0'), true], [key('я'), true], [key('Enter'), true],
      [key('Shift'), false], [key('F5'), false], [key('ArrowDown'), false],
      [key('r', { ctrlKey: true }), false], [key('a', { altKey: true }), false], [key('c', { metaKey: true }), false],
    ]
    for (const [e, scan] of cases) {
      const t = tab()
      t.page().scans.begin(false)
      const next = t.comes()
      next.press(e)
      expect({ e, script: t.kept.has(MISSED_KEY), app: isScanKey(e as any) }).toEqual({ e, script: scan, app: scan })
    }
    const t = tab()
    t.page().scans.begin(false)
    t.comes().press(key('p', { target: { tagName: 'INPUT' } }))
    expect(t.kept.has(MISSED_KEY)).toBe(false)
    expect(SCRIPT).toContain(`'${GOING_KEY}'`)
  })
})
