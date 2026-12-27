import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * FR-14.17 — the page `lgr-web` shows when the cloud does not answer.
 *
 * ⚠ It must render with the machine's network OFF. Fetching anything to display "the server is
 * unreachable" is the joke that writes itself (C10's trap), and the failure mode is invisible
 * in development, where every CDN is reachable and the page looks fine.
 */

const PAGE = join(
  import.meta.dirname, '..', '..', '..',
  'desktop-ui', 'public', 'unreachable.html',
)

const html = readFileSync(PAGE, 'utf8')

describe('the bundled unreachable page', () => {
  it('loads nothing from the network', () => {
    // Any absolute URL in a src/href/url() would be a remote dependency.
    const remote = html.match(/(?:src|href)\s*=\s*["']https?:\/\/[^"']+/gi) || []
    expect(remote).toEqual([])

    const cssRemote = html.match(/url\(\s*["']?https?:\/\//gi) || []
    expect(cssRemote).toEqual([])

    for (const forbidden of ['fonts.googleapis', 'cdn.', 'unpkg', 'jsdelivr', '@import']) {
      expect(html.toLowerCase()).not.toContain(forbidden)
    }
  })

  it('uses only system fonts', () => {
    // ⚠ A web font is the easiest thing to add and the hardest to notice missing: the page
    // still renders, in a fallback, on the one machine that matters.
    expect(html).toContain('system-ui')
    expect(html).not.toMatch(/@font-face/i)
  })

  it('says plainly that nothing works offline', () => {
    // The temptation is to imply work is being kept somewhere. There is no local data at all
    // since FR-14.34, and implying otherwise is how a shop keeps serving customers believing
    // the sales will sync later.
    expect(html).toContain('Nothing works offline')
  })

  it('offers both actions through the shell scheme, not through IPC', () => {
    // `lgr-web` is in no capability — that is what refuses the cloud app (FR-14.9) — so the
    // buttons must not reach for `invoke`.
    expect(html).toContain('lgr-shell://retry')
    expect(html).toContain('lgr-shell://diagnostics')
    expect(html).not.toContain('__TAURI')
    expect(html).not.toMatch(/\binvoke\s*\(/)
  })

  it('offers "Go back to X" only when the shell names a version, and asks nothing itself (FR-20.128, row 88)', () => {
    expect(html).toMatch(/<a class="btn" id="go-back" hidden href="lgr-shell:\/\/go-back">/)
    expect(html).toMatch(/var back = params\.get\('back'\);\s+if \(back\) \{/)
    expect(html).toContain('.btn[hidden] { display: none; }')
    expect(html).not.toContain('innerHTML')
  })

  /** The page's own script, on a document that holds what it touches; `ran(ms)` lets that much time pass. */
  function shown(query: string) {
    const nodes: Record<string, { textContent: string; hidden: boolean }> = {}
    const node = (key: string) => (nodes[key] ??= { textContent: '', hidden: new RegExp(`id="${key}"[^>]*\\shidden`).test(html) })
    const timers: Array<{ at: number; run: () => void }> = []
    const document = {
      documentElement: { lang: 'en' },
      getElementById: node,
      querySelector: (q: string) => node(q.match(/data-i18n="(\w+)"/)![1]),
    }
    const script = html.match(/<script>([\s\S]*)<\/script>/)![1]
    new Function('document', 'location', 'setInterval', 'setTimeout', script)(document, { search: query }, () => {}, (run: () => void, at: number) => timers.push({ at, run }))
    return { node, after: (ms: number) => timers.filter(x => x.at <= ms).forEach(x => x.run()) }
  }

  it('says after two minutes to restart the shop\'s server computer, before the paper book, and never for lgrai.app (#1701)', () => {
    expect(html.indexOf('id="restart"')).toBeGreaterThan(0)
    expect(html.indexOf('id="restart"')).toBeLessThan(html.indexOf('id="paper"'))
    for (const lang of ['en', 'bg', 'de', 'mk']) {
      const shop = shown(`?wait=1&lang=${lang}&kind=master&server=192.0.2.10`)
      shop.after(119_999)
      expect([shop.node('restart').hidden, shop.node('paper').hidden]).toEqual([true, true])
      shop.after(120_000)
      expect([shop.node('restart').hidden, shop.node('paper').hidden]).toEqual([false, false])
      const cloud = shown(`?wait=1&lang=${lang}`)
      cloud.after(3_600_000)
      expect(cloud.node('restart').hidden).toBe(true)
    }
  })

  it('carries every string in all four locales (FR-14.33)', () => {
    // The page cannot import the catalogue — it is a plain file outside the Vue app — so its
    // strings live inline and still have to exist in all four languages.
    //
    // ⚠ Parsed per locale block rather than counted across the file: `offline:` also occurs in
    // the English prose ("Nothing works offline: …"), and a substring count quietly turns a
    // real coverage check into an assertion about punctuation.
    const keys = ['title', 'body', 'offline', 'next', 'retry', 'diagnostics', 'goBack', 'masterTitle', 'paper', 'restart']

    for (const key of keys.filter(k => k !== 'goBack' && k !== 'masterTitle')) {
      // English is the markup itself, via the anchor the script replaces.
      expect(html).toContain(`data-i18n="${key}"`)
    }

    for (const locale of ['bg', 'de', 'mk']) {
      const start = html.indexOf(`${locale}: {`)
      expect({ locale, found: start >= 0 }).toEqual({ locale, found: true })
      // To the locale's own closing brace: a string may hold one (`{to}`).
      const block = html.slice(start).split(/\n    \}/)[0]
      const missing = keys.filter(k => !new RegExp(`\\b${k}:`).test(block))
      expect({ locale, missing }).toEqual({ locale, missing: [] })
    }
  })
})
