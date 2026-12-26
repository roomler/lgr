import { OWNER_GRANTED, type CapabilityId } from './catalogue'

/**
 * FR-27.2 — what a session may do: everything (an Administrator), or a set of capabilities.
 *
 * Nothing in the model means "unrestricted" by being absent: `all` is said out loud, and an empty set is no access.
 *
 * FR-13.26 P2 (owner, 2026-12-13): `all` is every capability EXCEPT the owner-granted ones (`OWNER_GRANTED`). An
 * Administrator role the org's owner gave one to carries it in `caps` beside `all: true`; on an `all` grant, `caps`
 * holds nothing else.
 */
export type Grant =
  | { readonly all: true; readonly caps?: ReadonlySet<CapabilityId> }
  | { readonly all?: false; readonly caps: ReadonlySet<CapabilityId> }

export const ALL: Grant = Object.freeze({ all: true as const })
export const NOTHING: Grant = Object.freeze({ caps: new Set<CapabilityId>() })

/** What an `all` grant holds of one capability: every one, but an owner-granted one only when given explicitly. */
function allHolds(grant: { readonly caps?: ReadonlySet<CapabilityId> }, cap: CapabilityId): boolean {
  return !OWNER_GRANTED.has(cap) || !!grant.caps?.has(cap)
}

/** Whether the grant holds the capability, or any one of a list. An empty list is never held (but by `all`). */
export function can(grant: Grant | null | undefined, cap: CapabilityId | readonly CapabilityId[]): boolean {
  if (!grant) return false
  // `all` answers anything else (no capability named, an empty list) as it always did: yes.
  if (grant.all) return typeof cap === 'string' ? allHolds(grant, cap) : !Array.isArray(cap) || !cap.length || cap.some(c => allHolds(grant, c))
  if (typeof cap === 'string') return grant.caps.has(cap)
  return cap.some(c => grant.caps.has(c))
}

/** The owner-granted capabilities a grant holds explicitly (FR-13.26 P2), sorted: what `/auth/me` and the editor send. */
export function ownerGrantedOf(grant: Grant | null | undefined): CapabilityId[] {
  return [...(grant?.caps ?? [])].filter(c => OWNER_GRANTED.has(c)).sort()
}
