/** What a master's supervisor tells its API in the environment (`packages/server/src/config.rs#api_spec`), read. */

/**
 * FR-20.16: the supervisor's per-boot front secret. Unset means no supervisor stands in front of
 * this API (global, a developer's machine, the tests), and the front checks are off.
 */
export function readFrontSecret(raw: string | undefined): string | undefined {
  const secret = (raw ?? '').trim()
  if (!secret) return undefined
  // The supervisor makes 43 characters. Anything short was typed by a person, and is guessable.
  if (secret.length < 32) throw new Error('LGR_FRONT_SECRET must be at least 32 characters.')
  return secret
}

/** FR-20.127: the names a supervisor draws for the processes of its API, by commas, 32 hexadecimal digits each. Anything else is none. */
export function instanceNames(raw: string | null | undefined): string[] {
  return (raw || '').split(',').map(n => n.trim()).filter(n => /^[0-9a-f]{32}$/.test(n))
}
