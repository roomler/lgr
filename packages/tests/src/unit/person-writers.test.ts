import { describe, it, expect } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * FR-20.42 (B29): the list of the code that inserts a person. A linked master makes no person
 * (`createIdentity` refuses there, `create_on_lgrai`), so every other insert of an `Identity` is a door
 * that rule would not close. This test reads the server code as text (it boots nothing) and fails on an
 * insert of a person that is not on the list below, and on an entry of the list whose site is gone.
 *
 * An insert is `Identity.create(`, `new Identity(`, `Identity.insertOne(`, `Identity.insertMany(`, `Identity.bulkWrite(`,
 * `Identity.collection.insert…(`, an update of `Identity` with `upsert`, the same writes on the raw
 * collection `identities`, and the generic writers that take the model by NAME (`'Identity'`,
 * `PEOPLE_MODEL`). Comments, strings and regular expressions that only mention a pattern are not code.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const SCANNED = ['packages/services/src', 'packages/api/src', 'packages/db/src', 'packages/migrations/src', 'scripts']

/** The one site of its kind in its file that may insert a person, and why. */
interface Allowed { file: string; kind: Kind; why: string }

const ALLOWED: Allowed[] = [
  {
    file: 'packages/services/src/biz/identity/identity.service.ts',
    kind: 'Identity.create',
    why: '`createIdentity`, the product\'s one maker of a person, which a linked master refuses with create_on_lgrai.',
  },
  {
    file: 'packages/services/src/biz/move/move-bundle.ts',
    kind: 'identities insert',
    why: 'The move\'s copy: an org moved to this node brings the people its members are, with the ids they have everywhere.',
  },
  {
    file: 'packages/services/src/biz/backup/backup-restore.service.ts',
    kind: 'writer by name',
    why: 'A restore inserts the people of its bundle that are missing here, and never updates or remaps one.',
  },
  {
    file: 'packages/services/src/biz/identity/member-join-take.service.ts',
    kind: 'Identity.create',
    why: 'The join: a linked server copies the person the cloud names with a join it takes, in the transaction that makes their membership.',
  },
  {
    file: 'packages/services/src/biz/identity/identity-migration.service.ts',
    kind: 'Identity.create',
    why: 'The identity migration gives a person to the memberships that were made before people existed; on a linked master it makes none and counts them.',
  },
  {
    file: 'scripts/tenant-node-client.ts',
    kind: 'Identity.create',
    why: 'The field check of FR-20 criterion 38 (#1262), only in a throwaway test cloud: the person who accepts org b\'s node invitation, so that b has a join to refuse node a.',
  },
]

type Kind =
  | 'Identity.create' | 'new Identity' | 'Identity.insertOne/Many' | 'Identity.bulkWrite' | 'Identity.collection.insert'
  | 'Identity upsert' | 'identities insert' | 'identities upsert' | 'model by name' | 'writer by name'

interface Site { file: string; line: number; kind: Kind }

/** A string that is exactly a model or collection name of people is kept: it is how a generic writer is told. */
const PEOPLE_NAMES = new Set(['Identity', 'identities'])
const REGEX_AFTER = /(?:[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|void|delete|throw|yield|await))\s*$/

/** `source` with its comments, string texts and regular expressions blanked; lines keep their numbers. */
function codeOnly(source: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ')
  let out = ''
  let i = 0
  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    if (c === '/' && (next === '/' || next === '*')) {
      const end = next === '/' ? source.indexOf('\n', i) : source.indexOf('*/', i + 2)
      const j = end < 0 ? source.length : next === '/' ? end : end + 2
      out += blank(source.slice(i, j))
      i = j
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1
      // A quoted string ends at its line: a quote misread inside a regular expression costs one line, not the file.
      while (j < source.length && source[j] !== c && (c === '`' || source[j] !== '\n')) j += source[j] === '\\' ? 2 : 1
      const text = source.slice(i + 1, j)
      const closed = source[j] === c
      out += c + (c !== '`' && PEOPLE_NAMES.has(text) ? text : blank(text)) + (closed ? c : '')
      i = closed ? j + 1 : j
    } else if (c === '/' && (REGEX_AFTER.test(out) || out.trim() === '')) {
      let j = i + 1
      let inClass = false
      while (j < source.length && source[j] !== '\n' && (inClass || source[j] !== '/')) {
        if (source[j] === '\\') j++
        else if (source[j] === '[') inClass = true
        else if (source[j] === ']') inClass = false
        j++
      }
      out += '/' + blank(source.slice(i + 1, j)) + '/'
      i = j + 1
    } else {
      out += c
      i++
    }
  }
  return out
}

