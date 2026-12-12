import { SUPTO_DECLARED, SUPTO_VERSION_RE } from 'config/supto'
import { TEST_KEYS_BUILD } from '../crypto/test-keys.js'

/**
 * FR-20.50: the SUPTO versions an update offer counts as declared.
 *
 * - **Every build but a test build**: this build's own list (`config/supto`), whatever the environment
 *   says. A declaration is a change of that file, and so a release.
 * - **A test build** (`config/src/build-kind.json`, FR-20 plan F.4.4) takes the list named in
 *   `LGR_TEST_SUPTO_DECLARED` instead, a comma-separated list, when it names any. The field lanes
 *   need it to see a master hold an undeclared version: nothing is declared in the committed list yet,
 *   so no build made from it holds anything.
 *
 * Throws on an entry that is no SUPTO version, so a lane that names a wrong one fails at start rather
 * than at its first offer.
 */
export const TEST_SUPTO_DECLARED_ENV = 'LGR_TEST_SUPTO_DECLARED'

export function declaredSuptoVersions(
  raw: string | undefined = process.env[TEST_SUPTO_DECLARED_ENV],
  testBuild: boolean = TEST_KEYS_BUILD,
): readonly string[] {
  if (!testBuild || !raw?.trim()) return SUPTO_DECLARED
  return raw.split(',').map(s => s.trim()).filter(Boolean).map((v, i) => {
    if (!SUPTO_VERSION_RE.test(v)) throw new Error(`test SUPTO version ${i + 1} is not a SUPTO version`)
    return v
  })
}
