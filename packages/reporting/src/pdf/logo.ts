import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import logoFile from '../assets/logo.png' with { type: 'file' }
import { imagePixelSize } from './image-size.js'

/**
 * Letterhead logo for every printed document that carries one: the invoicing forms, the companion
 * documents, the stock movement and receipt sheets, the list and report exports.
 *
 * The bundled fallback is embedded as a data URI: Chromium renders the forms from a string
 * with no base URL, so a file path would not resolve, and the renderer has no reason to be
 * granted network access. Read once per process; `null` means the asset is missing and the
 * header simply prints without a logo.
 *
 * The file import makes a server bundle carry the asset (FR-20 plan step P0b-9). Run from
 * source it is the asset's absolute path. Bundled, it is a path relative to the bundle, which
 * `bun build` copies the asset next to, so it is resolved against this module and never
 * against the working directory.
 */
let bundledLogo: string | null | undefined

export function bundledLogoDataUri(): string | null {
  if (bundledLogo === undefined) {
    try {
      const bytes = readFileSync(isAbsolute(logoFile) ? logoFile : join(import.meta.dir, logoFile))
      bundledLogo = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
    } catch {
      bundledLogo = null
    }
  }
  return bundledLogo
}

/**
 * What a letterhead may be: one inline image of a kind the upload accepts (`org-logo.service`),
 * and nothing but base64 after the comma. The value is written into an attribute as it is, so
 * the pattern is also what keeps it inside that attribute.
 */
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/

/**
 * The tenant's own logo wins when it is an inline image; anything else — an empty field, a
 * storage key, a path, an address on the network — falls back to the bundled asset. The stored
 * field is free text an organization's admin can set, and a printed page fetches nothing
 * (`lockPage` in `base.pdf.ts`): an uploaded logo reaches here already inlined by
 * `getOrgLogoDataUri`.
 */
export function resolveLogo(logo: unknown): string | null {
  const own = String(logo ?? '').trim()
  return INLINE_IMAGE.test(own) ? own : bundledLogoDataUri()
}

/** `<img>` for the resolved logo, or an empty string when there is none. */
export function logoImgTag(logo: unknown): string {
  const src = resolveLogo(logo)
  return src ? imgTag(src) : ''
}

function imgTag(src: string): string {
  return `<img class="org-logo" src="${src}" alt="" />`
}

/**
 * The box a letterhead prints in, in mm. A logo is scaled down to fit it with its proportions
 * kept, and never up: a logo smaller than the box prints at its own size (its pixels at 96 dpi),
 * since blowing a small image up only prints it blurred.
 *
 * 67.5 x 25.5 mm: one and a half times the 45 x 17 mm it was until 2026-12-06. That day it was first
 * doubled (90 x 34 mm), then set to 75% of that, each way. Scaling the box the same way in both
 * directions scales a logo the same way, since it fills the box in its tighter direction. The bundled
 * logo (480 x 197 px, bounded by the height) prints at 62.1 x 25.5 mm (41.4 x 17 mm before), and the
 * REGAL shops' logo (1374 x 854 px) at 41.0 x 25.5 mm. `unit/pdf-logo-size.test.ts` measures it on every
 * form as Chrome prints it.
 *
 * ⚠ The letterhead box, the upload resize target and the upload byte cap move together.
 * `LOGO_MAX_WIDTH` x `LOGO_MAX_HEIGHT` (`ui-shared/src/composables/useImageResize.ts`) covers this
 * box at 300 dpi or more, and `MAX_LOGO_BYTES` (`services/src/biz/org-logo.service.ts`) stays above
 * the largest PNG that resize can produce (`unit/org-logo.test.ts` holds the three together).
 */
export const LOGO_BOX_MM = { width: 67.5, height: 25.5 } as const

/** A CSS inch is 96 px. */
const MM_PER_PX = 25.4 / 96

/**
 * How wide the letterhead prints, in mm: the logo scaled into `LOGO_BOX_MM` with its proportions kept and never up,
 * as `LOGO_CSS` has Chrome do it. A logo whose header cannot be read counts as the box's full width, which can only
 * make the title's column narrower than it needed to be (`logoTitleRow`).
 */