const NAME = String.raw`(?:'Identity'|"Identity"|\bPEOPLE_MODEL\b)`
const RAW = String.raw`\.collection\s*(?:<[^>()]*>)?\s*\(\s*(?:'identities'|"identities")\s*\)\s*\.\s*`
const UPDATES = String.raw`(?:updateOne|updateMany|replaceOne|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace)`
const PATTERNS: Array<{ kind: Kind; re: RegExp; upsertOnly?: true }> = [
  { kind: 'Identity.create', re: /\bIdentity\s*\.\s*create\s*\(/g },
  { kind: 'new Identity', re: /\bnew\s+Identity\s*\(/g },
  { kind: 'Identity.insertOne/Many', re: /\bIdentity\s*\.\s*insert(?:One|Many)\s*\(/g },
  { kind: 'Identity.bulkWrite', re: /\bIdentity\s*\.\s*(?:collection\s*\.\s*)?bulkWrite\s*\(/g },
  { kind: 'Identity.collection.insert', re: /\bIdentity\s*\.\s*collection\s*\.\s*insert\w*\s*\(/g },
  { kind: 'Identity upsert', re: new RegExp(String.raw`\bIdentity\s*\.\s*(?:collection\s*\.\s*)?${UPDATES}\s*\(`, 'g'), upsertOnly: true },
  { kind: 'identities insert', re: new RegExp(RAW + String.raw`(?:insert\w*|bulkWrite)\s*\(`, 'g') },
  { kind: 'identities upsert', re: new RegExp(RAW + UPDATES + String.raw`\s*\(`, 'g'), upsertOnly: true },
  // The model looked up by its name: `mongoose.model('Identity')`, `mongoose.models[PEOPLE_MODEL]`. Not its definition.
  { kind: 'model by name', re: new RegExp(String.raw`\bmodels?\s*(?:<[^>()]*>\s*)?(?:\(\s*${NAME}\s*\)|\[\s*${NAME}\s*\])`, 'g') },
  // A generic writer handed the name: `insertDocs(PEOPLE_MODEL, docs)`.
  { kind: 'writer by name', re: new RegExp(String.raw`\b\w*(?:[Ii]nsert|[Ww]rite|[Uu]psert|[Rr]estore|[Cc]opy|[Ss]ave|[Pp]ut|[Rr]eplace)\w*\s*\(\s*${NAME}\s*[,)]`, 'g') },
]

/** The text of the call whose `(` is at `open`, up to its `)`. */
function callArgs(code: string, open: number): string {
  let depth = 0
  for (let j = open; j < code.length; j++) {
    if (code[j] === '(') depth++
    else if (code[j] === ')' && --depth === 0) return code.slice(open, j + 1)
  }
  return code.slice(open)
}

/** Every insert of a person in `source`, the file `file`. */
function personWrites(file: string, source: string): Site[] {
  if (!/Identity|identities|PEOPLE_MODEL/.test(source)) return []
  const code = codeOnly(source)
  const sites: Site[] = []
  for (const { kind, re, upsertOnly } of PATTERNS) {
    for (const m of code.matchAll(re)) {
      if (upsertOnly && !/\bupsert\s*:(?!\s*false\b)/.test(callArgs(code, m.index! + m[0].length - 1))) continue
      sites.push({ file, line: code.slice(0, m.index).split('\n').length, kind })
    }
  }
  return sites.sort((a, b) => a.line - b.line)
}

/** The sites, and how many files each scanned folder gave. */
function scanServerCode(): { sites: Site[]; files: Record<string, number> } {
  const files: Record<string, number> = {}
  const sites = SCANNED.flatMap(dir => {
    const names = [...new Glob('**/*.{ts,mts,cts,js,mjs,cjs}').scanSync(join(ROOT, dir))].filter(f => !/(^|[\\/])node_modules[\\/]/.test(f))
    files[dir] = names.length
    return names.flatMap(f => personWrites(`${dir}/${f.replace(/\\/g, '/')}`, readFileSync(join(ROOT, dir, f), 'utf8')))
  })
  return { sites, files }
}

describe('the scanner', () => {
  const kinds = (source: string) => personWrites('made-up.ts', source).map(s => s.kind)

  it('catches Identity.create(', () => {
    expect(kinds('const p = await Identity.create({ email })')).toEqual(['Identity.create'])
  })
  it('catches new Identity(', () => {
    expect(kinds('const p = new Identity({ email })\nawait p.save()')).toEqual(['new Identity'])
  })
  it('catches Identity.insertOne( and Identity.insertMany(', () => {
    expect(kinds('await Identity.insertOne(row)\nawait Identity.insertMany(rows, { ordered: false })')).toEqual(['Identity.insertOne/Many', 'Identity.insertOne/Many'])
  })
  it('catches Identity.bulkWrite(, on the model and on its collection', () => {
    expect(kinds('await Identity.bulkWrite(ops)\nawait Identity.collection.bulkWrite(ops)')).toEqual(['Identity.bulkWrite', 'Identity.bulkWrite'])
  })
  it('catches Identity.collection.insert…(', () => {
    expect(kinds('await Identity.collection.insertOne(doc)\nawait Identity.collection.insertMany(docs)'))
      .toEqual(['Identity.collection.insert', 'Identity.collection.insert'])
  })
  it('catches an update of Identity with upsert, and only with it', () => {
    expect(kinds('await Identity.updateOne({ email }, { $set: f }, { upsert: true })')).toEqual(['Identity upsert'])
    expect(kinds('await Identity.findOneAndUpdate(\n  { email },\n  { $setOnInsert: f },\n  { new: true, upsert: true },\n)')).toEqual(['Identity upsert'])
    expect(kinds('await Identity.collection.replaceOne({ _id }, doc, { upsert: true })')).toEqual(['Identity upsert'])
    expect(kinds('await Identity.updateOne({ _id }, { $set: { tokenVersion: 2 } })')).toEqual([])
    expect(kinds('await Identity.updateOne({ _id }, { $set: f }, { upsert: false })')).toEqual([])
  })
  it('catches an insert into the raw collection identities, and an upsert there', () => {
    expect(kinds("await db.collection('identities').insertMany(fresh, { ordered: true })")).toEqual(['identities insert'])
    expect(kinds('await db.collection<any>("identities").updateOne(f, u, { upsert: true })')).toEqual(['identities upsert'])
    expect(kinds("const held = await db.collection('identities').find({ _id: { $in: ids } }).toArray()")).toEqual([])
    expect(kinds("await db.collection('identities').updateOne({ _id }, { $set: { tokenVersion: 3 } })")).toEqual([])
  })
  it('catches the model looked up by its name, and not its definition', () => {
    expect(kinds("const M = mongoose.model('Identity')")).toEqual(['model by name'])
    expect(kinds('const M = mongoose.models[PEOPLE_MODEL]')).toEqual(['model by name'])
    expect(kinds("export const Identity = model<IIdentity>('Identity', identitySchema)")).toEqual([])
  })
  it('catches a generic writer handed the name of the people', () => {
    expect(kinds('const { inserted } = await insertDocs(PEOPLE_MODEL, absent)')).toEqual(['writer by name'])
    expect(kinds("await restoreCollection('Identity', docs)")).toEqual(['writer by name'])
    expect(kinds('const docs = byCollection.get(PEOPLE_MODEL) || []')).toEqual([])
    expect(kinds("identityId: { type: Schema.Types.ObjectId, ref: 'Identity', required: true },")).toEqual([])
  })
  it('does not count a comment, a string or a regular expression that only mentions a pattern', () => {
    const quiet = [
      '// Identity.create( is the one maker; new Identity( is not used',
      '/* await Identity.insertMany(rows) and Identity.collection.insertOne(doc) */',
      "const a = 'Identity.bulkWrite(ops) and new Identity('",
      'const b = "db.collection(\'identities\').insertMany(fresh)"',
      'const c = `Identity.updateOne(f, u, { upsert: true }) for ${who}`',
      "const d = 'insertDocs(PEOPLE_MODEL, absent)'",
      'const e = /Identity\\.create\\(|new Identity\\(/.test(text)',
      'if (x) return /Identity.insertMany\\(/',
    ].join('\n')
    expect(kinds(quiet)).toEqual([])
    // The same text as code is caught, on the line it is on.
    expect(personWrites('made-up.ts', 'const ok = 1\n\nawait Identity.create(x)')).toEqual([{ file: 'made-up.ts', line: 3, kind: 'Identity.create' }])
  })
})

describe('the inserts of a person in the server code', () => {
  it('are the listed sites, one each, and every listed site still exists', () => {
    const { sites: found, files } = scanServerCode()
    for (const dir of SCANNED) expect({ dir, read: files[dir] > 0 }).toEqual({ dir, read: true })
    const key = (s: { file: string; kind: Kind }) => `${s.file} ${s.kind}`
    const listed = new Set(ALLOWED.map(key))
    const seen = new Set<string>()
    const unlisted = found.filter(s => !listed.has(key(s)) || seen.has(key(s)) || !seen.add(key(s)))
      .map(s => `${s.file}:${s.line} ${s.kind}`)
    const stale = ALLOWED.filter(a => !found.some(s => key(s) === key(a))).map(key)
    expect({ unlisted, stale }).toEqual({ unlisted: [], stale: [] })
  })

  it('says why each listed site may', () => {
    for (const a of ALLOWED) expect(a.why).toMatch(/^[A-Z`].{20,}\.$/)
  })
})
