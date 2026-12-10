---
paths:
  - "CLAUDE.md"
  - ".claude/rules/**"
  - "docs/history/**"
  - "docs/agents/**"
  - "scripts/lib/claude-md.ts"
  - "scripts/claude-md-warnings.ts"
  - "packages/tests/src/unit/claude-md.test.ts"
---

# Rules and traps: Platform: The instruction files

Part of [`platform.md`](../platform.md), the rule of its area: what CLAUDE.md holds, the rule files and their parts, the size limits, where a new trap goes
Every section stands here as it stood in `CLAUDE.md` until #1197, which keeps one line of each rule there and points here.

## What CLAUDE.md holds

**What `CLAUDE.md` holds** (FR-32.13, #797; an index since #1197): what the project is, each rule that binds every
change in one line with the file that holds its full text, the daily commands, and the table of what to read before
which change. It stays at most 100 lines: `packages/tests/src/unit/claude-md.test.ts` fails above that.
- **Each area's traps** are in a path-scoped rule file, `.claude/rules/<area>.md`, which loads when a session
  touches that area's files. **What was built**, release by release, is in `docs/history/<area>.md`. The table
  in `CLAUDE.md` names them.
- **A large area keeps its sub-areas in parts** (#1186), `.claude/rules/<area>/<part>.md`, each with narrower
  paths. `<area>.md` holds the table of its parts and what binds the whole area, and a new trap goes in the part
  of its sub-area. No rule file passes 40 000 characters (`unit/claude-md.test.ts`): Claude Code hands a session
  only the start of a longer one. When a file nears that, move whole `## ` sections into a new part and add its
  row to the table.
- ⚠ **Add to the right place.** A trap of one area goes in its rule file, its story in its history; only a rule
  every session needs gets a line in `CLAUDE.md`, and its full text goes in a rule file: the check and the
  comparison script read only `CLAUDE.md` and `.claude/rules/`. `docs/agents/` holds only layout and workflow.
  History written in `CLAUDE.md` is what made it 5 700 lines.
- A code comment that says "see CLAUDE.md" may mean a section that now lives in one of those files: search
  `.claude/rules/`, `docs/agents/` and `docs/history/` for its words.
- `bun scripts/claude-md-warnings.ts [<ref>]` lists every ⚠ of `CLAUDE.md` at a git ref that is in neither
  `CLAUDE.md` nor a rule file now. Since #1197 `CLAUDE.md` holds no ⚠, so against a ref after it the script has
  nothing to compare, and no test holds the ⚠ that moved from it into the parts of `platform.md`.
