import type { Locator } from '@playwright/test'

/**
 * What a badge's text is drawn in, what it is drawn on, as the eye gets the two, and the WCAG contrast between them
 * (owner, 2026-12-10: "make the Stock badge text darker, e.g. dark green, dark red, so there is more contrast between
 * the text and its background").
 *
 * A tonal chip tints its box with its own text colour (`.v-chip__underlay`: `currentColor` at the theme's activated
 * opacity, 12 %) over whatever it stands on: the first background met going out from the chip, the chip's own
 * included. Each layer is laid over the one under it, as the browser paints them.
 */
export interface Ink {
  /** The text's colour, `rgb(r, g, b)`. */
  text: string
  /** The colour under the text, every layer composed, `rgb(r, g, b)`. */
  background: string
  /** WCAG 2 contrast ratio, two decimals. Body text asks for 4.5. */
  contrast: number
  /** The text's hue, by its strongest channel: a stock badge is green or red. */
  hue: 'green' | 'red' | 'other'
}

export async function badgeInk(badge: Locator): Promise<Ink> {
  return badge.evaluate((el: HTMLElement) => {
    type Rgba = { r: number; g: number; b: number; a: number }
    const parse = (s: string): Rgba => {
      const n = (s.match(/[\d.]+/g) || []).map(Number)
      return { r: n[0] ?? 0, g: n[1] ?? 0, b: n[2] ?? 0, a: n.length > 3 ? n[3] : 1 }
    }
    const over = (top: Rgba, under: Rgba): Rgba => ({
      r: top.r * top.a + under.r * (1 - top.a),
      g: top.g * top.a + under.g * (1 - top.a),
      b: top.b * top.a + under.b * (1 - top.a),
      a: 1,
    })
    // The backgrounds from the first opaque one out to the chip, outermost first.
    const layers: Rgba[] = []
    for (let e: HTMLElement | null = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor)
      if (c.a > 0) layers.unshift(c)
      if (c.a >= 1) break
    }
    let ground = layers.reduce((under, top) => over(top, under), { r: 255, g: 255, b: 255, a: 1 } as Rgba)
    const underlay = el.querySelector(':scope > .v-chip__underlay') as HTMLElement | null
    if (underlay) {
      const cs = getComputedStyle(underlay)
      const tint = parse(cs.backgroundColor)
      ground = over({ ...tint, a: tint.a * Number(cs.opacity) }, ground)
    }
    const text = parse(getComputedStyle(el).color)
    const luminance = (c: Rgba) => {
      const linear = (v: number) => {
        const s = v / 255
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b)
    }
    const [light, dark] = [luminance(text), luminance(ground)].sort((a, b) => b - a)
    const css = (c: Rgba) => `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`
    const hue = text.g > text.r * 1.5 ? 'green' : text.r > text.g * 1.5 ? 'red' : 'other'
    return {
      text: css(text),
      background: css(ground),
      contrast: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100,
      hue,
    }
  })
}
