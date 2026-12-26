#!/usr/bin/env bun
/**
 * `bun run gen:replication-meta` (FR-20.62, plan step P3-1a): read every model's `replicate()`
 * decision into `packages/db/src/replication/meta.generated.ts`. Run it after adding a model or
 * changing what one replicates, and commit the file with the change: the snapshot test
 * (`unit/replication-meta.test.ts`) fails the build otherwise.
 *
 * The models are those `db/models` exports (`declaredModels`, #1443), as the test reads them; here, where nothing
 * else is loaded, every model the registry holds must be one of them.
 *
 * Loads the models only; connects to nothing.
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { mongoose } from '../packages/db/src/connection.js'
import * as dbModels from '../packages/db/src/models/index.js'
import { declaredModels, renderMeta, replicationMeta } from '../packages/db/src/replication/generate.js'

const file = join(resolve(import.meta.dir, '..'), 'packages', 'db', 'src', 'replication', 'meta.generated.ts')
const models = declaredModels(dbModels)
const unexported = mongoose.modelNames().filter(n => !models.some(m => m.modelName === n))
if (unexported.length) {
  console.error(`these models are registered but not exported from packages/db/src/models/index.ts: ${unexported.join(', ')}`)
  process.exit(1)
}
const meta = replicationMeta(models)
writeFileSync(file, renderMeta(meta))
const by = (c: string) => Object.values(meta).filter(e => e.class === c).length
console.log(`${file}: ${models.length} models, ${by('R')} replicated, ${by('S')} split, ${by('N')} node-local, ${by('G')} global-only`)
