import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { OLDEST_SUPPORTED_SERVER } from '../../../config/src/supported-versions'
import { refusal, serverBefore } from '../../../../scripts/check-supported-server'

/** FR-20.129 (#1293): the oldest supported server is the release before the newest, and a release cannot be built while it says another. */
const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const PUBLISHED = ['server-v0.1.17', 'desktop-v0.1.18', 'web-2026-12-20', 'server-v0.1.14', 'server-v0.1.9', '']

describe('the oldest supported server', () => {
  it('is the release before the one being built, by number and not by the alphabet', () => {
    expect(serverBefore('0.1.18', PUBLISHED)).toBe('0.1.17')
    expect(serverBefore('0.1.17', PUBLISHED)).toBe('0.1.14') // built again: its own tag is not the one before it
    expect(serverBefore('0.1.14', PUBLISHED)).toBe('0.1.9')
    expect(serverBefore('0.1.10', ['server-v0.1.9', 'server-v0.1.8'])).toBe('0.1.9')
    expect(serverBefore('1.0.0', ['server-v0.2.0', 'server-v0.10.0'])).toBe('0.10.0')
  })

  it('lets a release through that names it, and stops one that names another, saying what to do', () => {
    expect(refusal('0.1.18', PUBLISHED, '0.1.17')).toBeNull()
    const after = refusal('0.1.19', [...PUBLISHED, 'server-v0.1.18'], '0.1.17')
    expect(after).toContain('Set OLDEST_SUPPORTED_SERVER to 0.1.18')
    expect(refusal('0.1.18', PUBLISHED, '0.1.14')).toContain('Set OLDEST_SUPPORTED_SERVER to 0.1.17')
  })

  it('stops a release when no release could be read', () => {
    expect(refusal('0.1.18', [''], '0.1.17')).toContain('cannot be checked')
    expect(() => refusal('', PUBLISHED)).toThrow('is not N.N.N')
  })

  it('is a version no newer than the server this source builds', () => {
    const cargo = /^version = "(\d+\.\d+\.\d+)"/m.exec(readFileSync(join(ROOT, 'packages', 'server', 'Cargo.toml'), 'utf8'))![1]!
    expect(OLDEST_SUPPORTED_SERVER).toMatch(/^\d+\.\d+\.\d+$/)
    expect([cargo, serverBefore(cargo, [`server-v${OLDEST_SUPPORTED_SERVER}`])]).toContain(OLDEST_SUPPORTED_SERVER)
  })

  it('is asked by every signed build of a release, before anything is built', () => {
    const flow = readFileSync(join(ROOT, '.github', 'workflows', 'server-release.yml'), 'utf8').replace(/\r\n/g, '\n')
    const job = flow.slice(flow.indexOf('\n  package:\n'), flow.indexOf('\n  windows:\n'))
    const step = job.slice(job.indexOf('- name: The oldest supported server'), job.indexOf('- run: bun run build\n'))
    expect(step).toContain("if: steps.v.outputs.sign == 'true'")
    expect(step).toContain('set -euo pipefail')
    expect(step).toContain('| bun scripts/check-supported-server.ts "$VERSION"')
  })
})
