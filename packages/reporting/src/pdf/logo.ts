import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import logoFile from '../assets/logo.png' with { type: 'file' }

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
  return src ? `<img class="org-logo" src="${src}" alt="" />` : ''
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

/** Shared letterhead styling: its own line at the top of the form, logo at the left. */
export const LOGO_CSS = `
  .logo-bar { margin: 0 0 16px 0; }
  img.org-logo { max-height: ${LOGO_BOX_MM.height}mm; max-width: ${LOGO_BOX_MM.width}mm;
    margin: 0 auto 0 0; display: block; }
`
