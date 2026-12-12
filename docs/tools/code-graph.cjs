#!/usr/bin/env node
// code-graph.cjs: who imports what in this repository, read from the tree each time it is asked.
//
//   bun docs/tools/code-graph.cjs --users <file or folder>    the files that import it, by package and folder
//   bun docs/tools/code-graph.cjs --deps <file or folder>     what it imports: its own repository's files, and packages from outside
//   bun docs/tools/code-graph.cjs --packages                  every workspace package: what it declares, what uses it
//   bun docs/tools/code-graph.cjs --area <name or rule file>  an area's rule files and the code their `paths:` name
//   bun docs/tools/code-graph.cjs --write                     writes docs/agents/code-graph.md, code-graph.svg and docs-graph.md
//   --root <checkout>   another checkout (a worktree); the default is the one the shell stands in
//   --all               with --users or --deps: every file, not the first 60
//
// It runs under Bun or Node 18+, needs nothing installed, and keeps no index: an answer is the tree as it
// is now, in about a second. The pages that --write makes are a picture of one commit, for a reader; a
// session that is about to change a file asks the tool. An import is found by its text (`import … from`,
// `export … from`, `import()`, `require()`), so one built from a variable is not seen, and one in a comment is.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|vue)$/
const COUNTED = /.(rs|go|py|sh)$/ // counted as a package's files, and not read for imports
const TRY = ['', '.ts', '.tsx', '.vue', '.js', '.mjs', '.cjs', '.json', '/index.ts', '/index.js']
const DEEPER = new Set(['biz', 'modules']) // folders whose own folders are units of their own
const LIST = 60

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
}
function findRoot(start) {
  let d = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d
    const up = path.dirname(d)
    if (up === d) return path.resolve(start)
    d = up
  }
}
function tracked(root) {
  try {
    return git(root, ['ls-files', '-z']).split('\0').filter(Boolean)
  } catch {
    const out = []
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'target' || e.name === 'dist') continue
        const p = dir ? dir + '/' + e.name : e.name
        if (e.isDirectory()) walk(p)
        else out.push(p)
      }
    }
    walk('')
    return out
  }
}

// ---- the workspace -------------------------------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
function loadPackages(root, files) {
  const pkgs = new Map() // name -> { name, dir, exports, declared:Set, files:number }
  for (const f of files) {
    const m = /^(packages\/[^/]+)\/package\.json$/.exec(f)
    if (!m) continue
    const j = readJson(path.join(root, f))
    if (!j) continue
    const name = j.name || m[1].split('/')[1]
    const all = Object.assign({}, j.dependencies, j.devDependencies, j.peerDependencies, j.optionalDependencies)
    pkgs.set(name, { name, dir: m[1], exports: j.exports || null, main: j.main || j.module || null, declaredAll: Object.keys(all), files: 0 })
  }
  for (const p of pkgs.values()) p.declared = new Set(p.declaredAll.filter((d) => pkgs.has(d) && d !== p.name))
  return pkgs
}
function packageOf(pkgs, file) {
  for (const p of pkgs.values()) if (file.startsWith(p.dir + '/')) return p
  return null
}

// ---- imports -------------------------------------------------------------------------------------------

