/**
 * A warehouse's colour (owner, 2026-12-13): the org menu names a shop by its default warehouse, in that warehouse's
 * colour, so two orgs of the same company (the same name) are told apart at a glance.
 *
 * A fixed palette of Material colour names, each a Vuetify colour (`<v-chip :color>`, `text-<name>`) that reads in
 * the light and the dark theme. Stored as the key, never a hex: the theme decides the shade. Empty or absent: none.
 *
 * Import-pure: the SPA bundles it, and the model and the routes take their lists from here.
 */
export const WAREHOUSE_COLORS = ['purple', 'blue', 'green', 'orange', 'red', 'teal', 'pink', 'brown', 'indigo', 'grey'] as const

export type WarehouseColor = (typeof WAREHOUSE_COLORS)[number]

export function isWarehouseColor(value: unknown): value is WarehouseColor {
  return typeof value === 'string' && (WAREHOUSE_COLORS as readonly string[]).includes(value)
}

/**
 * The Vuetify shade a badge of each colour is filled with, white text on it: dark enough that the text reads at WCAG
 * AA in either theme (orange only at AA large: no Material orange is darker), the badge being its own background.
 */
const FILL: Readonly<Record<WarehouseColor, string>> = {
  purple: 'purple-darken-1',
  blue: 'blue-darken-2',
  green: 'green-darken-3',
  orange: 'orange-darken-4',
  red: 'red-darken-2',
  teal: 'teal-darken-2',
  pink: 'pink-darken-2',
  brown: 'brown',
  indigo: 'indigo',
  grey: 'grey-darken-2',
}

/** The badge's fill (`<v-chip :color variant="flat">`); undefined for no colour or an unknown one. */
export function warehouseFill(color: unknown): string | undefined {
  return isWarehouseColor(color) ? FILL[color] : undefined
}

/**
 * The colour as text on the page's own background (a tinted initials square): the fill on the light theme, a light
 * shade on the dark one, where the fill would not read.
 */
export function warehouseInk(color: unknown, dark: boolean): string | undefined {
  if (!isWarehouseColor(color)) return undefined
  return dark ? `${color}-lighten-2` : FILL[color]
}

/**
 * The warehouse an org is known by in the org menu: its default warehouse that is active and keeps stock here (not
 * external); of several, the oldest. Absent: the org has none, and the menu shows no badge.
 */
export interface OrgWarehouse {
  name: string
  color?: WarehouseColor
}
