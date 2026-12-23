/**
 * B52: a marked migration step (`registry.ts#BESIDE`) that runs until a file is there. No released step is marked yet,
 * so `integration/standby-start.flow.test.ts` starts a real API with this preloaded (`bun --preload`), which adds one
 * to that process's registry. It writes nothing but its record.
 */
import { existsSync } from 'node:fs'
import { MIGRATIONS } from 'migrations/registry'

const until = process.env.LGR_TEST_STEP_ENDS_AT
if (!until) throw new Error('LGR_TEST_STEP_ENDS_AT names no file')

MIGRATIONS.push({
  id: '9999-marked-by-a-test',
  description: 'a marked step that runs until the test ends it',
  beside: true,
  async up() {
    while (!existsSync(until)) await Bun.sleep(50)
  },
})
