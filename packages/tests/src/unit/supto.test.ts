import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SUPTO_DECLARED, SUPTO_VERSION, SUPTO_VERSION_RE, suptoOffer, suptoWaits } from 'config/supto'
import { declaredSuptoVersions } from 'services/biz/node/supto-declared'

/**
 * FR-20.50 (plan step P3-8c): a SUPTO version travels only once declared. The same rule as the
 * supervisor's `supto::waits` (packages/server/src/supto.rs), case for case; and the data file in the
 * shape the deploy reads with jq on the build host (`.version`, `.declared`).
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..')

describe('the declared list an update offer is judged against (FR-20.50)', () => {
  it('is this build\'s own list in every build but a test build, whatever the environment names', () => {
    expect(declaredSuptoVersions('7, 8', false)).toBe(SUPTO_DECLARED)
    expect(declaredSuptoVersions(undefined, false)).toBe(SUPTO_DECLARED)
    expect(declaredSuptoVersions('not a version!', false)).toBe(SUPTO_DECLARED)
  })

  it('a test build takes the list its environment names, and keeps its own when that names none', () => {
    expect(declaredSuptoVersions('7', true)).toEqual(['7'])
    expect(declaredSuptoVersions(' 7 , 8.1,, ', true)).toEqual(['7', '8.1'])
    expect(declaredSuptoVersions(undefined, true)).toBe(SUPTO_DECLARED)
    expect(declaredSuptoVersions('  ', true)).toBe(SUPTO_DECLARED)
  })

  it('a test build refuses an entry that is no SUPTO version, naming its place and not its text', () => {
    expect(() => declaredSuptoVersions('7, ../8', true)).toThrow('test SUPTO version 2 is not a SUPTO version')
  })

  it('an offer of a test build that declares the running version holds any other', () => {
    const declared = declaredSuptoVersions('7', true)
    expect(suptoWaits(suptoOffer('8', declared), '7')).toBe('8')
    expect(suptoWaits(suptoOffer('7', declared), '7')).toBeNull()
  })
})

describe('a SUPTO version travels only once declared (FR-20.50)', () => {
  it('nothing waits while nothing is declared: LGR is not on НАП\'s list yet', () => {
    expect(suptoOffer('2', [])).toEqual({ version: '2', declared: false, enforced: false })
    expect(suptoWaits(suptoOffer('2', []), '1')).toBeNull()
  })

  it('once something is: a declared version travels, and so does a build within the running one', () => {
    expect(suptoWaits(suptoOffer('2', ['1', '2']), '1')).toBeNull()
    expect(suptoWaits(suptoOffer('1', ['0']), '1')).toBeNull()
  })

  it('an undeclared new version waits, by its version; one that names none, or none that is one, cannot be shown declared', () => {
    expect(suptoWaits(suptoOffer('2', ['1']), '1')).toBe('2')
    expect(suptoWaits(suptoOffer('2', ['1']), null)).toBe('2')
    expect(suptoWaits(suptoOffer(null, ['1']), '1')).toBe('unknown')
    expect(suptoOffer('../2', ['1'])).toEqual({ version: null, declared: false, enforced: true })
    expect(suptoOffer(' 2\n', ['2'])).toEqual({ version: '2', declared: true, enforced: true })
  })

  it('FR-23 changed the database structure four times (R1: a `payment_receipt`; R2: a `payment_storno` in 18.2, 18.4 and 18.5, and `register.refundClaims`; R3: `stornoState: partial`, `register.stornoClaims`, `register.storno.partial`; its follow-ups: `stornoClaims[].cents`, `lines[].cashSaleLineId` naming a line by its place), and each is a new version; #473 made a sixth, `deviceFloat` on a session and service cash on the device; a seventh when a receipt named its articles, `register.printsArticles`; an eighth when a receipt could be printed by hand (#1583), `register.settled.byHand`; a ninth when LGR\'s own could come out after it (#1608), `register.settled.alsoPrinted`, or may have, `mayHavePrinted`; a tenth when a receipt could come out of a document that stands with another number, or as not printed (#1617), `register.fiscal.alsoPrinted`; an eleventh when a person could answer for it, `register.fiscal.alsoPrinted.said`, and for LGR\'s own beside one by hand, `register.settled.alsoPrinted.said`; a twelfth when a number said to be reversed was kept once one more came out (#1632), `register.reversedReceipts`, and one the device itself gave, `register.provedReceipts`; a thirteenth when a receipt kept the number of its device\'s fiscal memory (#1650), `register.fiscal.memoryNumber`', () => {
    // By hand, in the commit that makes such a change (the file's own rule). Declaring it is the owner's act.
    expect(SUPTO_VERSION).toBe('13')
    expect(SUPTO_DECLARED).toEqual([])
  })

  it('the data file: a version, the declared ones, in the shape the deploy gate reads with jq', () => {
    const file = JSON.parse(readFileSync(join(ROOT, 'packages', 'config', 'src', 'supto.json'), 'utf8'))
    expect(typeof file.about).toBe('string')
    expect(SUPTO_VERSION_RE.test(file.version)).toBe(true)
    expect(Array.isArray(file.declared) && file.declared.every((v: unknown) => typeof v === 'string' && SUPTO_VERSION_RE.test(v))).toBe(true)
    expect([SUPTO_VERSION, SUPTO_DECLARED]).toEqual([file.version, file.declared])
    // The deploy script reads exactly these.
    const deploy = readFileSync(join(ROOT, 'scripts', 'deploy-prod.sh'), 'utf8')
    for (const filter of [`jq -er '.version'`, `'.declared | length > 0'`, `'any(.declared[]; . == $v)'`, 'packages/config/src/supto.json']) expect(deploy).toContain(filter)
    expect(deploy).toMatch(/if \[\[ \$DO_BUILD == 1 && \$DO_APP == 1 \]\]; then supto_gate; fi/)
  })

  it('the release workflow publishes it beside the bundles, and the home carries it', () => {
    const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'server-release.yml'), 'utf8')
    expect(workflow).toContain(`> "release/lgr-server-$v.supto"`)
    const assemble = readFileSync(join(ROOT, 'scripts', 'assemble-server-home.ts'), 'utf8')
    expect(assemble).toMatch(/supto: JSON\.parse\(readFileSync\(join\(ROOT, 'packages', 'config', 'src', 'supto\.json'\)/)
  })
})