const IMPORT_RES = [
  /\bimport\s+(?:type\s+)?(?:[\w*${}\s,]+?\s+from\s+)?['"]([^'"\n]+)['"]/g,
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+['"]([^'"\n]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
]
function specifiers(text) {
  const out = new Set()
  for (const re of IMPORT_RES) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text))) out.add(m[1])
  }
  return out
}
function makeResolver(root, files, pkgs) {
  const have = new Set(files)
  const pick = (base) => {
    const clean = path.posix.normalize(base)
    for (const t of TRY) if (have.has(clean + t)) return clean + t
    // `./x.js` written for a file that is `x.ts`
    const noExt = clean.replace(/\.(js|mjs|cjs)$/, '')
    if (noExt !== clean) for (const t of ['.ts', '.tsx']) if (have.has(noExt + t)) return noExt + t
    return null
  }
  const throughExports = (pkg, rest) => {
    const key = rest ? './' + rest : '.'
    const ex = pkg.exports
    if (typeof ex === 'string') return rest ? null : pick(pkg.dir + '/' + ex)
    if (ex && typeof ex === 'object') {
      const target = (v) => (typeof v === 'string' ? v : v && (v.import || v.default || v.bun || v.types))
      if (ex[key] !== undefined) {
        const t = target(ex[key])
        if (t) return pick(pkg.dir + '/' + t)
      }
      for (const k of Object.keys(ex)) {
        const star = k.indexOf('*')
        if (star < 0) continue
        const pre = k.slice(0, star)
        const post = k.slice(star + 1)
        if (key.startsWith(pre) && key.endsWith(post) && key.length >= pre.length + post.length) {
          const t = target(ex[k])
          if (t) {
            const hit = pick(pkg.dir + '/' + t.replace('*', key.slice(pre.length, key.length - post.length)))
            if (hit) return hit
          }
        }
      }
    }
    if (!rest && pkg.main) return pick(pkg.dir + '/' + pkg.main)
    return pick(pkg.dir + '/src/' + (rest || 'index')) || pick(pkg.dir + '/' + (rest || 'index'))
  }
  return (from, spec) => {
    if (spec.startsWith('.')) {
      const hit = pick(path.posix.join(path.posix.dirname(from), spec))
      return hit ? { file: hit } : { lost: spec }
    }
    if (spec.startsWith('@/') || spec.startsWith('~/')) {
      const own = packageOf(pkgs, from)
      const hit = own && pick(own.dir + '/src/' + spec.slice(2))
      return hit ? { file: hit } : { lost: spec }
    }
    const parts = spec.split('/')
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const pkg = pkgs.get(name)
    if (!pkg) return { outside: name }
    const rest = parts.slice(spec.startsWith('@') ? 2 : 1).join('/')
    const hit = throughExports(pkg, rest)
    return hit ? { file: hit, pkg: pkg.name } : { lost: spec, pkg: pkg.name }
  }
}
function build(root) {
  const files = tracked(root)
  const pkgs = loadPackages(root, files)
  const resolve = makeResolver(root, files, pkgs)
  const code = files.filter((f) => CODE.test(f) && !f.includes('/vendor/'))
  for (const f of files) {
    const own = COUNTED.test(f) && !f.includes('/vendor/') && packageOf(pkgs, f)
    if (own) own.files++
  }
  const out = new Map() // file -> Set(file)
  const into = new Map() // file -> Set(file)
  const outside = new Map() // file -> Set(name)
  const lost = []
  for (const f of code) {
    const own = packageOf(pkgs, f)
    if (own) own.files++
    let text
    try {
      text = fs.readFileSync(path.join(root, f), 'utf8')
    } catch {
      continue
    }
    for (const spec of specifiers(text)) {
      const r = resolve(f, spec)
      if (r.file) {
        if (r.file === f) continue
        if (!out.has(f)) out.set(f, new Set())
        out.get(f).add(r.file)
        if (!into.has(r.file)) into.set(r.file, new Set())
        into.get(r.file).add(f)
      } else if (r.outside) {
        if (!outside.has(f)) outside.set(f, new Set())
        outside.get(f).add(r.outside)
      } else lost.push({ from: f, spec })
    }
  }
  return { root, files, code, pkgs, out, into, outside, lost }
}

// A unit is the folder a reader thinks in: packages/<pkg>/src/<folder>, one level deeper under `biz` and
// `modules`, and the package itself for a file that stands outside `src`.
function unitOf(file) {
  const p = file.split('/')
  if (p[0] !== 'packages') return p.length > 1 ? p[0] : '(root)'
  if (p[2] !== 'src') return p.slice(0, 2).join('/')
  if (p.length <= 4) return p.slice(0, 3).join('/')
  if (DEEPER.has(p[3]) && p.length > 5) return p.slice(0, 5).join('/')
  return p.slice(0, 4).join('/')
}

// ---- answers -------------------------------------------------------------------------------------------

