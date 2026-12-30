import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BackupFolderSilent, FOLDER_SILENT } from 'services/biz/backup/backup-folder'
import { requestName } from '../../../api/src/front/handlers-in-flight'

/**
 * FR-20.150: the supervisor knows a try of an update that a backup held by the API's name for that work, and the gate knows the
 * backup by the API's count. A name in one and not in the other makes a try at each look, or an hour's wait after a backup that ended.
 * What is counted: `integration/backups-in-work.flow.test.ts`.
 */
const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
const listed = read('packages/server/src/install.rs').split('pub const BACKUPS')[1]!.split('];')[0]!
const BACKUPS = [...listed.matchAll(/\("([a-z]+)", "([^"]+)"\)/g)].map(m => ({ what: m[1]!, name: m[2]! }))

describe('the backups that an update waits for (FR-20.150)', () => {
  it('the supervisor lists them by the names the API gives them', () => {
    const controller = read('packages/api/src/controllers/backup.controller.ts')
    expect(BACKUPS.map(b => b.what)).toEqual(['run', 'task', ...Array(4).fill('request'), 'control'])
    for (const { what, name } of BACKUPS) {
      if (what === 'run') expect(read('packages/api/src/scheduled-jobs.ts')).toMatch(new RegExp(`name: '${name}'`))
      if (what === 'task') expect(controller).toContain(`const CREATE_TASK = '${name}'`)
      if (what !== 'request') continue
      const path = name.split('/:id/backup')[1]!
      expect(controller).toMatch(new RegExp(`\\.post\\(\\s*'${path}'`))
      expect(requestName('POST', `http://x/api/org/65a000000000000000000001/backup${path}`)).toBe(name)
    }
  })

  it('the supervisor knows a folder that does not answer by the words the API says it with (#1883)', () => {
    expect(read('packages/server/src/install.rs')).toContain(`pub const FOLDER_SILENT: &str = "${FOLDER_SILENT}";`)
    expect(new BackupFolderSilent('/mnt/nas').message).toStartWith(`${FOLDER_SILENT}/mnt/nas`)
  })
})