export function logoPrintWidthMm(src: string): number {
  const size = imagePixelSize(src)
  if (!size) return LOGO_BOX_MM.width
  const width = size.width * MM_PER_PX
  const height = size.height * MM_PER_PX
  return width * Math.min(1, LOGO_BOX_MM.width / width, LOGO_BOX_MM.height / height)
}

export interface LogoTitleRowParts {
  /** The stored logo: resolved as `logoImgTag` resolves it. */
  logo: unknown
  /** The title, and whatever prints under it (the copy mark, the org's name). */
  title: string
  /** The number/date block at the right. */
  meta: string
}

/**
 * The title's line with the letterhead at its left (owner, 2026-12-09): the logo at the left edge, the title centred
 * on the page, the number/date block at the right edge, all three from the top of the line. Until then the logo had a
 * line of its own above the title. `null` when there is no logo: the form then prints its title line as it always has.
 *
 * How the line shares its width is `LOGO_CSS`'s.
 */
export function logoTitleRow(parts: LogoTitleRowParts): string | null {
  const src = resolveLogo(parts.logo)
  if (!src) return null
  return `<div class="title-row" style="--logo-w:${logoPrintWidthMm(src).toFixed(2)}mm">`
    + `<div class="title-row-logo">${imgTag(src)}</div>`
    + `<div class="title-row-title">${parts.title}</div>`
    + `<div class="title-row-meta">${parts.meta}</div>`
    + '</div>'
}

/** The room between the logo, the title and the number block, each side of the title. */
const TITLE_ROW_GAP_MM = 3

/**
 * Shared letterhead styling: the logo at the left of the title's line (`logoTitleRow`). Each form sets the line's
 * bottom margin, as it set its title line's.
 *
 * Three columns. The two outer ones are equal unless the number block needs more than its half, so the title is
 * centred on the page, not in the room the logo and the block leave. The title's column is at most the page less the
 * logo's width (or 27%, the side cells' width without a logo, if that is more) and a gap on each side, so it never
 * takes the logo's room: a longer title wraps between its words.
 *
 * ⚠ Nothing on this line may be wider than the page: Chrome prints a page whose content is wider than the page shrunk,
 * ALL of it. That is why the block's values wrap here (an invoice's reference to its till sale is wider than half the
 * page, with its label), and why the logo, not the line, gives way when the line cannot hold all three: its column is
 * never narrower than the logo or 27%, whichever is less, and a logo in a narrower column prints smaller (its
 * percentage max-width). It comes to that only beside a title word or a block much wider than usual (a German compound,
 * a Macedonian till invoice) and a logo wider than 27%. Beside a block wider than its half the title moves off the
 * centre, towards the logo.
 *
 * NB this is a template literal: no backticks in these comments.
 */
export const LOGO_CSS = `
  img.org-logo { max-height: ${LOGO_BOX_MM.height}mm; max-width: min(${LOGO_BOX_MM.width}mm, 100%);
    margin: 0 auto 0 0; display: block; }
  div.title-row { display: grid; align-items: start; column-gap: ${TITLE_ROW_GAP_MM}mm;
    grid-template-columns:
      minmax(min(var(--logo-w, ${LOGO_BOX_MM.width}mm), 27%), 1fr)
      fit-content(calc(100% - 2 * (max(var(--logo-w, ${LOGO_BOX_MM.width}mm), 27%) + ${TITLE_ROW_GAP_MM}mm)))
      1fr; }
  div.title-row-logo { grid-row: 1; grid-column: 1; }
  div.title-row-title { grid-row: 1; grid-column: 2; text-align: center; }
  div.title-row-meta { grid-row: 1; grid-column: 3; }
  /* A value too long for the line wraps between its words, its label at the top of it. */
  div.title-row table.meta td { vertical-align: top; }
  div.title-row table.meta td.v { white-space: normal; }
`