function norm(root, target) {
  let t = target.replace(/\\/g, '/')
  if (path.isAbsolute(target)) t = path.relative(root, target).replace(/\\/g, '/')
  return t.replace(/^\.\//, '').replace(/\/+$/, '')
}
function under(g, target) {
  const inside = g.files.filter((f) => f === target || f.startsWith(target + '/'))
  if (!inside.length) throw new Error(`no tracked file is ${target} or under it (letter case counts)`)
  return new Set(inside)
}
function grouped(list) {
  const by = new Map()
  for (const f of list) {
    const u = unitOf(f)
    if (!by.has(u)) by.set(u, [])
    by.get(u).push(f)
  }
  return [...by].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
}
function printGrouped(title, list, all) {
  console.log(`${title}: ${list.length} file${list.length === 1 ? '' : 's'}`)
  let shown = 0
  for (const [u, fs_] of grouped(list)) {
    console.log(`  ${u}  (${fs_.length})`)
    for (const f of fs_.sort()) {
      if (!all && shown >= LIST) continue
      console.log('    ' + f)
      shown++
    }
  }
  if (!all && list.length > shown) console.log(`  … ${list.length - shown} more: --all prints every one`)
}
function cmdUsers(g, target, all) {
  const set = under(g, target)
  const users = new Set()
  for (const f of set) for (const u of g.into.get(f) || []) if (!set.has(u)) users.add(u)
  printGrouped(`Imported by, outside ${target}`, [...users], all)
  if (set.size > 1) {
    const used = [...set].filter((f) => [...(g.into.get(f) || [])].some((u) => !set.has(u)))
    console.log(`Of its ${set.size} files, ${used.length} are imported from outside it.`)
  }
}
function cmdDeps(g, target, all) {
  const set = under(g, target)
  const deps = new Set()
  const ext = new Map()
  for (const f of set) {
    for (const d of g.out.get(f) || []) if (!set.has(d)) deps.add(d)
    for (const n of g.outside.get(f) || []) ext.set(n, (ext.get(n) || 0) + 1)
  }
  printGrouped(`${target} imports, outside itself`, [...deps], all)
  const names = [...ext].sort((a, b) => b[1] - a[1])
  if (names.length) console.log('From outside the repository: ' + names.map(([n, c]) => (c > 1 ? `${n} (${c})` : n)).join(', '))
}
function packageRows(g) {
  const used = new Map() // pkg -> Map(user pkg -> count of files)
  const usesFound = new Map() // pkg -> Set(pkg)
  for (const [f, deps] of g.out) {
    const a = packageOf(g.pkgs, f)
    if (!a) continue
    for (const d of deps) {
      const b = packageOf(g.pkgs, d)
      if (!b || b === a) continue
      if (!usesFound.has(a.name)) usesFound.set(a.name, new Set())
      usesFound.get(a.name).add(b.name)
      if (!used.has(b.name)) used.set(b.name, new Map())
      used.get(b.name).set(a.name, (used.get(b.name).get(a.name) || 0) + 1)
    }
  }
  return [...g.pkgs.values()]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((p) => {
      const found = usesFound.get(p.name) || new Set()
      return {
        p,
        usedBy: [...(used.get(p.name) || new Map())].sort((a, b) => b[1] - a[1]),
        undeclared: [...found].filter((n) => !p.declared.has(n)).sort(),
        unused: [...p.declared].filter((n) => !found.has(n)).sort(),
      }
    })
}
function cmdPackages(g) {
  for (const r of packageRows(g)) {
    console.log(`${r.p.name}  (${r.p.dir}, ${r.p.files} files)`)
    console.log('  declares: ' + ([...r.p.declared].sort().join(', ') || 'no workspace package'))
    console.log('  used by:  ' + (r.usedBy.map(([n, c]) => `${n} (${c})`).join(', ') || 'no workspace package'))
    if (r.undeclared.length) console.log('  imports without declaring: ' + r.undeclared.join(', '))
    if (r.unused.length) console.log('  declares and never imports: ' + r.unused.join(', '))
  }
}

// ---- areas: the rule files and what their paths name ----------------------------------------------------

function globToRe(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*'
        i++
        if (glob[i + 1] === '/') i++
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end < 0) re += '\\{'
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map((s) => globToRe(s).slice(1, -1)).join('|') + ')'
        i = end
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return '^' + re + '$'
}
function rulePaths(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return []
  const out = []
  let inPaths = false
  for (const line of m[1].split(/\r?\n/)) {
    if (/^paths:/.test(line)) {
      inPaths = true
      continue
    }
    if (inPaths) {
      const item = /^\s+-\s+["']?([^"']+)["']?\s*$/.exec(line)
      if (item) out.push(item[1])
      else if (/^\S/.test(line)) inPaths = false
    }
  }
  return out
}
function loadRules(g) {
  const rules = []
  for (const f of g.files) {
    if (!/^\.claude\/rules\/.+\.md$/.test(f)) continue
    const text = fs.readFileSync(path.join(g.root, f), 'utf8')
    const title = (/^# (.+)$/m.exec(text) || [])[1] || f
    const paths = rulePaths(text)
    const res = paths.map((p) => new RegExp(globToRe(p)))
    const matched = g.files.filter((x) => res.some((r) => r.test(x)))
    const rel = f.replace(/^\.claude\/rules\//, '').replace(/\.md$/, '')
    rules.push({ file: f, rel, area: rel.split('/')[0], part: rel.includes('/'), title, paths, matched, bytes: Buffer.byteLength(text) })
  }
  return rules.sort((a, b) => (a.file < b.file ? -1 : 1))
}
const kb = (n) => (n / 1024).toFixed(1) + ' KB'
function cmdArea(g, name) {
  const rules = loadRules(g)
  const key = norm(g.root, name).replace(/^\.claude\/rules\//, '').replace(/\.md$/, '')
  const mine = rules.filter((r) => r.rel === key || r.area === key)
  if (!mine.length) throw new Error(`no rule file is ${name}. The areas: ${[...new Set(rules.map((r) => r.area))].join(', ')}`)
  for (const r of mine) {
    console.log(`${r.file}  ${kb(r.bytes)}  ${r.title}`)
    const hist = `docs/history/${r.area}.md`
    if (!r.part && g.files.includes(hist)) console.log(`  what was built: ${hist}`)
    console.log(`  its paths match ${r.matched.length} file${r.matched.length === 1 ? '' : 's'}:`)
    for (const [u, fs_] of grouped(r.matched).slice(0, 14)) console.log(`    ${u}  (${fs_.length})`)
    const dead = r.paths.filter((p) => {
      const re = new RegExp(globToRe(p))
      return !g.files.some((x) => re.test(x))
    })
    if (dead.length) console.log(`  paths that match no file: ${dead.join(', ')}`)
  }
}

// ---- the pages -----------------------------------------------------------------------------------------

function layers(pkgs) {
  // a package stands one layer above the highest package it declares
  const depth = new Map()
  const visit = (name, seen) => {
    if (depth.has(name)) return depth.get(name)
    if (seen.has(name)) return 0
    seen.add(name)
    let d = 0
    for (const dep of pkgs.get(name).declared) d = Math.max(d, visit(dep, seen) + 1)
    depth.set(name, d)
    return d
  }
  for (const name of pkgs.keys()) visit(name, new Set())
  const rows = []
  for (const [name, d] of depth) (rows[d] = rows[d] || []).push(name)
  return rows.map((r) => (r || []).sort())
}
function svg(g) {
  const rows = layers(g.pkgs).reverse() // the users on top, what everything rests on at the bottom
  const W = 132
  const H = 34
  const GX = 18
  const GY = 64
  const widest = Math.max(...rows.map((r) => r.length))
  const width = widest * (W + GX) + GX
  const height = rows.length * (H + GY) - GY + 2 * GX
  const at = new Map()
  rows.forEach((r, i) => {
    const total = r.length * (W + GX) - GX
    r.forEach((name, k) => at.set(name, { x: (width - total) / 2 + k * (W + GX), y: GX + i * (H + GY) }))
  })
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="ui-sans-serif, system-ui, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12">\n`
  s += `<title>The workspace packages of this repository and the packages each declares</title>\n`
  s += `<defs><marker id="a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#6b7785"/></marker></defs>\n`
  s += `<rect width="${width}" height="${height}" fill="#ffffff"/>\n`
  for (const p of g.pkgs.values()) {
    const a = at.get(p.name)
    for (const dep of [...p.declared].sort()) {
      const b = at.get(dep)
      s += `<path d="M${(a.x + W / 2).toFixed(0)} ${a.y + H} L${(b.x + W / 2).toFixed(0)} ${b.y}" fill="none" stroke="#9aa5b1" stroke-width="1" marker-end="url(#a)"/>\n`
    }
  }
  for (const p of [...g.pkgs.values()].sort((x, y) => (x.name < y.name ? -1 : 1))) {
    const a = at.get(p.name)
    s += `<rect x="${a.x.toFixed(0)}" y="${a.y}" width="${W}" height="${H}" rx="6" fill="#f3f5f8" stroke="#44505e"/>`
    s += `<text x="${(a.x + W / 2).toFixed(0)}" y="${a.y + 15}" text-anchor="middle" fill="#16202b" font-weight="600">${esc(p.name)}</text>`
    s += `<text x="${(a.x + W / 2).toFixed(0)}" y="${a.y + 28}" text-anchor="middle" fill="#55606c" font-size="10">${p.files} files</text>\n`
  }
  return s + '</svg>\n'
}
function head(g) {
  let at = ''
  try {
    at = git(g.root, ['log', '-1', '--format=%h of %cs']).trim()
  } catch {
    at = 'a tree without git'
  }
  return `<!-- Written by docs/tools/code-graph.cjs --write. Do not edit by hand: run it again. -->\n\nA picture taken at commit ${at}, or at the change right after it. The tree moves on and this page does not: before you change a file, ask the tool, which reads the tree as it is.\n`
}
function codePage(g) {
  const rows = packageRows(g)
  const id = (n) => n.replace(/[^A-Za-z0-9]/g, '_')
  let s = `# Code graph: the packages and what imports what\n\n${head(g)}\n`
  s += '| Ask | With |\n|---|---|\n'
  s += '| who imports this file or folder | `bun docs/tools/code-graph.cjs --users <path>` |\n'
  s += '| what this file or folder imports | `bun docs/tools/code-graph.cjs --deps <path>` |\n'
  s += '| what each package declares and who uses it | `bun docs/tools/code-graph.cjs --packages` |\n'
  s += '| which code an area\'s rule files name | `bun docs/tools/code-graph.cjs --area <area>` |\n'
  s += '| which rule files bind a file | `bun docs/tools/docs-find.cjs --rules <path>` |\n\n'
  s += '## The packages\n\nAn arrow runs from a package to one it declares in its `package.json`. What everything rests on is at the bottom.\n\n![The workspace packages](code-graph.svg)\n\n'
  s += '```mermaid\nflowchart TB\n'
  for (const r of rows) s += `  ${id(r.p.name)}["${r.p.name}<br/>${r.p.files} files"]\n`
  for (const r of rows) for (const d of [...r.p.declared].sort()) s += `  ${id(r.p.name)} --> ${id(d)}\n`
  s += '```\n\n| Package | Files | Declares | Used by (files that import it) |\n|---|---:|---|---|\n'
  for (const r of rows) {
    s += `| \`${r.p.dir}\` | ${r.p.files} | ${[...r.p.declared].sort().join(', ') || '—'} | ${r.usedBy.map(([n, c]) => `${n} (${c})`).join(', ') || '—'} |\n`
  }
  const odd = rows.filter((r) => r.undeclared.length || r.unused.length)
  if (odd.length) {
    s += '\nWhere the imports and the declarations differ:\n\n'
    for (const r of odd) {
      if (r.undeclared.length) s += `- \`${r.p.name}\` imports ${r.undeclared.map((n) => '`' + n + '`').join(', ')} without declaring it.\n`
      if (r.unused.length) s += `- \`${r.p.name}\` declares ${r.unused.map((n) => '`' + n + '`').join(', ')} and no file of it imports it by a path this tool reads.\n`
    }
  }
  // unit to unit, across packages
  const edges = new Map()
  for (const [f, deps] of g.out) {
    const a = unitOf(f)
    const pa = packageOf(g.pkgs, f)
    for (const d of deps) {
      const pb = packageOf(g.pkgs, d)
      if (!pa || !pb || pa === pb) continue
      const k = a + '\t' + unitOf(d)
      edges.set(k, (edges.get(k) || 0) + 1)
    }
  }
  s += '\n## Across packages: the busiest roads\n\nEach row counts the imports from the files of one folder to the files of a folder in another package. A folder is `packages/<package>/src/<folder>`, and one level deeper under `biz` and `modules`.\n\n| From | To | Imports |\n|---|---|---:|\n'
  for (const [k, c] of [...edges].sort((a, b) => b[1] - a[1]).slice(0, 40)) {
    const [a, b] = k.split('\t')
    s += `| \`${a}\` | \`${b}\` | ${c} |\n`
  }
  s += '\n## The files most code rests on\n\nA change to one of these reaches the most files. `--users <file>` lists them.\n\n| File | Imported by |\n|---|---:|\n'
  for (const [f, set] of [...g.into].sort((a, b) => b[1].size - a[1].size).slice(0, 40)) s += `| \`${f}\` | ${set.size} |\n`
  // areas
  const rules = loadRules(g)
  s += '\n## The areas: a rule file and the code it names\n\nThe code column is what the `paths:` of the rule file match now. `--area <area>` prints the same for the present tree, with the paths that match nothing.\n\n| Area | Rule file and its parts | Files its paths match | Where most of them are |\n|---|---|---:|---|\n'
  for (const area of [...new Set(rules.map((r) => r.area))]) {
    const mine = rules.filter((r) => r.area === area)
    const all = new Set(mine.flatMap((r) => r.matched))
    const where = grouped([...all]).slice(0, 4).map(([u, fs_]) => `\`${u}\` (${fs_.length})`).join(', ')
    const names = mine.map((r) => `[\`${r.rel}.md\`](../../${r.file}) ${kb(r.bytes)}`).join('<br/>')
    s += `| ${area} | ${names} | ${all.size} | ${where} |\n`
  }
  if (g.lost.length) s += `\n${g.lost.length} import${g.lost.length === 1 ? '' : 's'} named a path of this repository that no tracked file answers (a generated file, most often).\n`
  return s
}
function docLinks(g) {
  const docs = g.files.filter((f) => /\.md$/.test(f) && (f === 'CLAUDE.md' || f === 'README.md' || f.startsWith('docs/') || f.startsWith('.claude/rules/') || /^\.claude\/skills\/[^/]+\/SKILL\.md$/.test(f)))
  const have = new Set(g.files)
  const out = new Map()
  const into = new Map()
  const dead = []
  for (const f of docs) {
    const text = fs.readFileSync(path.join(g.root, f), 'utf8').replace(/```[\s\S]*?```/g, '')
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      let t = m[1].split('#')[0]
      if (!t || /^[a-z]+:/i.test(t)) continue
      try {
        t = decodeURIComponent(t)
      } catch {}
      const abs = path.posix.normalize(t.startsWith('/') ? t.slice(1) : path.posix.join(path.posix.dirname(f), t))
      if (have.has(abs)) {
        if (abs === f) continue
        if (!out.has(f)) out.set(f, new Set())
        out.get(f).add(abs)
        if (!into.has(abs)) into.set(abs, new Set())
        into.get(abs).add(f)
      } else if (!g.files.some((x) => x.startsWith(abs.replace(/\/$/, '') + '/'))) dead.push({ from: f, to: m[1] })
    }
  }
  return { docs, out, into, dead }
}
function docsPage(g) {
  const d = docLinks(g)
  const id = (n) => 'n' + n.replace(/[^A-Za-z0-9]/g, '_')
  const short = (f) => f.replace(/^\.claude\/rules\//, 'rules/').replace(/^docs\//, '')
  let s = `# Docs graph: which page leads to which\n\n${head(g)}\n`
  s += 'To find the section that answers a question, do not walk this graph: `bun docs/tools/docs-find.cjs <words of the question>` prints the sections that match it best, and `--outline <doc>` prints a page\'s headings.\n\n'
  s += '## From CLAUDE.md to the rule files and their parts\n\n```mermaid\nflowchart LR\n'
  const rules = g.files.filter((f) => /^\.claude\/rules\/.+\.md$/.test(f))
  const first = [...(d.out.get('CLAUDE.md') || [])].filter((f) => f.startsWith('.claude/rules/') || f.startsWith('docs/agents/')).sort()
  s += `  ${id('CLAUDE.md')}(["CLAUDE.md"])\n`
  const drawn = new Set()
  for (const f of first) {
    s += `  ${id('CLAUDE.md')} --> ${id(f)}["${short(f)}"]\n`
    drawn.add(f)
  }
  for (const f of rules) {
    const m = /^\.claude\/rules\/([^/]+)\/[^/]+\.md$/.exec(f)
    if (!m) continue
    const parent = `.claude/rules/${m[1]}.md`
    if (!g.files.includes(parent)) continue
    s += `  ${id(parent)}${drawn.has(parent) ? '' : `["${short(parent)}"]`} --> ${id(f)}["${short(f)}"]\n`
    drawn.add(parent)
  }
  s += '```\n\n## Every page, with its links\n\n| Page | Size | Links to | Linked from |\n|---|---:|---:|---:|\n'
  const size = (f) => fs.statSync(path.join(g.root, f)).size
  for (const f of d.docs.slice().sort((a, b) => (d.into.get(b) || new Set()).size - (d.into.get(a) || new Set()).size || (a < b ? -1 : 1))) {
    s += `| \`${f}\` | ${kb(size(f))} | ${(d.out.get(f) || new Set()).size} | ${(d.into.get(f) || new Set()).size} |\n`
  }
  const alone = d.docs.filter((f) => !(d.into.get(f) || new Set()).size && f !== 'CLAUDE.md' && f !== 'README.md' && !/SKILL\.md$/.test(f))
  s += `\n## Pages that no page links to (${alone.length})\n\nA page in this list is reached by a search or not at all.\n\n`
  for (const f of alone.sort()) s += `- \`${f}\`\n`
  s += `\n## Links that lead to no file (${d.dead.length})\n\n`
  for (const x of d.dead.slice(0, 200)) s += `- \`${x.from}\` → \`${x.to}\`\n`
  return s
}
function cmdWrite(g) {
  const dir = path.join(g.root, 'docs', 'agents')
  fs.mkdirSync(dir, { recursive: true })
  const put = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text)
    console.log(`wrote docs/agents/${name}  ${kb(Buffer.byteLength(text))}`)
  }
  put('code-graph.svg', svg(g))
  put('code-graph.md', codePage(g))
  put('docs-graph.md', docsPage(g))
}

// ---- main ----------------------------------------------------------------------------------------------

function usage() {
  const src = fs.readFileSync(__filename, 'utf8').split('\n')
  console.log(src.slice(1, 16).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
}
function main(argv) {
  let root = null
  let all = false
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') {
      root = argv[++i]
      if (!root || !fs.existsSync(root)) throw new Error('--root names a folder that is not there')
    } else if (argv[i] === '--all') all = true
    else rest.push(argv[i])
  }
  const cmd = rest[0]
  if (!cmd || cmd === '--help' || cmd === '-h') return usage()
  const known = ['--users', '--deps', '--packages', '--area', '--write']
  if (!known.includes(cmd)) throw new Error(`unknown command ${cmd}. Run it bare for the usage.`)
  root = findRoot(root || process.cwd())
  const g = build(root)
  if (cmd === '--packages') return cmdPackages(g)
  if (cmd === '--write') return cmdWrite(g)
  if (!rest[1]) throw new Error(`${cmd} needs a path or a name`)
  if (cmd === '--users') return cmdUsers(g, norm(root, rest[1]), all)
  if (cmd === '--deps') return cmdDeps(g, norm(root, rest[1]), all)
  if (cmd === '--area') return cmdArea(g, rest[1])
}
try {
  main(process.argv.slice(2))
} catch (e) {
  console.error('code-graph: ' + e.message)
  process.exitCode = 2
}
